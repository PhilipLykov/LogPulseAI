import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { invalidateAiConfigCache } from '../llm/aiConfig.js';
import { invalidatePrivacyFilterCache } from '../llm/llmPrivacyFilter.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { observedOutcome, withRestartEvidence } from './outcomePolicy.js';
import { groupTemplateEvents, extractTemplatesAndDedup, reserveLocalPage } from './dedup.js';
import { runPerEventScoringJob } from './scoringJob.js';
import { PgEventSource } from '../../services/PgEventSource.js';

const event = { id:'1', system_id:'A', host:'one', severity:'info', program:'app' };
const trace = (n:string, status=200) => '- - {"event":"GET","trace_id":"' + n.repeat(32) +
  '","spanId":"' + n.repeat(16) + '","status":' + status + '}';
test('volatile structured IDs and known syslog headers keep risk-bearing details', () => {
  const size = (...messages:string[]) => groupTemplateEvents(messages.map((message, i) =>
    ({...event, id:String(i), message}))).length;
  assert.equal(size(trace('a'),trace('b'),trace('c',500),trace('0')),3);
  assert.equal(size(trace('a').replace('trace_id','user_id'),trace('b').replace('trace_id','user_id')),2);
  assert.equal(size(trace('a').replace('spanId','session'),trace('b').replace('spanId','session')),2);
  assert.equal(size('{"trace_id":"success"}','{"trace_id":"failed"}'),2);
  assert.equal(size('{"trace_id":"123"}','{"trace_id":"456"}'),2);
  const session = (n:string, user='bob') => '- - systemd-logind['+n+']: New session c'+n+' of user '+user+'.';
  assert.equal(size(session('12'),session('36'),session('14','alice')),2);
  const ssh = (n:number, user='bob') => '- - sshd['+n+']: Accepted publickey for '+user+' from 192.0.2.8 port '+n+' ssh2';
  assert.equal(size(ssh(12000),ssh(12001),ssh(12002,'alice'),ssh(22)),3);
  assert.equal(size(...[12000,12001].map(n=>ssh(n).replace('Accepted','Failed'))),2);
  assert.equal(size(ssh(12000),ssh(12001).replace('192.0.2.8','192.0.2.9')),2);
  const a = { ...event, message:trace('a') };
  for (const change of [{severity:'error'},{system_id:'B'},{host:'two'},{program:'proxy'},
    {service:'http'},{source_ip:'192.0.2.8'},{log_source_id:'other'}]) {
    assert.equal(groupTemplateEvents([a,{...a,id:'2',message:trace('b'),...change}]).length,2);
  }
});

function restartNotice(label:string,service:string,n=1) {
  const message=label+': systemd restarted the daemon '+n+' time(s); inspect its journal';
  return {event:'service_health_transition',service,message,summary:label+': '+message};
}

test('a reported restart is neither evidence of recovery nor proof of a restart loop',()=>{
  const score={it_security:0.9,performance_degradation:0,failure_prediction:0,operational_risk:0,
    compliance_audit:0.6,anomaly:0.1};
  const report=restartNotice('Order indexer','order-worker');
  const raw=JSON.stringify(report);
  const expected={...score,operational_risk:0.3};
  for(const candidate of [raw,'- - '+raw, JSON.stringify(restartNotice('Почтовая очередь','send-2',25))]) {
    assert.deepEqual(withRestartEvidence(candidate,score),expected);
    assert.equal(observedOutcome(candidate),undefined);
  }
  const high={...score,operational_risk:0.9};
  assert.equal(withRestartEvidence(raw,high),high);
  for(const other of [raw.slice(0,-1),raw.replace('{','{"message":"fault",'),JSON.stringify({...report,summary:'Recovered'}),
    JSON.stringify({...report,planned:true}),JSON.stringify({...report,service:'demo-worker'}),
    JSON.stringify({...report,event:'previous_health'}),JSON.stringify(restartNotice('Billing','unit',0)),
    JSON.stringify(restartNotice('Maintenance','unit')),JSON.stringify({...report,message:report.message+' failed'}),
    report.message, 'Example '+raw]) assert.equal(withRestartEvidence(other,score),score);
  assert.equal(score.operational_risk,0);
});

