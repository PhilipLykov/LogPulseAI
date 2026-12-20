import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { PGlite } from '@electric-sql/pglite';
import { CRITERIA } from '../../types/index.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import { changeStoredAck } from '../../services/PgEventSource.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { recalcEffectiveScores } from '../events/recalcScores.js';
import { metaAnalyzeWindow, WindowRulesChangedError } from './metaAnalyze.js';
import { runWindowWorkers } from './windowWorkers.js';
import { archiveCalibration } from './archiveSeries.js';

test('a normal rule edit cannot publish stale evidence or reach alert handoff', async t => {
  const pg = new PGlite();
  // A single embedded connection also ensures no transaction is retained
  // during the fake provider or external source callbacks.
  const db = knex({client:'pg', connection:{}, pool:{min:0,max:1}, acquireConnectionTimeout:3000});
  const mode = process.env.LOGPULSE_SCORE_MODE;
  process.env.LOGPULSE_SCORE_MODE = 'guarded';
  t.after(async () => {
    if (mode == null) delete process.env.LOGPULSE_SCORE_MODE;
    else process.env.LOGPULSE_SCORE_MODE = mode;
    await db.destroy(); await pg.close();
  });
  let afterSnapshot = '', snapshot = false, lockTimeout = false, ackTimeout = false;
  let sql: string[] = [];
  db.client.acquireRawConnection = async () => ({
    query({text,values}: {text:string;values:unknown[]}, cb:(err:unknown,res?:unknown)=>void) {
      sql.push(text);
      if (text.includes('ISOLATION LEVEL REPEATABLE READ')) snapshot=true;
      if (ackTimeout && text.includes('pg_advisory_xact_lock_shared(')) {
        ackTimeout=false;
        return cb(Object.assign(new Error('ACK busy'),{code:'55P03'}));
      }
      if (lockTimeout && /LOCK TABLE normal_behavior_templates/.test(text)) {
        lockTimeout=false;
        return cb(Object.assign(new Error('busy'),{code:'55P03'}));
      }
      pg.query(text,values).then(async r => {
        if (snapshot && /^COMMIT/i.test(text)) {
          snapshot=false;
          const edit=afterSnapshot;
          afterSnapshot='';
          if (edit) await pg.exec(edit);
        }
        cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()});
      }).catch(cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,event_source text,es_connection_id uuid,es_config jsonb);
    CREATE TABLE log_sources(id uuid,system_id uuid,label text);
    CREATE TABLE normal_behavior_templates(id uuid DEFAULT gen_random_uuid(),enabled boolean DEFAULT true,
      system_id uuid,pattern_regex text,host_pattern text,program_pattern text,notes text);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE analysis_jobs(window_id uuid PRIMARY KEY,system_id uuid,to_ts timestamptz,lease_id uuid,
      attempts int DEFAULT 0,historical bool DEFAULT false,held bool DEFAULT false,available_at timestamptz DEFAULT now(),
      first_deferred_at timestamptz,problem text);
    CREATE TABLE analysis_turns(system_id uuid PRIMARY KEY,last_claim timestamptz);
    CREATE TABLE events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),system_id uuid,timestamp timestamptz,
      message text,severity text,host text,program text,source_ip text,log_source_id uuid,connector_id uuid,
      facility text,service text,template_id uuid,acknowledged_at timestamptz,scored_at timestamptz DEFAULT now());
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,scored_at timestamptz,acknowledged_at timestamptz);
    CREATE TABLE meta_results(id uuid,window_id uuid UNIQUE,meta_scores jsonb,analysis_confidence real,
      summary text,findings jsonb,recommended_action text,key_event_ids jsonb);
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE llm_usage(id uuid,run_type text,model text,system_id uuid,window_id uuid,event_count int,
      token_input int,token_output int,request_count int,cost_estimate numeric);
    CREATE TABLE findings(id uuid,system_id uuid,status text,severity text,text text,criterion_slug text,confidence real,
      mitre_techniques jsonb,fingerprint text,occurrence_count int,consecutive_misses int,created_at timestamptz,
      last_seen_at timestamptz,reopen_count int,is_flapping bool,meta_result_id uuid,key_event_ids jsonb,
      resolved_at timestamptz,original_severity text);
  `);
  const a=randomUUID(), b=randomUUID(), src=randomUUID(), w=randomUUID();
  await db('monitored_systems').insert([a,b].map(id=>({id,name:'lab',event_source:'postgresql'})));
  await db('log_sources').insert({id:src,system_id:a,label:'fixture'});
  const mask={system_id:a,pattern_regex:'^alarm$',host_pattern:'^local$',program_pattern:'^worker$'};
  const globalEdit="INSERT INTO normal_behavior_templates(pattern_regex) VALUES ('.*')";
  let change: (()=>Promise<void>) | undefined;
  const llm={async metaAnalyze() {
    const findings = change ? [{text:'Unexpected access attempt', severity:'high',
      criterion:'it_security', event_refs:[1]}] : [];
    if (change) { const mutate=change;change=undefined;await mutate(); }
    return {result:{meta_scores:Object.fromEntries(CRITERIA.map(c=>[c.slug,0.5])),summary:'lab',
      findings,findingsFlat:findings.map(f=>f.text),key_event_refs:[1],resolvedFindingIndices:[],resolvedFindings:[],
      stillActiveFindingIndices:[],activeEvidence:[]},
      usage:{model:'gpt-6-luna',request_count:1,token_input:1200,token_output:100}};
  }} as unknown as LlmAdapter;
  const reset=async (days=0) => {
    await db.raw('TRUNCATE events,normal_behavior_templates,event_scores,analysis_jobs,windows,meta_results,effective_scores,llm_usage,findings');
    const ts = new Date(Date.now()-days*86400000-3600000).toISOString().slice(0,19);
    await db('windows').insert({id:w,system_id:a,trigger:'time',from_ts:ts+'.123450Z',to_ts:ts+'.123460Z'});
    await db.raw('INSERT INTO analysis_jobs(window_id,system_id,to_ts) SELECT id,system_id,to_ts FROM windows');
    for (const [us,message,risk] of [[450,'other',0.2],[459,'alarm',0.95],[460,'outside',0.99]] as const) {
      const id=randomUUID();
      await db('events').insert({id,system_id:a,host:'local',program:'worker',template_id:randomUUID(),
        timestamp:ts+'.123'+us+'Z',message,severity:'info',log_source_id:src});
      await db('event_scores').insert({event_id:id,criterion_id:1,score:risk});
    }
    sql=[];
  };
  const empty=async () => {
    for(const name of ['meta_results','effective_scores','findings']) assert.equal((await db(name)).length,0);
  };
  const usage=async (n:number)=>{
    const rows=await db('llm_usage').where({window_id:w});
    assert.equal(rows.length,n);
    for(const r of rows) {
      assert.deepEqual([r.request_count,r.token_input,r.token_output],[1,1200,100]);
      assert.ok(Number(r.cost_estimate)>0);
    }
  };
  const run=(historical=false)=>metaAnalyzeWindow(db,llm,w,{historical});
  await t.test('only paid publication waits for ACK and a lock timeout preserves the charge',async()=>{
    await reset();
    change=async()=>{
      assert.ok(sql.some(q=>q.includes('pg_try_advisory_xact_lock_shared(')));
      assert.ok(!sql.some(q=>q.includes('pg_advisory_xact_lock_shared(')));
      ackTimeout=true;
    };
    await assert.rejects(run(),{name:'WindowRulesBusyError'});
    assert.equal(ackTimeout,false);
    await empty();
    await usage(1);
    await reset();
    await db('event_scores').del();
    await run();
    assert.ok(sql.some(q=>q.includes('pg_try_advisory_xact_lock_shared(')));
    assert.ok(!sql.some(q=>q.includes('pg_advisory_xact_lock_shared(')));
    await usage(0);
  });
  for (const all of [false,true]) await t.test('an ACK during the paid window call invalidates publication, global='+all,async()=>{
    await reset();
    const alarm=await db('events').where({message:'alarm'}).first();
    change=async()=>{
      const scope=all?{}:{system_id:a,groupKey:alarm.template_id};
      const r=await changeStoredAck(db,{...scope,to:new Date().toISOString()},false);
      assert.equal(r.count,all?3:1);
    };
    await assert.rejects(run(),WindowRulesChangedError);
    await usage(1);
    await empty();
    await run();
    if (all) {
      assert.equal((await db('effective_scores')).length,0);
      await usage(1);
    } else {
      assert.equal((await db('effective_scores').where({criterion_id:1}).first()).max_event_score,0.2);
      await usage(2);
    }
  });

  await t.test('undo during the paid call restores the peak in the next snapshot',async()=>{
    await reset();
    const alarm=await db('events').where({message:'alarm'}).first();
    const scope={system_id:a,groupKey:alarm.template_id,to:new Date().toISOString()};
    assert.equal((await changeStoredAck(db,scope,false)).count,1);
    change=async()=>{assert.equal((await changeStoredAck(db,scope,true)).count,1)};
    await assert.rejects(run(),WindowRulesChangedError);
    await usage(1);
    await empty();
    await run();
    assert.equal((await db('effective_scores').where({criterion_id:1}).first()).max_event_score,0.95);
    await usage(2);
  });

  await t.test('an ACK rolled back or for a different owner or no changed rows does not repeat the request',async()=>{
    await reset();
    await db('events').where({message:'outside'}).update({system_id:b});
    const to=new Date().toISOString();
    change=async()=>{
      await assert.rejects(db.transaction(async trx=>{
        assert.equal((await changeStoredAck(trx,{system_id:a,to},false)).count,2);
        throw new Error('audit failed');
      }),/audit failed/);
      assert.equal((await changeStoredAck(db,{system_id:b,to},false)).count,1);
      assert.equal((await changeStoredAck(db,{system_id:a,to,groupKey:randomUUID()},false)).count,0);
    };
    await run();
    await usage(1);
    assert.equal((await db('effective_scores').where({criterion_id:1}).first()).max_event_score,0.95);
  });
  for(const disable of [false,true]) await t.test('change during a paid call, disable='+disable,async()=>{
    await reset();
    if(disable) await db('normal_behavior_templates').insert(mask);
    change=async()=>{
      if(disable) await db('normal_behavior_templates').update({enabled:false});
      else await db('normal_behavior_templates').insert(mask);
      assert.equal(await recalcEffectiveScores(db,a),0);
    };
    const alerts:number[]=[];
    const worker=()=>runWindowWorkers(db,{
      paused:async()=>false, analyze:async job=>{await run(job.historical);},
      alert:async()=>{alerts.push((await db('effective_scores').where({criterion_id:1}).first()).effective_value);},
    });
    assert.equal(await worker(),0);
    assert.deepEqual(alerts,[]);
    await usage(1); await empty();
    const job=await db('analysis_jobs').first();
    assert.deepEqual([job.problem,job.held,job.attempts,job.lease_id],['rules_changed',false,0,null]);
    await db('analysis_jobs').update({available_at:db.fn.now()});
    assert.equal(await worker(),1);
    assert.deepEqual(alerts,[disable?0.8:0.41]);
    await usage(2);
    assert.equal((await db('analysis_jobs')).length,0);
    assert.equal((await db('meta_results')).length,1);
    const insert=sql.findIndex(s=>s.includes('insert into "meta_results"'));
    const before=sql.slice(0,insert).reverse();
    const lock=before.findIndex(s=>s.includes('LOCK TABLE normal_behavior_templates IN SHARE MODE'));
    const verify=before.findIndex(s=>s.includes('AS revision'));
    assert.ok(insert>0 && verify>=0 && lock>verify && !before.slice(0,lock).some(s=>/^COMMIT/i.test(s)));
  });
  await t.test('only applicable enabled filters invalidate a result',async()=>{
    await reset();
    await db('normal_behavior_templates').insert(mask);
    change=async()=>{
      await db('normal_behavior_templates').update({notes:'operator comment'});
      await db('normal_behavior_templates').insert([{...mask,system_id:b},{...mask,enabled:false}]);
    };
    assert.deepEqual(await run(),{active:1}); await usage(1);
    assert.equal((await db('findings')).length,1);
    for(const edit of [{host_pattern:'^remote$'},{program_pattern:'^other$'},{pattern_regex:'^other$'},{system_id:b}]) {
      await reset();
      await db('normal_behavior_templates').insert(mask);
      change=async()=>{await db('normal_behavior_templates').update(edit)};
      await assert.rejects(run(),WindowRulesChangedError);
      await usage(1);await empty();
    }
  });
  await t.test('fresh check avoids a charge, archive changes do not expire as unscored inputs',async()=>{
    await reset(8);
    await db('analysis_jobs').update({historical:true});
    afterSnapshot=globalEdit;
    const count=await runWindowWorkers(db,{paused:async()=>false,analyze:async()=>{await run(true)},
      alert:async()=>{assert.fail('stale archive handoff')}});
    assert.equal(count,0);
    const job=await db('analysis_jobs').first();
    assert.deepEqual([job.problem,job.held,job.attempts],['rules_changed',false,0]);
    await usage(0);await empty();
  });
  for(const path of ['empty','zero','digest','series']) await t.test('edit before local publication: '+path,async tc=>{
    await reset();
    const historical=path==='digest'||path==='series';
    if(path==='empty') await db.raw(globalEdit);
    if(path==='zero') await db('event_scores').del();
    if(path==='digest') await db('event_scores').update({score:0.2});
    const take=tc.mock.method(archiveCalibration,'take',()=>true);
    if(path==='series'){
      await db('events').whereNot({message:'alarm'}).del();
      const {id}=await db('events').first();
      await db('events').update({message:'offering lease 192.0.2.8 for 00:11:22:33:44:55 without success',severity:'warning'});
      await db('event_scores').del();
      await db('event_scores').insert([[3,0.1],[4,0.1],[6,0.3]].map(([criterion_id,score])=>({event_id:id,criterion_id,score})));
      await db('analysis_jobs').update({lease_id:randomUUID(),historical:true,available_at:db.raw("now()+interval '5 minutes'")});
    }
    afterSnapshot=path==='empty'?'DELETE FROM normal_behavior_templates':globalEdit;
    await assert.rejects(run(historical),WindowRulesChangedError);
    assert.equal(take.mock.callCount(),0);
    assert.ok(sql.some(s=>s.includes('LOCK TABLE normal_behavior_templates')));
    await usage(0); await empty();
    if(path==='empty') await db.raw(globalEdit);
    else await db('normal_behavior_templates').del();
    await run(historical);
    assert.equal(take.mock.callCount(),path==='series'?1:0);
    assert.equal((await db('meta_results')).length,1);
    assert.equal((await db('effective_scores')).length,path==='empty'?0:6);
    await usage(0);
  });
  await t.test('one paid result during contention, no additional calls until the rule writer leaves',async()=>{
    await reset();
    let alerts=0;
    const worker=()=>runWindowWorkers(db,{
      paused:async()=>false, analyze:async()=>{await run();}, alert:async()=>{alerts++;},
    });
    change=async()=>{lockTimeout=true;};
    for(let i=0;i<4;i++){
      if(i) lockTimeout=true;
      assert.equal(await worker(),0);
      assert.equal(alerts,0);
      const job=await db('analysis_jobs').first();
      assert.deepEqual([job.problem,job.held,job.attempts,job.lease_id],['rules_busy',false,0,null]);
      await usage(1); await empty();
      await db('analysis_jobs').update({available_at:db.fn.now()});
    }
    const attempts=sql.filter(s=>s.includes('LOCK TABLE normal_behavior_templates'));
    assert.equal(attempts.length,5);
    assert.equal(attempts.filter(s=>s.includes('NOWAIT')).length,4);
    assert.equal(await worker(),1);
    assert.equal(alerts,1); await usage(2);
    assert.equal((await db('meta_results')).length,1);
    assert.equal((await db('analysis_jobs')).length,0);
  });
  await t.test('lock the owner and window before rules, never hold locks over a model call',async()=>{
    await reset();
    change=async()=>{
      const lock=sql.findIndex(s=>s.includes('LOCK TABLE normal_behavior_templates'));
      assert.ok(lock>0);
      assert.match(sql[lock-2],/from "monitored_systems".*for key share nowait/i);
      assert.match(sql[lock-1],/from "windows".*for key share nowait/i);
      assert.ok(sql.slice(lock).some(s=>/^COMMIT/i.test(s)));
      await db('windows').where({id:w}).delete();
    };
    await assert.rejects(run(),WindowRulesChangedError);
    assert.equal(sql.filter(s=>s.includes('LOCK TABLE normal_behavior_templates')).length,1);
    // The request cost survives removal without pointing at the deleted row.
    const charges=await db('llm_usage').select('window_id','system_id','request_count','cost_estimate');
    assert.equal(charges.length,1);
    assert.deepEqual([charges[0].window_id,charges[0].system_id,charges[0].request_count],[null,a,1]);
    assert.ok(Number(charges[0].cost_estimate)>0);
    await empty();
  });
  await t.test('ES filters have a revision and reads hold no PG connection',async tc=>{
    await reset();
    await db('monitored_systems').where({id:a}).update({event_source:'elasticsearch',
      es_connection_id:randomUUID(),es_config:{index_pattern:'stub'}});
    tc.mock.method(EsEventSource.prototype,'countEventsInTimeRange',async()=>{
      await db.raw(globalEdit); return 0;
    });
    tc.mock.method(EsEventSource.prototype,'getEventsInTimeRange',async()=>[]);
    await assert.rejects(run(),WindowRulesChangedError);
    await usage(0);await empty();
  });
});
