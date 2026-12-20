// Run after npm run build. Only the isolated loopback PG16 from pg16.mjs.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {temporaryDatabase} from './pg16.mjs';
import {getDb,closeDb} from '../dist/db/index.js';
import {registerSystemRoutes} from '../dist/modules/systems/routes.js';
import {registerSourceRoutes} from '../dist/modules/sources/routes.js';
import {lockScoreOwners} from '../dist/modules/pipeline/dedup.js';
import {commitSuggestion,identify} from '../dist/modules/discovery/selection.js';

const {db,close,version}=await temporaryDatabase();
try {
  // Route all handler queries, including transactions, to this test pool only.
  Object.assign(getDb().client,{
    acquireConnection:()=>db.client.acquireConnection(),
    releaseConnection:c=>db.client.releaseConnection(c),
  });
  await db.raw(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, event_source text DEFAULT 'postgresql',
      es_config jsonb, es_connection_id uuid, updated_at timestamptz);
    CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems,
      label text,selector jsonb,priority int,created_at timestamptz,updated_at timestamptz,parse_profile text);
    CREATE TABLE elasticsearch_connections(id uuid PRIMARY KEY);
    CREATE TABLE events(id uuid,system_id uuid,timestamp timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(id,timestamp)) PARTITION BY RANGE(timestamp);
    CREATE TABLE events_default PARTITION OF events DEFAULT;
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(event_id text);
    CREATE TABLE window_scan_cursors(system_id uuid);
    CREATE TABLE windows(id uuid,system_id uuid);
    CREATE TABLE meta_results(window_id uuid);
    CREATE TABLE effective_scores(system_id uuid);
    CREATE TABLE findings(system_id uuid);
    CREATE TABLE normal_behavior_templates(system_id uuid);
    CREATE TABLE message_templates(system_id uuid);
    CREATE TABLE alert_history(system_id uuid);
    CREATE TABLE discovery_suggestions(id uuid PRIMARY KEY, status text, updated_at timestamptz,merge_target_id uuid);
    CREATE TABLE audit_log(id uuid PRIMARY KEY,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);
  `);
  const owner=randomUUID(),es=randomUUID();
  await db('elasticsearch_connections').insert({id:es});
  await db('monitored_systems').insert({id:owner});
  const handlers=new Map();
  const capture=method=>(url,_opts,handler)=>handlers.set(method+' '+url,handler);
  const app={log:{info(){}},post:capture('POST'),put:capture('PUT'),get(){},delete:capture('DELETE')};
  await registerSystemRoutes(app);
  await registerSourceRoutes(app);
  const invoke=async(path,body)=>{
    let status=200;
    await handlers.get(path)({body,params:{id:owner},ip:'127.0.0.1'},
      {code(c){status=c;return this;},send(value){return value;}});
    return status;
  };
  const change={event_source:'elasticsearch',es_connection_id:es,es_config:{index_pattern:'sample-*'}};
  const waitForBlocked=async n=>{
    for(let i=0;i<80;i++){
      const locks=await db('pg_stat_activity').whereRaw("datname=current_database() AND wait_event_type='Lock'").select('pid');
      if(locks.length===n)return;
      await sleep(25);
    }
    assert.fail('Did not observe expected waits in the test pool');
  };
  // Hold a source writer, then attempt a switch. After waiting, the switch
  // must read the newly committed selector and return 409.
  const local=await db.transaction();
  let switchResult;
  try {
    await local('monitored_systems').where({id:owner}).forShare().first();
    await local('log_sources').insert({id:randomUUID(),system_id:owner,selector:{host:'^example$'}});
    switchResult=invoke('PUT /api/v1/systems/:id',change);
    await waitForBlocked(1);
    await local.commit();
  } finally {if(!local.isCompleted())await local.rollback();}
  assert.equal(await switchResult,409);
  assert.equal((await db('monitored_systems').first()).event_source,'postgresql');
  await db('log_sources').where({system_id:owner}).del();

  // Reverse order. Manual and Discovery requests wait and observe the
  // committed backend change. Neither may save a selector or consume a suggestion.
  const row={id:randomUUID(),status:'pending',updated_at:new Date().toISOString()};
  await db('discovery_suggestions').insert(row);
  const candidate={...row,host_pattern:'example',program_patterns:[]};
  const external=await db.transaction();
  let adding,merging;
  try {
    await external('monitored_systems').where({id:owner}).forUpdate().first();
    await external('monitored_systems').where({id:owner}).update(change);
    adding=invoke('POST /api/v1/sources',{system_id:owner,label:'local',selector:{host:'^example$'}});
    merging=commitSuggestion(db,candidate,identify(candidate,false),'test',owner);
    await waitForBlocked(2);
    await external.commit();
  } finally {if(!external.isCompleted())await external.rollback();}
  assert.equal(await adding,400);
  assert.equal(await merging,null);
  assert.equal((await db('discovery_suggestions').first()).status,'pending');
  assert.equal((await db('log_sources')).length,0);
  assert.equal((await db('audit_log')).length,0);
  // Concurrent requests by the same user in independent sessions share one
  // creation receipt. Two concurrent editors must not both publish a change.
  const localOwner=randomUUID(),currentUser={id:randomUUID(),username:'tester'};
  await db('monitored_systems').insert({id:localOwner});
  const write=async(path,body,id)=>{
    let status=200,result;
    await handlers.get(path)({body,params:{id},ip:'127.0.0.1',currentUser,currentSession:{id:randomUUID()}},
      {code(c){status=c;return this;},send(value){result=value;return value;}});
    return {status,result};
  };
  const create={system_id:localOwner,label:'retry',selector:{host:'^example$'},request_id:randomUUID()};
  const post=()=>write('POST /api/v1/sources',create);
  const saved=await Promise.all(Array.from({length:8},post));
  const {id,version:expected_version}=saved[0].result;
  assert.ok(id && expected_version);
  assert.ok(saved.every(x=>x.status===201&&x.result.id===id&&x.result.version===expected_version));
  assert.equal((await db('log_sources')).length,1);
  assert.equal((await db('audit_log').where({action:'source_create'})).length,1);
  const edits=await Promise.all(['A','B'].map(label=>write('PUT /api/v1/sources/:id',{label,expected_version},id)));
  const editStatuses=edits.map(x=>x.status).sort();
  assert.deepEqual(editStatuses,[200,409]);
  assert.equal((await post()).status,409);
  assert.equal((await db('log_sources').first()).label,edits.find(x=>x.status===200).result.label);
  // The same owner lock protects a score published just before deletion.
  // Conversely, an old scoring pass must not publish after a type switch.
  const victim=randomUUID(), event=randomUUID();
  await db('monitored_systems').insert({id:victim});
  await db('events').insert({id:event,system_id:victim});
  const scoring=await db.transaction();
  let deletion;
  try {
    await lockScoreOwners(scoring,[victim,victim]);
    deletion=write('DELETE /api/v1/systems/:id',{},victim);
    await waitForBlocked(1);
    await scoring('event_scores').insert({event_id:event});
    await scoring.commit();
  } finally { if (!scoring.isCompleted()) await scoring.rollback(); }
  assert.equal((await deletion).status,204);
  assert.equal((await db('event_scores')).length,0);
  assert.equal((await db('events')).length,0);
  const empty=randomUUID();
  await db('monitored_systems').insert({id:empty});
  const switching=await db.transaction();
  let afterSwitch;
  try {
    await switching('monitored_systems').where({id:empty}).forUpdate().first();
    afterSwitch=db.transaction(async trx=>lockScoreOwners(trx,[empty])).then(()=>false,
      err=>/ownership/.test(err.message));
    await waitForBlocked(1);
    await switching('monitored_systems').where({id:empty}).update(change);
    await switching.commit();
  } finally { if (!switching.isCompleted()) await switching.rollback(); }
  assert.equal(await afterSwitch,true);
  assert.equal((await write('PUT /api/v1/systems/:id',{event_source:'postgresql'},empty)).status,200);
  console.log(JSON.stringify({version,observedWaits:[1,2,1,1],publishedThenDeleted:true,staleWriterBlocked:true,switch:409,create:400,merge:'pending',wrongSources:0,
    writes:saved.length,receipts:1,editStatuses,lateRetry:409}));
} finally {
  try {await closeDb();} finally {await close();}
}