test('template cost and historical page boundaries on PostgreSQL', async t => {
  const pg = new PGlite();
  const db = knex({client:'pg', connection:{}, pool:{min:0,max:1}});
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text:string; values:unknown[] }, cb:(err:unknown,res?:unknown)=>void) {
      pg.query(text,values).then(result=>cb(null,{...result,rowCount:result.affectedRows,
        command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  function resetConfigs() { invalidateAiConfigCache(); invalidatePrivacyFilterCache(); }
  t.after(async () => { resetConfigs(); await db.destroy(); await pg.close(); });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES('token_optimization','{"scoring_batch_size":4}');
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text,description text);
    INSERT INTO monitored_systems VALUES(md5('a')::uuid,'postgresql','A'),(md5('b')::uuid,'postgresql','B');
    CREATE TABLE analysis_jobs(system_id uuid,window_id uuid,held boolean,historical boolean,to_ts timestamptz);
    CREATE TABLE windows(id uuid,from_ts timestamptz);
    CREATE TABLE log_sources(id uuid,system_id uuid,label text);
    CREATE TABLE normal_behavior_templates(id uuid DEFAULT gen_random_uuid(),enabled boolean,system_id uuid,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE events(id uuid PRIMARY KEY,system_id uuid,"timestamp" timestamptz,message text,severity text,
      host text,program text,service text,source_ip text,log_source_id uuid,scored_at timestamptz,facility text,connector_id uuid,
      acknowledged_at timestamptz,template_id uuid,received_at timestamptz);
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(id uuid PRIMARY KEY,event_id text,criterion_id int,score real,score_type text,
      UNIQUE(event_id,criterion_id,score_type),reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz,last_scored_at timestamptz,cached_scores jsonb,
      score_count int,avg_max_score numeric);
    CREATE TABLE llm_usage(id uuid PRIMARY KEY,run_type text,model text,system_id uuid,
      event_count int,token_input int,token_output int,request_count int,cost_estimate numeric);
  `);
  const calls: Array<{system:string; messages:string[]; labels:string[]; scope?:unknown}> = [];
  const llm = {async scoreEvents(events:{message:string}[],system:string,labels:string[],options?: {sourceScope?:unknown}) {
    calls.push({system, labels, scope:options?.sourceScope, messages:events.map(e=>e.message)});
    return {
      usage:{model:'test',request_count:1,token_input:500,token_output:100},
      scores:events.map(e=>({it_security:e.message.includes('500}')?0.9:0.1,
        performance_degradation:0,failure_prediction:0,anomaly:0,compliance_audit:0,operational_risk:0})),
    };
  }} as unknown as LlmAdapter;
  const reset = async () => {
    calls.length = 0;
    await pg.exec(`TRUNCATE events,message_templates,event_scores,llm_usage,analysis_jobs,windows;
      DELETE FROM app_config WHERE key<>'token_optimization';`);
    resetConfigs();
  };
  const run = (chunkSize=5) => runPerEventScoringJob(db,llm,{
    chunkSize, maxChunks:1, passMs:90_000, prioritizeLive:true,
  });
  const insert = async (messages:string[],system='a',age='2 hours') => {
    await db.raw(`INSERT INTO events(id,system_id,"timestamp",message,severity)
      SELECT gen_random_uuid(),md5(?)::uuid,now()-?::interval+n*interval '1 second',message,'error'
      FROM unnest(?::text[]) WITH ORDINALITY t(message,n)`,[system,age,messages]);
  };
  const sizes = () => calls.map(c=>c.messages.length);
  await t.test('reservation preserves IDs and only new links update counters and observation time',async()=>{
    await reset();
    const msg='disk warning, "quoted" {braces} '+String.raw`c:\logs\test`+' Пример';
    await insert([msg,msg]);
    const read=()=>db('events').select('id','system_id','message',db.raw('"timestamp"::text AS "timestamp"'));
    const events=await read();
    const [first]=await extractTemplatesAndDedup(db,events);
    assert.equal(first.templateId[14],'7');
    const slot=()=>db('message_templates').where({id:first.templateId});
    assert.equal((await slot().first()).occurrence_count,2);
    await slot().update({last_seen_at:'2024-01-01T00:00:00Z'});
    const before=await slot().first();
    const [retry]=await extractTemplatesAndDedup(db,events);
    assert.equal(retry.templateId,first.templateId);
    assert.deepEqual(await slot().first(),before);
    const created=new Set<string>();
    const mixed=[events[0],{...events[1],message:'different'}];
    await db.transaction(t=>reserveLocalPage(t,groupTemplateEvents(mixed),created));
    assert.equal(created.size,1);
    assert.ok(!created.has(first.templateId));
    await insert([msg]);
    await extractTemplatesAndDedup(db,await read());
    const after=await slot().first();
    assert.equal(after.occurrence_count,3);
    assert.ok(new Date(after.last_seen_at)>new Date(before.last_seen_at));
    await slot().update({system_id:db.raw("md5('b')::uuid")});
    await assert.rejects(extractTemplatesAndDedup(db,events),/owner changed/);
  });
  await t.test('quota-only scans preserve leases, recoveries, misses and the pending paid probe',async()=>{
    await reset();
    const warm='sample for cache';
    await insert([warm]);
    await run();
    await insert([warm,'not assessed']);
    await insert(['ack','ignore this','fresh'],'a','2 minutes');
    await db('events').where({message:'ack'}).update({acknowledged_at:new Date()});
    const mask={enabled:true,pattern_regex:'^ignore this$'};
    await db('normal_behavior_templates').insert(mask);
    const pause={state:'paused',reason:'quota',consecutive_failures:3,pause_until:new Date(Date.now()+600000).toISOString()};
    const set=async(value:object)=>db('app_config').insert({key:'llm_provider_health',value:JSON.stringify(value)}).onConflict('key').merge();
    const offline=()=>runPerEventScoringJob(db,llm,{quotaOnly:true,chunkSize:10});
    await set(pause);
    assert.equal((await offline()).scored,0); // legacy repair missing
    await db('app_config').insert({key:'llm_quota_recovery_v2',value:'{}'});
    for(const state of [{...pause,reason:'auth'},{state:'ok'},{...pause,pause_until:new Date(Date.now()+10000).toISOString()}]){
      await set(state);assert.equal((await offline()).scored,0);
    }
    assert.equal((await db('events').whereNotNull('template_id')).length,1);
    await set(pause);
    const result=await offline();
    assert.equal(result.scored,1);
    assert.equal(result.llmPaused,true);
    assert.equal(result.errors,0);
    assert.equal((await db('events').where({message:warm}).whereNotNull('scored_at')).length,2);
    assert.equal((await db('events').whereNull('scored_at').whereNotNull('template_id')).length,2);
    assert.equal((await db('events').where({message:'ack'}).first()).template_id,null);
    assert.equal((await db('events').whereNotNull('scored_at')).length,3);
    assert.deepEqual((await db('app_config').where({key:'llm_provider_health'}).first()).value,pause);
    assert.equal((await offline()).scored,0);
    assert.equal(calls.length,1);
    assert.equal((await db('llm_usage')).length,1);
    assert.equal((await run()).llmPaused,true);
    assert.equal(calls.length,1);
    await set({state:'ok'});
    assert.equal((await run()).scored,2);
    assert.equal(calls.length,2);
    await db('normal_behavior_templates').del();
    await reset();
  });

  await t.test('reserve room for open windows in the last hour without dropping the oldest tail',async()=>{
    await reset();
    await insert(['old-A','old-B','old-C','old-D'],'a','180 minutes');
    await insert(['needed-early'],'a','63 minutes');
    await insert(['needed'],'a','56 minutes');
    await insert(Array.from({length:12},(_,i)=>'live-'+i),'a','4 minutes');
    for(const [age,end] of [[185,180],[65,55],[5,1]]){
      await db.raw("WITH w AS (INSERT INTO windows(id,from_ts) VALUES(gen_random_uuid(),now()-?::interval) RETURNING id) INSERT INTO analysis_jobs(system_id,window_id,held,historical,to_ts) SELECT md5('a')::uuid,id,false,false,now()-?::interval FROM w",[age+' minutes',end+' minutes']);
    }
    await run(8);
    const chosen=await db('events').whereNotNull('scored_at').pluck('message');
    for(const key of ['old-A','old-B','needed-early','needed'])assert.ok(chosen.includes(key),key);
    assert.ok(chosen.some((k:string)=>k.startsWith('live-')));
    await reset();
  });
  await t.test('restart evidence survives an all-zero cache and leaves context and operator exclusions intact', async () => {
    await reset();
    const raw=JSON.stringify(restartNotice('Order indexer','index'));
    await insert([raw,raw]);
    assert.equal((await run()).scored,2);
    assert.deepEqual(sizes(),[1]);
    const scores=async()=>db('event_scores').where({score_type:'event',criterion_id:6}).select('score');
    assert.deepEqual((await scores()).map(r=>Number(r.score).toFixed(1)),['0.3','0.3']);
    const template=await db('message_templates').first('cached_scores');
    assert.ok(template.cached_scores._context);
    await db('message_templates').update({cached_scores:{...template.cached_scores,it_security:0,operational_risk:0}});
    await insert([raw]);
    assert.equal((await run()).scored,1);
    assert.deepEqual(sizes(),[1]);
    assert.equal((await scores()).length,3);
    assert.equal((await db('event_scores').where({score_type:'event',criterion_id:1})).length,2);
    await reset();
    await db('app_config').insert({key:'criterion_guide_operational_risk',value:JSON.stringify('custom')});
    await insert([raw]);
    assert.equal((await run()).scored,1);
    assert.equal((await scores()).length,0);
    await reset();
    const opt=await db('app_config').where({key:'token_optimization'}).first('value');
    try {
      await db('app_config').where({key:'token_optimization'}).update({value:JSON.stringify({
        ...opt.value,severity_filter_enabled:true,severity_skip_levels:['warning'],severity_default_score:0,
      })});
      resetConfigs();
      await insert([raw]);
      await db('events').update({severity:'warning'});
      assert.equal((await run()).scored,1);
      assert.equal((await scores()).length,0);
      assert.deepEqual(sizes(),[]);
    } finally {
      await db('app_config').where({key:'token_optimization'}).update({value:JSON.stringify(opt.value)});
      await reset();
    }
  });
  await t.test('verified omfwd scores precede older cache entries without rewriting templates or billing', async tc => {
    const old = process.env.LOGPULSE_SCORE_MODE;
    tc.after(() => {
      if (old === undefined) delete process.env.LOGPULSE_SCORE_MODE;
      else process.env.LOGPULSE_SCORE_MODE = old;
    });
    const stem = "action 'action-4-builtin:omfwd' ";
    const pause = stem + "suspended (module 'builtin:omfwd'), retry 0. There should be messages before this one " +
      'giving the reason for suspension. [v8.2312.0 try https://www.rsyslog.com/e/2007 ]';
    const resume = stem + "resumed (module 'builtin:omfwd') [v8.2312.0 try https://www.rsyslog.com/e/2359 ]";
    const add = async (messages:string[], program='rsyslogd') => {
      await insert(messages);
      await db('events').whereNull('scored_at').update({program,severity:'warning'});
      await db('events').where({message:resume}).update({severity:'info'});
    };
    for (const key of ['scoring_system_prompt','meta_system_prompt','rag_system_prompt','criterion_guide_compliance_audit']) {
      process.env.LOGPULSE_SCORE_MODE = 'guarded';
      await reset();
      await db('app_config').insert({key,value:JSON.stringify('custom')});
      await add([pause]);
      assert.equal((await run()).scored,1);
      assert.deepEqual(sizes(),[1],key);
    }
    await reset();
    await add([pause],'audit');
    await run();
    assert.deepEqual(sizes(),[1]);
    await reset();
    const settings = await db('app_config').where({key:'token_optimization'}).first('value');
    try {
      await db('app_config').where({key:'token_optimization'}).update({value:JSON.stringify({
        ...settings.value,severity_filter_enabled:true,severity_skip_levels:['warning'],severity_default_score:0,
      })});
      await add([pause]);
      assert.equal((await run()).scored,1);
      assert.deepEqual(sizes(),[]);
      assert.deepEqual(await db('event_scores').select('*'),[]);
    } finally {
      await db('app_config').where({key:'token_optimization'}).update({value:JSON.stringify(settings.value)});
    }
    await reset();
    process.env.LOGPULSE_SCORE_MODE = 'blend';
    await add([pause,resume]);
    assert.equal((await run()).scored,2);
    assert.deepEqual(sizes(),[2]);
    const oldCache = await db('message_templates').orderBy('id').select('id','cached_scores','last_scored_at');
    assert.equal(oldCache.length,2);
    assert.ok(oldCache.every(r=>r.last_scored_at && r.cached_scores));
    const previous = await db('events').pluck('id');
    process.env.LOGPULSE_SCORE_MODE = 'guarded';
    await add([pause,pause,resume]);
    assert.equal((await run()).scored,3);
    assert.deepEqual(sizes(),[2]);
    assert.deepEqual(await db('llm_usage').pluck('request_count'),[1]);
    assert.deepEqual(await db('message_templates').orderBy('id').select('id','cached_scores','last_scored_at'),oldCache);
    const saved = await db('events').whereNotIn('id',previous);
    assert.equal(saved.length,3);
    assert.ok(saved.every(r=>r.scored_at && r.template_id));
    const scores = await db('event_scores').whereNotIn('event_id',previous);
    assert.deepEqual(scores.map(s=>s.event_id).sort(),saved.filter(r=>r.message===pause).map(r=>r.id).sort());
    assert.ok(scores.every(s=>s.criterion_id===6 && Math.abs(s.score-0.2)<1e-6));
  });
  await t.test('unchanged prompt inputs survive housekeeping changes, filters and TTL still invalidate',async () => {
    await reset();
    const message = 'access from 192.0.2.8';
    await insert([message]);
    assert.equal((await run()).scored,1);
    await pg.exec(`INSERT INTO app_config VALUES('privacy_config',
      '{"rag_history_retention_days":17,"log_llm_requests":false}')`);
    resetConfigs();
    await insert([message]);
    assert.equal((await run()).scored,1);
    assert.deepEqual(sizes(),[1]);
    await pg.exec(`UPDATE app_config SET value=value || '{"llm_filter_enabled":true}' WHERE key='privacy_config'`);
    resetConfigs();
    await insert([message]);
    assert.equal((await run()).scored,1);
    assert.equal(calls[1].messages[0],'access from <IPv4>');
    await pg.exec(`UPDATE message_templates SET last_scored_at=now()-interval '7 hours'`);
    await insert([message]);
    assert.equal((await run()).scored,1);
    assert.deepEqual(sizes(),[1,1,1]);
  });
  await t.test('identical trace templates retain the original representative and distinct outcomes',async () => {
    await reset();
    await insert([trace('a'),trace('b'),trace('c',500)]);
    assert.equal((await run()).scored,3);
    await insert([trace('d'),trace('e',500)]);
    assert.equal((await run()).scored,2);
    assert.deepEqual(sizes(),[2]);
    assert.ok(calls[0].messages.includes(trace('a')));
    const rows = await db('event_scores').orderBy('score').pluck('score');
    assert.deepEqual(rows.map(x=>Number(x.toFixed(1))),[0.1,0.1,0.1,0.9,0.9]);
  });
  await t.test('local GET keeps exact scores and evidence through TTL, ACK and policy changes',async t => {
    const prior = process.env.LOGPULSE_SCORE_MODE;
    process.env.LOGPULSE_SCORE_MODE = 'guarded';
    const configure = async (value:object) => {
      await db('app_config').where({key:'token_optimization'}).update({value:{scoring_batch_size:4,...value}});
      resetConfigs();
    };
    t.after(async () => {
      if (prior == null) delete process.env.LOGPULSE_SCORE_MODE;
      else process.env.LOGPULSE_SCORE_MODE = prior;
      await configure({});
    });
    const start = Math.floor(Date.now()/3600000)*3600000-3600000;
    const stamp = (n:number) => new Date(start+n*1000).toISOString();
    const hit = async (n:number,lag=3) => {
      await db.raw(`INSERT INTO events(id,system_id,"timestamp",received_at,message,severity,
        host,program,source_ip,log_source_id,facility)
        SELECT gen_random_uuid(),md5('a')::uuid,?::timestamptz,?::timestamptz,
        '127.0.0.1 - - ['||to_char(?::timestamptz AT TIME ZONE 'UTC','DD/Mon/YYYY:HH24:MI:SS')||
        ' +0000] "GET / HTTP/1.1" 200 45 "-" "Wget"','info','web','nginx','192.0.2.1',md5('src')::uuid,'daemon'`,
        [stamp(n),stamp(n+lag),stamp(n)]);
    };
    await reset();
    await hit(1); await hit(2,14);
    assert.equal((await run()).scored,2);
    await hit(3); await run();
    assert.deepEqual(sizes(),[1]);
    await pg.exec("UPDATE message_templates SET last_scored_at=now()-interval '8 hours'");
    await hit(4); await run();
    assert.deepEqual(sizes(),[1,1]);
    assert.equal((await db('event_scores').select('score')).filter(e=>Number(e.score.toFixed(1))===0.1).length,4);
    assert.equal(new Set(await db('events').pluck('message')).size,4);
    const source = new PgEventSource(db);
    const evidence = () => source.getWindowEvidence('0cc175b9-c0f1-b6a8-31c3-99e269772661',stamp(0),stamp(100),
      {limit:20,filterNormal:false,excludeAcknowledged:false});
    const full = await evidence();
    assert.deepEqual(full.examples.map(e=>[e.count,e.lastTimestamp]),[[4,stamp(4)]]);
    await db('events').where({timestamp:stamp(4)}).update({acknowledged_at:stamp(5)});
    const split = await evidence();
    assert.equal(split.active,3);
    assert.deepEqual(split.examples.map(e=>[e.count,e.lastTimestamp]),[[3,stamp(3)],[1,stamp(4)]]);
    for (const key of ['scoring_system_prompt','meta_system_prompt','criterion_guide_it_security']) {
      await reset();
      await db('app_config').insert({key,value:JSON.stringify('custom')});
      await hit(1); await hit(2); await run();
      assert.deepEqual(sizes(),[2],key);
    }
    for (const opt of [{score_cache_enabled:false},{score_cache_ttl_minutes:0},{message_max_length:100}]) {
      await reset(); await configure(opt); await hit(1); await hit(2); await run();
      assert.deepEqual(sizes(),[2],JSON.stringify(opt));
    }
    await reset(); await configure({}); await hit(1,15); await hit(2,-1); await run();
    assert.deepEqual(sizes(),[2]);
    process.env.LOGPULSE_SCORE_MODE = 'blend';
    await reset(); await hit(1); await hit(2); await run();
    assert.deepEqual(sizes(),[2]);
  });
  await t.test('Smallstep health reuses a real model score only for timely guarded probes with standard prompts',async t=>{
    const prior=process.env.LOGPULSE_SCORE_MODE;
    const {rows:[{system_id,log_source_id}]}=await db.raw(
      "SELECT md5('a')::uuid AS system_id, md5('smallstep')::uuid AS log_source_id"
    );
    const configure=async (message_max_length=512)=>{
      await db('app_config').where({key:'token_optimization'}).update({value:{scoring_batch_size:4,message_max_length}});
      resetConfigs();
    };
    t.after(async()=>{
      if (prior==null) delete process.env.LOGPULSE_SCORE_MODE;
      else process.env.LOGPULSE_SCORE_MODE=prior;
      await db('log_sources').where({id:log_source_id}).delete();
      await reset();
      await db('app_config').where({key:'token_optimization'}).update({value:{scoring_batch_size:4}});
    });
    await db('log_sources').insert({id:log_source_id,system_id,label:'Smallstep CA'});
    const start=Math.floor(Date.now()/3600000)*3600000-3600000+115000;
    const hit=async (n:number,lag=3)=>{
      const instant=start+n*1000;
      const timestamp=new Date(instant).toISOString().replace('.000Z','Z');
      const ns=n===0?18456:19123;
      const message=`time="${timestamp}" level=info duration="${ns/1000}µs" duration-ns=${ns} `+
        `fields.time="${timestamp}" method=GET name=ca path=/health protocol=HTTP/2.0 referer= `+
        `remote-address=127.0.0.1 request-id=12345678-1234-4234-8234-1234567890${n===0?'aa':'bb'} `+
        'size=16 status=200 user-agent="Smallstep CLI/0.28.1 (linux/amd64)" user-id=';
      await db('events').insert({id:db.raw('gen_random_uuid()'),system_id,log_source_id,connector_id:null,
        timestamp,received_at:new Date(instant+lag*1000),message,host:'docker-host',source_ip:'127.0.0.1',
        program:'step-ca',severity:'info',facility:'daemon'});
      return message;
    };
    for (const mode of ['short','blend','scoring_system_prompt','meta_system_prompt','criterion_guide_it_security','late']) {
      process.env.LOGPULSE_SCORE_MODE=mode==='blend'?'blend':'guarded';
      await reset();
      if (mode.includes('_')) await db('app_config').insert({key:mode,value:JSON.stringify('custom')});
      await configure(mode==='short'?511:512);
      await hit(0);
      assert.equal((await run()).scored,1,mode);
      await hit(1,mode==='late'?15:3);
      assert.equal((await run()).scored,1,mode);
      assert.deepEqual(sizes(),[1,1],mode);
      assert.equal(new Set(await db('events').pluck('template_id')).size,2,mode);
    }
    process.env.LOGPULSE_SCORE_MODE='guarded';
    await reset(); await configure();
    const first=await hit(0);
    assert.equal((await run()).scored,1);
    const second=await hit(1);
    assert.equal((await run()).scored,1);
    assert.deepEqual(sizes(),[1]);
    assert.ok(calls[0].messages[0].endsWith(first));
    assert.deepEqual(await db('llm_usage').pluck('request_count'),[1]);
    const saved=await db('events').orderBy('timestamp');
    assert.deepEqual(saved.map(e=>e.message),[first,second]);
    assert.ok(saved.every(e=>e.scored_at && e.template_id===saved[0].template_id));
    assert.deepEqual(await db('message_templates').pluck('occurrence_count'),[2]);
    const scores=await db('event_scores').where({score_type:'event'});
    assert.deepEqual(scores.map(s=>s.event_id).sort(),saved.map(e=>e.id).sort());
    assert.ok(scores.every(s=>s.criterion_id===1 && Math.abs(s.score-0.1)<1e-6));
  });
  await t.test('measured CPU and memory peaks reduce template cost while honoring changes, context and exclusions',async tc=>{
    const previous=process.env.LOGPULSE_SCORE_MODE;
    const {rows:[{system_id,log_source_id}]}=await db.raw(
      "SELECT md5('a')::uuid AS system_id,md5('accounting')::uuid AS log_source_id"
    );
    await db('log_sources').insert({id:log_source_id,system_id,label:'Server'});
    // The broker case later in this fixture adds the description column.
    const options=async (opt={})=>{
      await db('app_config').where({key:'token_optimization'}).update({value:JSON.stringify({scoring_batch_size:4,...opt})});
      resetConfigs();
    };
    tc.after(async()=>{
      if(previous===undefined)delete process.env.LOGPULSE_SCORE_MODE;
      else process.env.LOGPULSE_SCORE_MODE=previous;
      await db('monitored_systems').where({id:system_id}).update({description:'A'});
      await db('log_sources').where({id:log_source_id}).del();
      await db('normal_behavior_templates').del();
      await reset();
      await options();
    });
    const anchor=Math.floor(Date.now()/3600000)*3600000-3600000+115000;
    let i=0;
    const add=async (cpu:string,mem:string)=>{
      const message='user-137.slice: Consumed '+cpu+'s CPU time, '+mem+'M memory peak.';
      const timestamp=anchor+(++i)*1000;
      await db('events').insert({id:db.raw('gen_random_uuid()'),system_id,log_source_id,connector_id:null,
        timestamp:new Date(timestamp),received_at:new Date(timestamp+2000),message,host:'server-x',source_ip:'192.0.2.1',
        program:'systemd',severity:'info',facility:'daemon'});
      return message;
    };
    process.env.LOGPULSE_SCORE_MODE='guarded';
    await reset();await options();
    const first=await add('1.431','17.2');
    const second=await add('1.333','18.8');
    assert.equal((await run()).scored,2);
    assert.deepEqual(sizes(),[1]);
    assert.ok(calls[0].messages[0].includes(first));
    assert.ok(calls[0].messages[0].includes(second));
    const third=await add('1.300','18.5');
    assert.equal((await run()).scored,1);
    assert.deepEqual(sizes(),[1]);
    const saved=await db('events').orderBy('timestamp');
    assert.deepEqual(saved.map(row=>row.message),[first,second,third]);
    assert.equal(new Set(saved.map(row=>row.template_id)).size,1);
    assert.deepEqual(await db('message_templates').pluck('occurrence_count'),[3]);
    assert.equal((await db('event_scores').where({criterion_id:1})).length,3);
    await add('1.432','18.3');
    await run();
    await add('1.311','19.1');
    await run();
    assert.deepEqual(sizes(),[1,1,1]); // even a 1ms increase needed a new score
    await db('message_templates').update({cached_scores:db.raw("cached_scores || '{\"it_security\":0.9}'::jsonb")});
    await add('1.303','19.0');
    await run();
    assert.deepEqual(sizes(),[1,1,1,1]);
    await db('message_templates').update({cached_scores:db.raw("cached_scores || '{\"it_security\":0}'::jsonb")});
    await add('1.301','18.9');
    await run();
    assert.equal(calls.length,4);
    await add('1.450','19.5');
    await run();
    assert.equal(calls.length,5);
    await db('log_sources').where({id:log_source_id}).update({label:'Shared system'});
    await add('1.300','18.9');await run();
    assert.equal(calls.length,6);
    await db('monitored_systems').where({id:system_id}).update({description:'critical if over 18.3MiB'});
    await add('1.281','18.2');
    await add('1.282','18.4');
    await run();
    assert.equal(calls.at(-1)?.messages.length,2);
    await db('monitored_systems').where({id:system_id}).update({description:'A'});
    for(const mode of ['blend','criterion_guide_operational_risk','scoring_system_prompt','meta_system_prompt',
      'rag_system_prompt','no-cache','short','expired']){
      process.env.LOGPULSE_SCORE_MODE=mode==='blend'?'blend':'guarded';
      await reset();
      await options(mode==='short'?{message_max_length:511}:mode==='no-cache'?{score_cache_enabled:false}:
        mode==='expired'?{score_cache_ttl_minutes:0}:{});
      if(mode.includes('_'))await db('app_config').insert({key:mode,value:JSON.stringify('custom')});
      await add('1.333','17.2');await add('1.300','17.0');await run();
      assert.deepEqual(sizes(),[2],mode);
    }
    await reset();await options();
    await add('1.400','19.9');await add('1.300','18.9');
    await db('events').where('message','like','%19.9M%').update({acknowledged_at:new Date()});
    assert.equal((await run()).scored,1);
    assert.ok(!calls[0].messages[0].includes('19.9M'));
    await add('1.350','19.0');
    await run();
    assert.equal(calls.length,2);
    await db('normal_behavior_templates').insert({system_id,enabled:true,pattern_regex:'19[.]1M memory peak'});
    await add('1.360','19.1');
    await run();
    assert.equal(calls.length,2);
    await db('normal_behavior_templates').del();
    await add('1.360','19.1');
    await run();
    assert.equal(calls.length,3);

    // Reuse across alternating peaks is allowed only with six zero scores.
    // A combination that neither assessment covered must go back to the model.
    process.env.LOGPULSE_SCORE_MODE='guarded';
    await reset();await options();
    const neutral=async()=>{
      await db('message_templates').update({cached_scores:db.raw("cached_scores || '{\"it_security\":0}'::jsonb")});
    };
    const scoreZero={...llm,scoreEvents:async (...args:Parameters<LlmAdapter['scoreEvents']>)=>{
      const r=await llm.scoreEvents(...args);
      return {...r,scores:r.scores.map(s=>({...s,it_security:0}))};
    }};
    for(const [cpu,mem,n] of [['1.430','18.0',1],['1.200','19.0',2],['1.420','18.0',2],['1.410','18.9',3]] as const) {
      await add(cpu,mem);
      await runPerEventScoringJob(db,scoreZero,{chunkSize:5,maxChunks:1,passMs:90_000,prioritizeLive:true});
      assert.equal(calls.length,n);
    }
    await db('message_templates').update({cached_scores:db.raw("cached_scores || '{\"it_security\":0.1}'::jsonb")});
    await add('1.430','18.0');await run();
    assert.equal(calls.length,4);
    await neutral();
    await add('1.200','19.0');await run();
    assert.equal(calls.length,5); // Non-zero assessment cleared the older evidence.

    await reset();await options();
    const sort=async(ms:number)=>{
      const at=anchor+(++i)*1000;
      await db('events').insert({id:db.raw('gen_random_uuid()'),system_id,log_source_id,connector_id:null,
        timestamp:new Date(at),received_at:new Date(at+1000),message:'['+(700+i)+']: Sort took '+ms+' milliseconds',
        host:'node',source_ip:'192.0.2.1',program:'Router',severity:'info',facility:'user'});
    };
    const page=()=>runPerEventScoringJob(db,scoreZero,{chunkSize:5,maxChunks:1,passMs:90_000,prioritizeLive:true});
    await sort(0);await sort(1);await sort(0);await page();
    assert.deepEqual(sizes(),[2]);
    await sort(0);await sort(1);await page();
    assert.deepEqual(sizes(),[2]);
    await db('message_templates').update({cached_scores:db.raw("cached_scores || '{\"anomaly\":0.01}'::jsonb")});
    await sort(0);await page();
    assert.deepEqual(sizes(),[2,1]);
    await sort(2);await sort(2);await page();
    assert.deepEqual(sizes(),[2,1,2]);
    assert.equal((await db('events').whereNotNull('scored_at')).length,8);

    // Distinct templates. Reuse only after six original, fully observed decisions.
    await reset();await options();
    const measured=async(ms:number)=>{
      const at=anchor+(++i)*30_000;
      await db('events').insert({id:db.raw('gen_random_uuid()'),system_id,log_source_id,connector_id:null,
        timestamp:new Date(at),received_at:new Date(at+1000),message:'Startup finished in '+ms+'ms.',
        host:'node',source_ip:'192.0.2.1',program:'systemd',severity:'info',facility:'daemon'});
    };
    for(const ms of [91,93,95,97,99,101,96]) {
      await measured(ms);
      assert.equal((await page()).scored,1);
    }
    assert.equal(calls.length,6);
    assert.equal((await db('events').whereNotNull('scored_at')).length,7);
    await measured(102);await page();
    assert.equal(calls.length,7);
    await db('monitored_systems').where({id:system_id}).update({description:'threshold 80ms'});
    await measured(94);await page();
    assert.equal(calls.length,8);
    await db('monitored_systems').where({id:system_id}).update({description:'A'});
    await measured(98);
    await db('events').where('message','Startup finished in 98ms.').update({acknowledged_at:new Date()});
    assert.equal((await page()).scored,0);
    assert.equal(calls.length,8);

    // Same 24 rows and batch size. One higher reading on page four must
    // force re-evaluation despite falling in the first peak's CPU band.
    for (const mode of ['blend', 'guarded']) {
      process.env.LOGPULSE_SCORE_MODE = mode;
      await reset();
      i = 0;
      for (let page = 0; page < 6; page++) {
        for (let j = 0; j < 4; j++) {
          const cpuMs = page === 3 && j === 0 ? 1401 : 1400 - page * 4 - j;
          await add((cpuMs / 1000).toFixed(3), '19.1');
        }
        assert.equal((await run(4)).scored, 4);
      }
      assert.deepEqual(sizes(), mode === 'guarded' ? [1, 1] : [4, 4, 4, 4, 4, 4]);
      assert.equal((await db('message_templates')).length, mode === 'guarded' ? 1 : 24);
      assert.equal((await db('llm_usage')).length, calls.length);
      assert.equal((await db('events').whereNotNull('scored_at')).length, 24);
      assert.equal((await db('event_scores').where({criterion_id: 1})).length, 24);
    }
  });
  const eight = Array.from({length:8},(_,n)=>'task '+n+' stopped');
  await t.test('fills a one-item historical tail next turn without crossing systems or page budgets',async () => {
    await reset();
    await insert(eight);
    await insert(['task 0 stopped'],'b');
    const first = await run();
    assert.equal(first.scored,5);
    assert.equal(first.morePending,true);
    assert.deepEqual(calls.filter(c=>c.system==='A').map(c=>c.messages.length),[4]);
    assert.equal((await run()).scored,4);
    const seen = calls.filter(c=>c.system==='A').flatMap(c=>c.messages);
    assert.deepEqual(seen.sort(),[...eight].sort());
    assert.deepEqual(sizes().sort(),[1,4,4]);
    assert.equal((await db('llm_usage')).length,3);
    assert.equal((await db('event_scores')).length,9);
    assert.ok((await db('message_templates')).every(r=>r.occurrence_count===1));
  });
  await t.test('cache-heavy pages release the tail on the next turn even if still incomplete',async () => {
    await reset();
    await insert(['same']);
    await run();
    await insert(['new','same','same','same','same']);
    assert.equal((await run()).scored,4);
    assert.deepEqual(sizes(),[1]);
    await insert(['same','same','same','same']);
    assert.equal((await run()).scored,5);
    assert.deepEqual(sizes(),[1,1]);
    assert.equal((await db('events').whereNull('scored_at')).length,0);
  });
  await t.test('live, expiring and explicitly limited manual pages never wait',async () => {
    for (const age of ['2 minutes','6 days 21 hours','2 hours']) {
      await reset();
      await insert(eight.slice(0,5),'a',age);
      const result = age==='2 hours'
        ? await runPerEventScoringJob(db,llm,{chunkSize:5,maxChunks:1}) : await run();
      assert.equal(result.scored,5);
      assert.deepEqual(sizes(),[4,1]);
    }
  });
  await t.test('an older unfinished live window overrides the age cutoff',async () => {
    await reset();
    await insert(eight.slice(0,5));
    await pg.exec("INSERT INTO windows VALUES(gen_random_uuid(),now()-interval '3 hours'); " +
      "INSERT INTO analysis_jobs SELECT md5('a')::uuid,id,false,false,now() FROM windows");
    assert.equal((await run()).scored,5);
    assert.deepEqual(sizes(),[4,1]);
  });
  await t.test('manual re-evaluation combines historical tails within its page budget',async () => {
    await reset();
    await insert(eight);
    const { id } = await db('monitored_systems').where({description:'A'}).first();
    const result = await runPerEventScoringJob(db,llm,{systemId:id,chunkSize:5,maxChunks:2});
    assert.equal(result.scored,8);
    assert.equal(result.errors,0);
    assert.deepEqual(sizes(),[4,4]);
    assert.equal((await db('events').whereNull('scored_at')).length,0);
  });
  await t.test('broker logins refresh only affected cached scores, keeping distinct clients and raw identity', async () => {
    await reset();
    await pg.exec(`
      INSERT INTO app_config VALUES('privacy_config','{"llm_filter_enabled":true}');
      UPDATE monitored_systems SET description='account=exampleAdmin' WHERE id=md5('a')::uuid;
      ALTER TABLE log_sources ADD COLUMN description text;
      INSERT INTO log_sources VALUES(md5('broker')::uuid,md5('a')::uuid,'login=exampleSource','user=exampleNote');
    `);
    const batch = ['notice control',
      "New client connected from 192.0.2.1:36000 as alpha (p4, c1, k60, u'exampleFirst').",
      "New client connected from 192.0.2.1:36000 as beta (p4, c1, k60, u'exampleSecond')."];
    const again = async () => {
      await insert(batch);
      await pg.exec("UPDATE events SET log_source_id=md5('broker')::uuid WHERE scored_at IS NULL");
      assert.equal((await run()).scored,3);
    };
    await again();
    assert.deepEqual(sizes(),[3]);
    assert.equal(calls[0].system,'account=<USERNAME>');
    assert.deepEqual(calls[0].labels,['login=<USERNAME>']);
    assert.deepEqual(calls[0].scope, {refs:['S1','S1','S1'],
      entries:[{ref:'S1',label:'login=<USERNAME>',description:'user=<USERNAME>'}]});
    assert.equal(calls[0].messages.filter(v=>v.includes("u'<USERNAME>'")).length,2);
    assert.ok(!JSON.stringify(calls).includes('example'));
    const keys = await db('events as e').join('message_templates as m','e.template_id','m.id')
      .select('e.message','m.id','m.cached_scores').orderBy('e.message');
    const control = keys.find(x=>x.message===batch[0])!;
    const broker = keys.filter(x=>x.message!==batch[0]);
    assert.deepEqual(keys.map(x=>x.message).sort(),[...batch].sort());
    assert.equal(new Set(keys.map(x=>x.id)).size,3);
    assert.ok(broker.every(x=>x.cached_scores._context !== control.cached_scores._context));
    // Simulate the pre-fix context on just one broker row.
    await db('message_templates').where({id:broker[0].id}).update({cached_scores:control.cached_scores});
    await again();
    assert.deepEqual(sizes(),[3,1]);
    assert.ok(calls[1].messages[0].includes("u'<USERNAME>'"));
    await again();
    assert.deepEqual(sizes(),[3,1]);
    assert.deepEqual((await db('message_templates').pluck('id')).sort(),keys.map(x=>x.id).sort());
    await pg.exec("INSERT INTO log_sources VALUES(md5('sibling')::uuid,md5('a')::uuid,'login=exampleSource','other service')");
    await again();
    assert.deepEqual(sizes(),[3,1]);
    await db('log_sources').where({description:'user=exampleNote'}).update({description:'shared database'});
    await again();
    assert.deepEqual(sizes(),[3,1,3]);
    assert.match(JSON.stringify(calls[2].scope),/shared database/);
    await again();
    assert.deepEqual(sizes(),[3,1,3]);
  });
});
