// Run from backend with node bench/telegram.mjs after the backend build.
// Uses a disposable local PostgreSQL 16, fake sender and no service credentials.
// --pglite runs the same delivery scenarios in memory, without Docker.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryDatabase} from './pg16.mjs';

process.env.DOTENV_CONFIG_PATH='telegram19-no-env';
process.env.LOGPULSE_SCORE_MODE='guarded';
process.env.DASHBOARD_URL='';
const calls=[], received=[], diagnostics=[];
let nextResponses=[];
globalThis.fetch=async(url,opts)=>{
  assert.equal(url,'https://api.telegram.org/bot1:mock/sendMessage');
  const {chat_id,text}=JSON.parse(opts.body);
  const status=nextResponses.shift()??200;
  const call={chat_id,text,status,time:Date.now()};
  calls.push(call);
  if(status==='timeout')throw new DOMException('offline timeout','TimeoutError');
  if(status===429)return Response.json({ok:false,parameters:{retry_after:138}},{status});
  if(status!==200)return Response.json({ok:false},{status});
  received.push(call);
  return Response.json({ok:true,result:{message_id:received.length}});
};
const src='../dist/';
const {evaluateAlerts,drainAlertOutbox}=await import(src+'modules/alerting/evaluator.js');
const {formatTelegramMessage}=await import(src+'modules/alerting/channels.js');
const {normalizeEntry}=await import(src+'modules/ingest/normalize.js');
const {observedOutcome}=await import(src+'modules/pipeline/outcomePolicy.js');
const {recalcEffectiveScores}=await import(src+'modules/events/recalcScores.js');
const {runScheduledReportNow}=await import(src+'modules/alerting/scheduledReports.js');
const {generateComplianceExport}=await import(src+'modules/features/exportCompliance.js');
const {logger}=await import(src+'config/logger.js');
logger.error=logger.warn=(...args)=>diagnostics.push(args.map(String).join(' '));
async function inMemoryDatabase() {
  const { PGlite } = await import('@electric-sql/pglite');
  const { default: knex } = await import('knex');
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  db.client.acquireRawConnection = async () => ({
    query({text, values}, cb) {
      const command = text.trim().split(/[\s;]/)[0].toUpperCase();
      pg.query(text, values).then(result =>
        cb(null, {...result, command, rowCount: result.affectedRows}), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  return {db,version:'PGlite',setup:sql=>pg.exec(sql),close:async()=>{
    try { await db.destroy(); } finally { await pg.close(); }
  }};
}
const lab=await (process.argv.includes('--pglite') ? inMemoryDatabase() : temporaryDatabase());
const {db,version,close}=lab;
const setup=lab.setup ?? (sql=>db.raw(sql));
const system=randomUUID(), other=randomUUID(), channel=randomUUID(),rule=randomUUID();
const config={token_ref:'1:mock',chat_id:'-11'};
const options={enabled:true,trigger_config:{min_score:0.8},filters:null,
  notify_only_on_state_change:true,send_recovery:true,throttle_interval_seconds:1800};
const results=[];
const texts=()=>received.map(r=>r.text);
const states=()=>received.map(r=>r.text.split(' · ')[0]);
const count=async(table='alert_outbox')=>Number((await db(table).count('* as n').first()).n);
const updateRule=payload=>db('notification_rules').where({id:rule}).update(payload);
const updateChannel=payload=>db('notification_channels').where({id:channel}).update(payload);
const mute=()=>db('silences').insert({id:randomUUID(),scope:{global:true},
  starts_at:new Date(0),ends_at:new Date(Date.now()+60_000)});
const unmute=()=>db('silences').delete();
const due=()=>db('alert_outbox').update({due_at:new Date(0)});
const drain=()=>drainAlertOutbox(db);
const reset=async()=>{
  await db.raw('TRUNCATE alert_history,alert_outbox,alert_state,silences,events,normal_behavior_templates');
  await db('app_config').whereIn('key',['alert_retry:'+channel,'alert_recipient:'+channel]).del();
  await updateRule(options);
  await updateChannel({enabled:true,config});
  calls.length=received.length=0;
  nextResponses=[];
};
const at=m=>new Date(Date.parse('2026-12-19T23:30:00Z')+60_000*m);
async function window(step,value,criterion=1,subscores={}){
  const id=randomUUID();
  await db('windows').insert({id,system_id:system,from_ts:at(step-5),to_ts:at(step)});
  if(value!==null)await db('effective_scores').insert({window_id:id,system_id:system,criterion_id:criterion,
    effective_value:value,max_event_score:value,meta_score:value,...subscores});
  return id;
}
const observe=async(...args)=>evaluateAlerts(db,await window(...args));
const probe=async(name,expected,run)=>{
  await reset();
  const actual=await run();
  assert.equal(await count('alert_history'),received.length,name+' history');
  results.push({name,expected,actual,ok:JSON.stringify(actual)===JSON.stringify(expected),
    requests:calls.map(c=>[c.chat_id,c.status]),outbox:await count(),texts:texts()});
};
try{
  await setup(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text NOT NULL,event_source text DEFAULT 'postgres');
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE criteria(id int PRIMARY KEY);
    INSERT INTO criteria SELECT generate_series(1,6);
    CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid REFERENCES monitored_systems,from_ts timestamptz,to_ts timestamptz,
      trigger text DEFAULT 'time');
    CREATE TABLE events(id serial,connector_id uuid,log_source_id text,host text,source_ip text,system_id uuid,timestamp timestamptz,
      scored_at timestamptz,acknowledged_at timestamptz,message text,program text);
    CREATE TABLE normal_behavior_templates(enabled boolean,system_id uuid,pattern_regex text,program_pattern text,host_pattern text);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE es_event_metadata(es_event_id text,system_id uuid,event_timestamp timestamptz,scored_at timestamptz,acknowledged_at timestamptz);
    CREATE TABLE scheduled_reports(id uuid PRIMARY KEY,channel_id uuid,name text,report_type text,filters jsonb,
      schedule text,enabled boolean DEFAULT true,last_run_at timestamptz,next_run_at timestamptz);
    CREATE TABLE meta_results(id serial PRIMARY KEY,window_id uuid,created_at timestamptz default now(),
      analysis_confidence float,summary text,findings jsonb,recommended_action text);
    CREATE TABLE export_jobs(id uuid PRIMARY KEY,type text,params jsonb,status text,file_path text,error_message text,
      created_at timestamptz,completed_at timestamptz);
  `);
  for(const migration of ['003_phase3_effective_scores','004_phase5_alerting','035_alert_state']){
    const {up}=await import(src+'db/migrations/'+migration+'.js');
    await up(db);
  }
  await db('monitored_systems').insert([{id:system,name:'A'},{id:other,name:'B'}]);
  await db('notification_channels').insert({id:channel,type:'telegram',name:'isolated',config});
  await db('notification_rules').insert({id:rule,channel_id:channel,trigger_type:'threshold',...options});

  await probe('control: gap, duplicate, no evidence, late low, measured low',['CRITICAL','BELOW THRESHOLD'],async()=>{
    const id=await window(5,0.8);
    await evaluateAlerts(db,id);
    await evaluateAlerts(db,id);
    await observe(10,null);
    await observe(15,.55,1,{max_event_score:.9,meta_score:.4});
    await observe(10,.01);
    assert.deepEqual(states(),['CRITICAL']);
    await observe(65,.2);
    assert.ok(texts().every(s=>!/recovered|resolved|healthy/i.test(s)));
    return states();
  });
  await probe('control: timeout then low, neither replay nor orphan',[],async()=>{
    nextResponses=['timeout'];
    await observe(5,.9);
    await observe(10,.1);
    await due();
    await drain();
    assert.equal(calls.length,1);
    assert.equal(await count(),0);
    return states();
  });
  for(const timerFirst of [true,false])await probe('muted low/high, timer '+(timerFirst?'before':'after')+' next high',
    ['CRITICAL','BELOW THRESHOLD'],async()=>{
      await observe(5,.9);
      await mute();
      await observe(10,.1);
      await observe(15,.9);
      await unmute();
      if(timerFirst)await drain();
      await observe(20,.9);
      await drain();
      await observe(25,.1);
      return states();
    });
  await probe('provider 429: calls before retry_after to same chat',1,async()=>{
    const id=await window(5,.9);
    await db('effective_scores').insert([2,3,4,5,6].map(criterion_id=>({
      system_id:system,window_id:id,criterion_id,effective_value:.9,max_event_score:.9,meta_score:.9
    })));
    nextResponses=[429,429,429,429,429,429];
    await evaluateAlerts(db,id);
    const first=await db('alert_outbox').where({criterion_id:1}).first();
    assert.ok(new Date(first.due_at)-calls[0].time>130_000);
    return calls.filter(r=>r.time-calls[0].time<138_000).length;
  });
  await probe('provider 429: new observation for another criterion in same chat',1,async()=>{
    nextResponses=[429];
    await observe(5,.9);
    await observe(10,.9,2);
    return calls.filter(r=>r.time-calls[0].time<138_000).length;
  });
  await probe('late successful retry, 30 minute reminder cooldown',1,async()=>{
    await updateRule({notify_only_on_state_change:false});
    nextResponses=[503];
    await observe(5,.9);
    // Move only the original enqueue time into the past, without sleeping.
    await db('alert_state').update({last_firing_at:db.raw("now()-interval '35 minutes'")});
    await due();
    await drain();
    assert.equal(received.length,1);
    await observe(40,.9);
    return received.filter(r=>r.time-received[0].time<1_800_000).length;
  });
  await probe('guarded hysteresis: no confirmed opening, now 55%',[],async()=>{
    nextResponses=[503];
    await observe(5,.8,1,{max_event_score:.9,meta_score:.5});
    await observe(10,.55,1,{max_event_score:.9,meta_score:.4});
    await due();
    await drain();
    return states();
  });
  await probe('filter excludes original system before retry',[],async()=>{
    nextResponses=[503];
    await observe(5,.9);
    await updateRule({filters:{system_ids:[other]}});
    await due();
    await drain();
    return states();
  });
  await probe('disabled rule skipped measured low, replay on re-enable',[],async()=>{
    nextResponses=[503];
    await observe(5,.9);
    await updateRule({enabled:false});
    await observe(10,.1);
    await updateRule({enabled:true});
    await due();
    await drain();
    return states();
  });
  await probe('chat changed after opening: no orphan in new chat',['-11'],async()=>{
    await observe(5,.9);
    await updateChannel({config:{...config,chat_id:'-22'}});
    await observe(10,.1);
    return received.map(c=>c.chat_id);
  });
  await probe('chat changed before retry: no replay to a different recipient',[],async()=>{
    nextResponses=[503];
    await observe(5,.9);
    await updateChannel({config:{...config,chat_id:'-22'}});
    await due();
    await drain();
    return received.map(c=>c.chat_id);
  });
  await probe('retry after ACK and recalc of original window below threshold',[],async()=>{
    nextResponses=[503];
    const id=await window(5,.8,1,{max_event_score:.9,meta_score:.5});
    const stamp=Date.now()-10*60_000;
    const range={lo:new Date(stamp).toISOString(),hi:new Date(stamp+5*60_000).toISOString()};
    await db('windows').where({id}).update({from_ts:range.lo,to_ts:range.hi});
    const [event]=await db('events').insert({system_id:system,timestamp:new Date(stamp+1),scored_at:new Date(),
      message:'test event'}).returning('id');
    await db('event_scores').insert({event_id:String(event.id),criterion_id:1,score_type:'event',score:.9});
    await evaluateAlerts(db,id);
    await db('events').where({id:event.id}).update({acknowledged_at:new Date()});
    await recalcEffectiveScores(db,system,{range});
    const current=await db('effective_scores').where({window_id:id}).first();
    assert.equal(current.max_event_score,0);
    assert.ok(Math.abs(.35-current.effective_value)<.00001);
    await due();
    await drain();
    return states();
  });
  for(const [label,delta,expected] of [
    ['fault control',{},true],['recovery control',{resolved:true},false],
    ['negated flag',{summary:'Storage full: false'},false],
    ['conflicting state',{status:'ok',state:'normal'},false],
    ['conflicting message',{message:'Storage is not full. No storage full warnings.'},false],
    ['simulated',{simulated:'true'},false],
  ])await probe('storage: '+label,{explanation:expected,localScore:expected ? .8 : null},async()=>{
    const raw='- - '+JSON.stringify({event:'archive_fault',error_errno:28,summary:'Archive working storage is full.',...delta});
    const {message}=normalizeEntry({message:raw,host:'host'});
    const localScore=observedOutcome(message)?.operational_risk??null;
    await db('events').insert([1,2,3].map(m=>({log_source_id:'source',host:'host',source_ip:'192.0.2.1',
      system_id:system,timestamp:at(m),scored_at:new Date(),message})));
    await observe(5,.9,6);
    assert.equal(received.length,1);
    return {explanation:texts()[0].includes('errno 28'),localScore};
  });
  await probe('different UTC days, identical observation time: messages distinct',true,async()=>{
    const msg=m=>formatTelegramMessage({title:'',body:'',severity:'critical',variant:'firing',system_name:'A',
      criterion:'IT Security',observation:{score:.9,threshold:.8,windowEnd:at(m).toISOString(),storageFull:false}});
    return msg(5)!==msg(5+1440);
  });
  for(const report_type of ['json','csv','summary']){
    await reset();
    const id=randomUUID();
    const w=randomUUID();
    const from_ts=new Date(Date.now()-10*60_000),to_ts=new Date(Date.now()-5*60_000);
    await db('windows').insert({id:w,system_id:other,from_ts,to_ts});
    await db('monitored_systems').where({id:other}).update({name:'DB19'});
    await db('effective_scores').insert({window_id:w,system_id:other,criterion_id:1,effective_value:.9});
    await db('meta_results').insert({window_id:w,summary:'Backup failed 19'});
    const {data}=await generateComplianceExport(db,{type:report_type==='csv'?'csv':'json',
      system_ids:[other],from:from_ts.toISOString(),to:to_ts.toISOString()});
    assert.ok(data.includes('DB19')&&data.includes('Backup failed 19'));
    await db('scheduled_reports').insert({id,name:'Report',report_type,filters:{system_ids:[other],lookback_hours:1},
      channel_id:channel,schedule:'0 * * * *'});
    await runScheduledReportNow(db,id);
    assert.equal(received.length,1);
    assert.equal((await db('export_jobs').orderBy('created_at','desc').first()).status,'done');
    const [text]=texts();
    results.push({name:'report '+report_type,expected:'at least one result',actual:text,ok:/DB19|Backup failed 19|90%/.test(text)});
  }
  assert.ok(diagnostics.every(s=>!s.includes('1:mock')));
  if(results.some(r=>!r.ok)) console.log(JSON.stringify(results.filter(r=>!r.ok)));
  assert.deepEqual(results.filter(r=>!r.ok).map(r=>r.name),[]);
  console.log('MEASUREMENTS '+JSON.stringify({version,verified:results.length,networkRequests:0,simulatedDiagnostics:diagnostics.length,report:results.at(-1).actual}));
}finally{
  await close();
}
