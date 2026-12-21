import assert from 'node:assert/strict';
import { test } from 'node:test';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {getDb,closeDb} from '../../db/index.js';
import {up} from '../../db/migrations/042_attention.js';
import {incidentBoard} from './routes.js';
import {persist} from './windows.js';
import {reduceWindow,type Fact} from './incidents.js';

test('one snapshot for review groups, evidence exclusions and directed impact',async t=>{
  const pg=new PGlite(),db=getDb();
  db.client.pool.min=0;db.client.pool.max=1;
  db.client.acquireRawConnection=async()=>({query({text,values}:{text:string;values:unknown[]},cb:(error:unknown,result?:unknown)=>void){
    pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await closeDb();await pg.close()});
  await pg.exec(`
    CREATE TABLE app_config(key text primary key, value jsonb not null);
    CREATE TABLE monitored_systems(id uuid primary key, event_source text default 'postgresql');
    CREATE TABLE normal_behavior_templates(id uuid primary key,system_id uuid,enabled bool,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE windows(id uuid primary key, system_id uuid, from_ts timestamptz, to_ts timestamptz, trigger text default 'time');
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,effective_value real,impact jsonb);
    CREATE TABLE events(id uuid primary key,system_id uuid,log_source_id uuid,program text,host text,service text,
      source_ip text,connector_id uuid,trace_id text,span_id text,message text,timestamp timestamptz,received_at timestamptz,
      acknowledged_at timestamptz,scored_at timestamptz);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz);
  `);
  await db.transaction(up);
  const a=randomUUID(),b=randomUUID(),c=randomUUID(),start=Date.now()-300000;
  const systems=[a,b,c],source=systems.map(()=>randomUUID());
  await db('monitored_systems').insert(systems.map(id=>({id})));
  const insert=async(system:number,message:string,offset:number,score:number,trace_id?:string,span_id?:string)=>{
    const timestamp=new Date(start+offset),id=randomUUID();
    const event={id,system_id:systems[system],log_source_id:source[system],host:'server-'+system,
      program:'agent-'+system,message,timestamp};
    await db('events').insert({...event,trace_id,span_id,received_at:timestamp,scored_at:timestamp});
    await db('event_scores').insert({event_id:id,criterion_id:6,score_type:'event',score});
    return {...event,score,axis:6};
  };
  const ids=[randomUUID(),randomUUID(),randomUUID()];
  const events:Fact[][]=[[],[]];
  const expected=async(n:number)=>{
    const r=await incidentBoard(db);
    assert.equal(r.correlation_status,'ready');
    assert.equal(r.groups.length,n);
    return r;
  };
  for(const system of [0,1]){
    for(const [i,id] of ids.entries())events[system].push(await insert(system,JSON.stringify({
      operation:'replicate',object_id:id,target:'warehouse',outcome:'failed',
    }),i*16000,.45));
    const w=randomUUID();
    await db('windows').insert({id:w,system_id:systems[system],from_ts:new Date(start-10000),to_ts:new Date(start+90000)});
    await db('effective_scores').insert({window_id:w,criterion_id:6,system_id:systems[system],effective_value:.65,
      impact:JSON.stringify({kind:'operation',refs:events[system].map(e=>e.id)})});
  }
  const result=await expected(1),group=result.groups[0];
  assert.equal(group.basis,'mirror');assert.equal(group.cause_system_id,null);
  assert.equal(group.observations,3);
  assert.equal(result.incidents.length,0);
  assert.equal(group.systems.every(m=>m.role==='observer'&&m.evidence.length===3),true);
  assert.doesNotMatch(JSON.stringify(result),/warehouse|server-|agent-|object_id|fingerprint|replicate/);
  assert.deepEqual((await expected(1)).groups,result.groups);
  const one=events[0][1].id;
  await db('events').where({id:one}).update({acknowledged_at:new Date()});await expected(0);
  await db('events').where({id:one}).update({acknowledged_at:null,scored_at:null});await expected(0);
  await db('events').where({id:one}).update({scored_at:new Date()});
  await db('normal_behavior_templates').insert({id:randomUUID(),system_id:a,enabled:true,pattern_regex:ids[1]});
  await expected(0);
  await db('normal_behavior_templates').update({enabled:false});
  await db('event_scores').insert({event_id:one,criterion_id:5,score_type:'event',score:.9});await expected(0);
  await db('event_scores').where({criterion_id:5}).del();
  await expected(1);
  const third=await insert(2,events[1][0].message,0,.45);await expected(0);
  await db('events').where({id:third.id}).update({message:'{"operation":"'+ 'x'.repeat(4096)});
  const big=await incidentBoard(db);
  assert.equal(big.correlation_status,'partial');assert.deepEqual(big.groups,[]);
  await db('events').where({id:third.id}).del();
  const left=reduceWindow([],events[0].map(e=>({...e,score:.7})),randomUUID(),Date.now());
  await persist(db,left);
  const board=await expected(1);
  assert.equal(board.incidents.length,3);
  assert.equal(board.groups[0].systems.find(s=>s.system_id===a)?.incident_ids.length,3);
  await db('attention_incidents').where({id:left[0].id}).update({state:'acknowledged',acknowledged_at:new Date()});
  assert.equal((await expected(0)).incidents.length,3);
  await db('attention_incidents').del();
  await db('events').del();await db('effective_scores').del();
  const lines:Fact[][]=[[],[]];
  for(let i=0;i<2;i++){
    const trace=randomUUID().replaceAll('-','');
    lines[0].push(await insert(0,'ERROR: backend stock unavailable: no healthy endpoints',3000*i,.95,trace,'ad321456012304a'+i));
    lines[1].push(await insert(1,'{"operation":"publish","target":"stock","outcome":"failed"}',3000*i+300,.7,trace,'ba1045231548bc8'+i));
  }
  const cards=lines.flatMap(facts=>reduceWindow([],facts,randomUUID(),Date.now()));
  await persist(db,cards);
  assert.equal((await expected(0)).incidents.length,2);
  await db('system_dependencies').insert({system_id:b,depends_on:a});
  const directed=await expected(1);
  const restricted=await incidentBoard(db,false);
  assert.equal(restricted.incidents.length,2);
  assert.deepEqual(restricted.groups,[]);
  assert.equal(directed.groups[0].basis,'dependency');
  assert.equal(directed.groups[0].cause_system_id,a);
  assert.equal(directed.groups[0].systems.find(m=>m.role==='affected')?.system_id,b);
  assert.doesNotMatch(JSON.stringify(directed.groups),/ad321456|ba104523|stock|publish/);
  await db('system_dependencies').del();await expected(0);
  await db('system_dependencies').insert({system_id:b,depends_on:a});
  await insert(0,'Service stock restored',5500,.1);
  assert.equal((await expected(0)).incidents.length,2);
  await db('attention_incidents').del();await db('events').del();
  const fqdn='ledger.svc.internal';
  const down=JSON.stringify({resource:fqdn,required_replicas:1,total_replicas:4,available_replicas:0});
  const failure=()=>JSON.stringify({operation:'charge',target:fqdn,outcome:'failed',request_id:randomUUID()});
  const status='Endpoint '+fqdn+' is unavailable';
  const server=[await insert(0,down,0,.96),await insert(0,down,60000,.96)];
  await db('events').where({system_id:a}).update({service:fqdn});
  const call=await insert(1,failure(),11000,.46);
  const caller=[await insert(1,status,10000,.7),call,await insert(1,status,43000,.7),await insert(1,failure(),44000,.45)];
  await persist(db,[...reduceWindow([],server.map(f=>({...f,service:fqdn})),randomUUID(),Date.now()),
    ...reduceWindow([],caller,randomUUID(),Date.now())]);
  const named=(await expected(1)).groups[0];
  assert.equal(named.cause_system_id,a);
  assert.deepEqual(new Set(named.systems.find(s=>s.system_id===b)?.evidence),new Set(caller.map(e=>e.id)));
  const competitor=await insert(2,down,1000,.91);await expected(0);
  await db('events').where({id:competitor.id}).del();await expected(1);
  await db('events').where({id:call.id}).update({acknowledged_at:new Date()});await expected(0);
  await db('events').where({id:call.id}).update({acknowledged_at:null});await expected(1);
  await insert(1,failure().replace('failed','success'),50000,.1);await expected(0);
  await db.schema.dropTable('effective_scores');
  const fallback=await incidentBoard(db);
  assert.equal(fallback.correlation_status,'unavailable');
  assert.deepEqual(fallback.groups,[]);assert.equal(fallback.incidents.length,2);
});
