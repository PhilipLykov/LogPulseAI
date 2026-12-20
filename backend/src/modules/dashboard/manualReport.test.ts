import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { CRITERIA } from '../../types/index.js';
import { OpenAiAdapter } from '../llm/adapter.js';
import { registerDashboardRoutes } from './routes.js';
import { registerScoresRoutes } from '../scores/routes.js';
import { completeReport, reserveReport, reportStatus, waitForScoring } from './manualReport.js';

test('manual reports are isolated, bounded and attributed', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  let afterEvidence: (() => Promise<unknown>) | undefined;
  let beforeRetry: (() => Promise<unknown>) | undefined;
  let publicationFault: 'before' | 'after' | undefined;
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      const execute = async () => {
        const fault = /insert into "audit_log"/i.test(text) && values.includes('manual_report_finished')
          ? publicationFault : undefined;
        if (fault) publicationFault = undefined;
        if (fault === 'before') {
          await beforeRetry?.();
          throw Object.assign(new Error('temporary write failure'), {code:'40001'});
        }
        const result = await pg.query(text, values);
        if (fault === 'after') throw Object.assign(new Error('reply lost'), {code:'ECONNRESET'});
        if (afterEvidence && text.includes('per_event AS (') && text.includes('pending_count')) {
          const change = afterEvidence;
          afterEvidence = undefined;
          await change();
        }
        return result;
      };
      execute().then(res => cb(null, {
        ...res, command:text.trim().split(/\s/)[0].toUpperCase(), rowCount:res.affectedRows,
      }),cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('pipeline_config','{"effective_score_meta_weight":0.8}');
    CREATE TABLE monitored_systems(id text PRIMARY KEY, name text, event_source text);
    INSERT INTO monitored_systems VALUES ('a','A','postgresql');
    CREATE TABLE log_sources(id text,system_id text,label text);
    CREATE TABLE normal_behavior_templates(id text,system_id text,enabled boolean,pattern text,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time',created_at timestamptz DEFAULT now());
    CREATE TABLE events(id text PRIMARY KEY,system_id text,timestamp timestamptz,message text,severity text,template_id text,
      acknowledged_at timestamptz,scored_at timestamptz,host text,program text,service text,source_ip text,log_source_id text,connector_id uuid);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE es_event_metadata(system_id text,es_event_id text,event_timestamp timestamptz,scored_at timestamptz,acknowledged_at timestamptz);
    CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE meta_results(id text,window_id text,meta_scores jsonb,analysis_confidence real,summary text,
      findings jsonb,recommended_action text,key_event_ids jsonb);
    CREATE TABLE llm_usage(id text,run_type text,model text,system_id text,window_id text,event_count int,token_input int,
      token_output int,request_count int,cost_estimate real);
    CREATE TABLE audit_log(id text PRIMARY KEY, resource_id text, resource_type text,
      action text, details jsonb, at timestamptz DEFAULT now(), actor text, ip text, user_id text, session_id text);
    CREATE TABLE findings(id text PRIMARY KEY,status text);
    INSERT INTO findings VALUES ('live','open');
    INSERT INTO normal_behavior_templates VALUES ('rule','a',true,'normal','^normal$','^lab$',NULL);
    INSERT INTO events(id,system_id,timestamp,message,host,severity,scored_at,acknowledged_at)
      VALUES ('1','a',now()-interval '2 hours','server error','lab','error',now(),NULL),
      ('2','a',now()-interval '2 hours','normal','lab','info',NULL,NULL),
      ('3','a',now()-interval '2 hours','ack','lab','error',NULL,now()),
      ('4','a',now()-interval '9 days','outside','lab','error',NULL,NULL);
    INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('1',1,0.9),('2',1,1),('3',1,1);
  `);
  const actor = {currentUser:{id:'alice',username:'A'},ip:'localhost'} as any;
  const other = {apiKey:{id:'alice',name:'key'},ip:'localhost'} as any;
  const start = async (days=7) => {
    const job = await reserveReport(db,actor,'a',days);
    assert.equal(job.kind,'new');
    if (job.kind!=='new') throw Error('missing job');
    return job;
  };
  const status = (id:string) => reportStatus(db,'user:alice','a',id) as Promise<any>;
  const routes = new Map<string, any>();
  await registerDashboardRoutes({ get(path:string, _:any, handler:any) { routes.set(path,handler); },
    post(path:string, _:any, handler:any) {routes.set(path,handler);}, put(){} } as any);
  await registerScoresRoutes({ get(path:string, _:any, handler:any) { routes.set(path,handler); } } as any);
  const meta = (window_id:string, req=actor) => routes.get('/api/v1/systems/:id/meta')(
    {...req,params:{id:'a'},query:{window_id}}, {code(n:number){return {send:()=>n};},send:(r:any)=>r});
  const first = await start();
  const id = first.window.id;
  assert.equal((await status(id)).status,'processing');
  assert.deepEqual(await reserveReport(db,actor,'a',7),{kind:'existing',id});
  assert.equal((await reserveReport(db,other,'a',7)).kind,'busy');
  assert.equal(await reportStatus(db,'user:alice','b',id),null);
  assert.equal(await reportStatus(db,'key:alice','a',id),null);
  const calls:any[]=[];
  const llm = {async metaAnalyze(events:any[],description:string,_labels:any,context:any) {
    calls.push({events,description,context});
    return {
      result: {meta_scores:Object.fromEntries(CRITERIA.map(c=>[c.slug,0.25])),
        summary:'observed',findings:[],findingsFlat:[],resolvedFindingIndices:[],resolvedFindings:[],
        stillActiveFindingIndices:[]},
      usage:{model:'',token_input:12,token_output:3,request_count:1},
    };
  }} as any;
  await completeReport(db,llm,first,50);
  const result = await status(id);
  assert.equal(result.status,'done',result.error);
  assert.equal(result.event_count,1);
  assert.equal(result.window_id,id);
  assert.equal(calls.length,1);
  assert.equal(calls[0].events.length,1);
  assert.deepEqual(calls[0].context.openFindings,[]);
  assert.deepEqual(calls[0].context.previousSummaries,[]);
  assert.equal((await db('findings').first()).status,'open');
  assert.equal((await meta(id)).window_id,id);
  assert.equal(await meta(id,other),404);
  const reply = { code(n:number) {return {send:()=>n};}, send:(r:any)=>r };
  for (const req of [actor,other]) {
    const windows = await routes.get('/api/v1/windows')({...req,query:{}},reply);
    assert.equal(windows.length,req===actor ? 1 : 0);
    const direct = await routes.get('/api/v1/windows/:windowId/meta')({...req,params:{windowId:id}},reply);
    assert.equal(direct.window_id ?? direct,req===actor ? id : 404);
  }
  assert.equal(Object.keys(result.scores).length,6);
  await pg.exec(`
    INSERT INTO windows(id,system_id,from_ts,to_ts) SELECT 'scheduled','a',from_ts,to_ts FROM windows;
    INSERT INTO effective_scores VALUES ('scheduled','a',1,0,0,0,now());
  `);
  const recalc = () => routes.get('/api/v1/systems/:systemId/recalculate-scores')(
    {...actor,params:{systemId:'a'}}, reply);
  assert.deepEqual(await recalc(),{ok:true,recalc_status:'done',updated_rows:1});
  assert.deepEqual(await recalc(),{ok:true,recalc_status:'done',updated_rows:0});
  assert.ok(Number((await db('effective_scores').where({window_id:'scheduled'}).first()).max_event_score)>0.89);
  assert.equal((await db('effective_scores').where({window_id:id,criterion_id:1}).first()).effective_value,
    result.scores.it_security.effective);
  await pg.exec('ALTER TABLE effective_scores RENAME TO unavailable');
  assert.equal(await recalc(),503);
  await pg.exec('ALTER TABLE unavailable RENAME TO effective_scores');
  await db('effective_scores').update({effective_value:0});
  assert.deepEqual((await status(id)).scores,result.scores);

  await t.test('only eligible unscored events outside the 7-day horizon block a long report',async () => {
    const recent = db('events').where({id:'1'});
    const old = db('events').where({id:'4'});
    await recent.clone().update({scored_at:null});
    const mixed = await start(12);
    await completeReport(db,llm,mixed,50);
    const blocked = await status(mixed.window.id);
    assert.equal(blocked.status,'error');
    assert.match(blocked.error,/7-day automatic scoring window/);
    assert.match(blocked.error,/Settings → Dashboard.*Re-evaluate time window \(days\)/);
    assert.doesNotMatch(blocked.error,/wait for scheduled scoring/i);
    const audit = await db('audit_log').where({resource_id:mixed.window.id,action:'manual_report_finished'}).first();
    assert.deepEqual(audit.details,{failure:'outside_scoring_horizon'});
    assert.equal(calls.length,1);

    await old.clone().update({scored_at:db.fn.now()});
    const now = Date.now();
    let elapsed = 0;
    const clock = {
      now: () => now + elapsed,
      sleep: async (ms:number) => {
        elapsed += ms;
        await recent.clone().update({scored_at:db.fn.now()});
      },
    };
    assert.equal(await waitForScoring(db,mixed.window,clock),true);
    assert.equal(elapsed,10_000);
    await old.clone().update({scored_at:null,acknowledged_at:db.fn.now()});
    assert.equal(await waitForScoring(db,mixed.window,clock),true);
    await old.clone().update({acknowledged_at:null});
    assert.equal(await waitForScoring(db,mixed.window,clock),false);
    assert.equal(elapsed,10_000);

    // The automatic scorer includes the exact cutoff. If the event ages
    // out during a polling interval, the report must stop waiting.
    const cutoff = new Date((await old.clone().first()).timestamp).getTime() + 7*86400000;
    elapsed = 0;
    assert.equal(await waitForScoring(db,mixed.window,{
      now: () => cutoff + elapsed,
      sleep: async ms => { elapsed += ms; },
    }),false);
    assert.equal(elapsed,10_000);
  });
  const failing = await start();
  await completeReport(db,{async metaAnalyze(){ throw Error('private db information'); }} as any,failing,50);
  const error = await status(failing.window.id);
  assert.equal(error.status,'error');
  assert.doesNotMatch(error.error,/private/);
  assert.equal(await meta(failing.window.id),404);
  await t.test('scoring beyond 90s completes, stalled work stops at 180s without a second scorer',async () => {
    const now = Date.now();
    let elapsed = 0;
    await db('events').where({id:'1'}).update({scored_at:null});
    const clock = {
      now: () => now + elapsed,
      sleep: async (ms:number) => {
        elapsed += ms;
        if (elapsed >= 121_000) await db('events').where({id:'1'}).update({scored_at:db.fn.now()});
      },
    };
    assert.equal(await waitForScoring(db,first.window,clock),true);
    assert.equal(elapsed,130_000);
    await db('events').where({id:'1'}).update({scored_at:null});
    elapsed = 0;
    assert.equal(await waitForScoring(db,first.window,{...clock,sleep: async ms=>{elapsed+=ms;}}),false);
    assert.equal(elapsed,180_000);
    await db('events').where({id:'1'}).update({scored_at:db.fn.now()});
  });
  const during = async (change:()=>Promise<void>) => {
    const job=await start();
    const before=calls.length;
    await completeReport(db,{async metaAnalyze(...args:any[]) {
      await change();
      return llm.metaAnalyze(...args);
    }} as any,job,50);
    assert.equal(calls.length,before+1);
    const row=await db('audit_log').where({resource_id:job.window.id,action:'manual_report_finished'}).first();
    assert.equal('revision' in row.details,false);
    return status(job.window.id);
  };
  const log = async (action:string,system_id:string|null) => {
    await db('audit_log').insert({id:'action-'+action,action,resource_type:'events',
      details:JSON.stringify({system_id})});
  };
  await t.test('manual analysis never substitutes a free digest and ignores another system ACK', async () => {
    await db('events').where({id:'1'}).update({message:'routine',severity:'info'});
    await db('event_scores').where({event_id:'1'}).update({score:0});
    const current=await during(()=>log('event_acknowledge','b'));
    assert.equal(current.status,'done');
    assert.equal(current.event_count,1);
    await db('event_scores').where({event_id:'1'}).update({score:0.2});
    assert.equal((await during(async()=>{})).status,'done');
  });
  await t.test('ACK plus Undo with unchanged count invalidates a report, including global actions',async () => {
    const swapped=await during(async()=>{
      await db('events').where({id:'1'}).update({acknowledged_at:db.fn.now()});
      await db('events').where({id:'3'}).update({acknowledged_at:null,scored_at:db.fn.now()});
      await log('event_acknowledge_group','a');
      await log('event_unacknowledge_group','a');
    });
    assert.match(swapped.error,/changed/);
    assert.equal(swapped.scores,undefined);
    await db('events').where({id:'1'}).update({acknowledged_at:null});
    await db('events').where({id:'3'}).update({acknowledged_at:db.fn.now()});
    assert.match((await during(()=>log('event_unacknowledge',null))).error,/changed/);
  });
  await t.test('a new rule during the model call invalidates the report',async () => {
    const changed=await during(async()=>{await db('normal_behavior_templates').where({id:'rule'}).update({enabled:false});});
    assert.match(changed.error,/changed/);
    await db('normal_behavior_templates').where({id:'rule'}).update({enabled:true});
  });
  await db('events').where('id','1').update({acknowledged_at:db.fn.now()});
  const empty = await start();
  await completeReport(db,llm,empty,50);
  const none = await status(empty.window.id);
  assert.equal(none.status,'done');
  assert.equal(none.event_count,0);
  assert.equal(none.window_id,null);
  assert.deepEqual(none.scores,{});
  await t.test('a lost report receipt and a joined request replay the completed result without charging again',async () => {
    await db('events').where('id','1').update({acknowledged_at:null});
    const before = calls.length;
    const key='0a'.repeat(16), joined='0b'.repeat(16);
    const first=await reserveReport(db,actor,'a',7,key);
    if (first.kind!=='new') throw Error('missing initial reservation');
    const retry={kind:'existing',id:first.window.id};
    assert.deepEqual(await reserveReport(db,actor,'a',7,joined),retry);
    assert.equal((await reserveReport(db,other,'a',7,key)).kind,'busy');
    await completeReport(db,llm,first,50);
    const replay=await reserveReport(db,actor,'a',7,key);
    if (replay.kind==='new') await completeReport(db,llm,replay,50);
    assert.equal(calls.length-before,1,'the same paid operation ran twice');
    assert.deepEqual(replay,retry);
    assert.deepEqual(await reserveReport(db,actor,'a',7,joined),retry);
    const lookup=(token:string,user=actor,systemId='a')=>routes.get('/api/v1/systems/:systemId/re-evaluate-status/:jobId')(
      {...user,params:{systemId,jobId:'request-'+token}},reply);
    assert.equal((await lookup(key)).window_id,first.window.id);
    assert.equal((await lookup(joined)).window_id,first.window.id);
    assert.equal(await lookup(key,other),404);
    assert.equal(await lookup(key,actor,'b'),404);
    assert.equal(await lookup('0c'.repeat(16)),404);
    const next = await start();
    assert.deepEqual(await reserveReport(db,actor,'a',2,key),retry,'a new report must not mask an earlier receipt');
    await completeReport(db,llm,next,50);
    assert.equal(calls.length-before,2);
    const apiJob=await reserveReport(db,other,'a',7,key);
    if (apiJob.kind!=='new') throw Error('an API key is a different owner');
    assert.equal((await lookup(key,other)).status,'processing');
    assert.equal((await lookup(key)).window_id,first.window.id);
    await completeReport(db,llm,apiJob,50);
    for (const bad of [false,{},[],null,'short','x'.repeat(32),'f'.repeat(33)]) {
      const res=await routes.get('/api/v1/systems/:systemId/re-evaluate')(
        {...actor,params:{systemId:'a'},body:{request_id:bad}},reply);
      assert.equal(res,400);
    }
  });
  await t.test('reports reserve only the confirmed period and always honour the first receipt',async () => {
    const windows = () => db('windows').count('* as n').first();
    const before = await windows();
    const request = 'ba'.repeat(16), joined = 'bc'.repeat(16);
    for (const bad of [null,'2',0,91,false,{},[7]]) {
      assert.equal(await routes.get('/api/v1/systems/:systemId/re-evaluate')(
        {...actor,params:{systemId:'a'},body:{request_id:request,expected_days:bad}},reply),400);
    }
    const config = async () => ({reeval_window_days: 30, reeval_max_events: 312});
    assert.equal((await reserveReport(db,actor,'a',config,request,1)).kind,'period_changed');
    assert.deepEqual(await windows(),before);
    assert.equal(await reportStatus(db,'user:alice','a','request-'+request),null);
    const job = await reserveReport(db,actor,'a',2,request,2);
    if (job.kind !== 'new') throw Error('missing reservation');
    assert.equal(Date.parse(job.window.to_ts)-Date.parse(job.window.from_ts),2*86400000);
    const retry = {kind:'existing', id:job.window.id};
    assert.deepEqual(await reserveReport(db,actor,'a',config,request,2),retry);
    assert.equal((await reserveReport(db,actor,'a',config,joined,30)).kind,'busy');
    assert.equal(await reportStatus(db,'user:alice','a','request-'+joined),null);
    await completeReport(db,llm,job,50);
    assert.deepEqual(await reserveReport(db,actor,'a',config,request,2),retry);
    const second = await reserveReport(db,actor,'a',async () => ({reeval_window_days: 2, reeval_max_events:312}),joined,2);
    if (second.kind !== 'new') throw Error('a rejected join must not reserve a receipt');
    assert.equal(second.maxEvents,312);
    await completeReport(db,llm,second,second.maxEvents);
  });
  await t.test('a group ACK and Reopen during the scoring wait invalidate the report before charging',async () => {
    const job = await start();
    const before = calls.length;
    await db('events').where({id:'1'}).update({scored_at:null});
    let elapsed = 0;
    const startTime = Date.now();
    try {
      await completeReport(db,llm,job,50,{
        now:()=>startTime+elapsed,
        sleep:async ms=>{
          elapsed += ms;
          await pg.exec(`
            UPDATE events SET acknowledged_at = now() WHERE id='1';
            UPDATE events SET acknowledged_at = NULL, scored_at = now() WHERE id='3';
            INSERT INTO audit_log(id,action,resource_type,details) VALUES
              ('wait-ack','event_acknowledge_group','events','{"system_id":"a"}'),
              ('wait-undo','event_unacknowledge_group','events','{"system_id":"a"}');
          `);
        },
      });
      assert.equal(elapsed,10_000);
      assert.equal(calls.length,before,'the new selection was submitted without a fresh request');
      assert.match((await status(job.window.id)).error,/changed/);
    } finally {
      await pg.exec("UPDATE events SET acknowledged_at=NULL,scored_at=now() WHERE id='1'; UPDATE events SET acknowledged_at=now() WHERE id='3'");
    }
  });
  await t.test('an ACK committed after the evidence query suppresses dispatch', async () => {
    const job = await start();
    const before = calls.length;
    afterEvidence = () => pg.exec(`
      UPDATE events SET acknowledged_at = now() WHERE id='1';
      INSERT INTO audit_log(id,action,resource_type,details) VALUES
        ('late-ack','event_acknowledge','events','{"system_id":"a"}');
    `);
    try {
      await completeReport(db,llm,job,50);
      assert.equal(afterEvidence,undefined);
      assert.equal(calls.length,before,'an obsolete input was sent to the provider');
      assert.match((await status(job.window.id)).error,/changed/);
      assert.equal((await db('llm_usage').where({window_id:job.window.id})).length,0);
    } finally {
      afterEvidence = undefined;
      await pg.exec("UPDATE events SET acknowledged_at=NULL WHERE id='1'");
    }
  });
  await t.test('a removed window cannot dispatch evidence already read into memory', async () => {
    const job = await start();
    const before = calls.length;
    afterEvidence = () => pg.query('DELETE FROM windows WHERE id=$1',[job.window.id]);
    try {
      await completeReport(db,llm,job,50);
      assert.equal(afterEvidence,undefined);
      assert.equal(calls.length,before);
      assert.match((await status(job.window.id)).error,/changed/);
    } finally {
      afterEvidence = undefined;
    }
  });
  await t.test('a partial purge can remove evidence without deleting the entire manual window', async () => {
    const job = await start();
    const before = calls.length;
    afterEvidence = () => pg.exec(`
      DELETE FROM events WHERE id='1';
      INSERT INTO audit_log(id,action,resource_type,details) VALUES
        ('partial-purge','events_bulk_delete','events',
         jsonb_build_object('system_id','a','deleted_events',1,'from',now()-interval '3 hours','to',now()-interval '1 hour'));
    `);
    const original = await db('events').where({id:'1'}).first();
    try {
      await completeReport(db,llm,job,50);
      assert.equal(afterEvidence,undefined);
      assert.equal(calls.length,before,'deleted event data was sent to the provider');
      assert.match((await status(job.window.id)).error,/changed/);
      assert.equal(await meta(job.window.id),404);
    } finally {
      afterEvidence = undefined;
      await db('events').insert(original);
    }
  });
  await t.test('a disjoint deletion or another system does not invalidate a paid result',async () => {
    const job=await start();
    await completeReport(db,{async metaAnalyze(...args:any[]) {
      await db('audit_log').insert([
        {id:'disjoint',resource_type:'events',action:'events_bulk_delete',details:{from:job.window.to_ts}},
        {id:'unrelated',resource_type:'events',action:'events_bulk_delete',details:{system_id:'b'}},
      ]);
      return llm.metaAnalyze(...args);
    }} as any,job,50);
    assert.equal((await status(job.window.id)).status,'done');
  });
  await t.test('real adapter selection respects a new provider pause and a failed receipt cannot pay twice',async t => {
    const key = 'a9'.repeat(16);
    const job = await reserveReport(db,actor,'a',7,key);
    if (job.kind!=='new') throw Error('missing reservation');
    const invoke = t.mock.method(OpenAiAdapter.prototype,'metaAnalyze',async () => { throw Error('simulated rejection'); });
    const provider = new OpenAiAdapter({apiKey:'test-key'});
    const health = db('app_config').where({key:'llm_provider_health'});
    const prev = await health.clone().first();
    afterEvidence = () => db('app_config').insert({key:'llm_provider_health',
      value:{state:'paused',reason:'quota',pause_until:new Date(Date.now()+60000).toISOString()}}).onConflict('key').merge();
    try {
      await completeReport(db,provider,job,50);
      assert.match((await status(job.window.id)).error,/paused/);
      assert.equal(invoke.mock.callCount(),0);
    } finally {
      afterEvidence = undefined;
      await health.clone().del();
      if (prev) await db('app_config').insert(prev);
    }
    assert.deepEqual(await reserveReport(db,actor,'a',7,key),{kind:'existing',id:job.window.id});
    const key2 = 'a8'.repeat(16);
    const failed = await reserveReport(db,actor,'a',7,key2);
    if (failed.kind!=='new') throw Error('missing reservation');
    await completeReport(db,provider,failed,50);
    assert.match((await status(failed.window.id)).error,/provider/);
    assert.deepEqual(await reserveReport(db,actor,'a',7,key2),{kind:'existing',id:failed.window.id});
    assert.equal(invoke.mock.callCount(),1);
  });
  await t.test('an expired job must not start a paid request',async () => {
    const job = await start();
    const before = calls.length;
    await db('windows').where({id:job.window.id}).update({created_at:db.raw("now()-interval '16 minutes'")});
    await db('audit_log').where({resource_id:job.window.id}).update({at:db.raw("now()-interval '16 minutes'")});
    assert.equal((await status(job.window.id)).status,'error');
    await completeReport(db,llm,job,50);
    assert.equal(calls.length,before);
    assert.equal((await status(job.window.id)).status,'error');
  });
  await t.test('expiry during inference cannot revive a timed-out job and still records usage',async () => {
    const job = await start();
    await completeReport(db,{async metaAnalyze(...args:any[]) {
      await db('windows').where({id:job.window.id}).update({created_at:db.raw("now()-interval '16 minutes'")});
      await db('audit_log').where({resource_id:job.window.id}).update({at:db.raw("now()-interval '16 minutes'")});
      assert.equal((await status(job.window.id)).status,'error');
      return llm.metaAnalyze(...args);
    }} as any,job,50);
    assert.equal((await db('llm_usage').where({window_id:job.window.id})).length,1);
    assert.equal((await status(job.window.id)).status,'error');
    assert.equal(await meta(job.window.id),404);
  });
  for (const fault of ['before','after'] as const) await t.test('completion survives lost acknowledgement '+fault+' commit',async () => {
    const requestId = (fault==='before'?'03':'04').repeat(16);
    const job = await reserveReport(db,actor,'a',7,requestId);
    if (job.kind!=='new') throw Error('missing reservation');
    const before = calls.length;
    publicationFault = fault;
    try {
      await completeReport(db,llm,job,50);
      assert.equal(publicationFault,undefined);
      assert.equal((await status(job.window.id)).status,'done');
      assert.deepEqual(await reserveReport(db,actor,'a',7,requestId),{kind:'existing',id:job.window.id});
      assert.equal(calls.length,before+1);
      assert.equal((await db('audit_log').where({resource_id:job.window.id,action:'manual_report_finished'})).length,1);
      assert.equal((await db('llm_usage').where({window_id:job.window.id})).length,1);
    } finally {
      publicationFault = undefined;
      await db('windows').where({id:job.window.id}).update({created_at:db.raw("now()-interval '16 minutes'")});
    }
  });
  await t.test('completion retry rechecks eligibility and never replays inference',async () => {
    const job = await start();
    const before = calls.length;
    publicationFault = 'before';
    beforeRetry = () => pg.exec(`
      UPDATE events SET acknowledged_at = now() WHERE id='1';
      INSERT INTO audit_log(id,action,resource_type,details) VALUES
        ('publication-ack','event_acknowledge','events','{"system_id":"a"}');
    `);
    try {
      await completeReport(db,llm,job,50);
      assert.equal(calls.length,before+1);
      assert.equal((await db('llm_usage').where({window_id:job.window.id})).length,1);
      assert.match((await status(job.window.id)).error,/changed/);
      assert.equal(await meta(job.window.id),404);
    } finally {
      beforeRetry = undefined;
      publicationFault = undefined;
    }
  });
  const abandoned = await start();
  await pg.exec("UPDATE windows SET created_at=now()-interval '20 minutes'; UPDATE audit_log SET at=now()-interval '20 minutes'");
  assert.equal((await status(abandoned.window.id)).status,'error');
  assert.equal((await start()).kind,'new');
});
