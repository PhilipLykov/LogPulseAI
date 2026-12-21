// Run from backend after building the revision under test:
// node bench/idle-wake.mjs [--scenario=phased|sparse|cache]
// No server, ES, live LLM or delivery. The workload is fixed across builds.
// All seconds describe virtual waiting, with zero simulated SQL and HTTP latency.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';

Object.assign(process.env,{ DOTENV_CONFIG_PATH:'__idle_bench_no_env__', LOG_LEVEL:'error', TZ:'UTC',
  LOGPULSE_WINDOW_CONCURRENCY:'1', LOGPULSE_SCORE_MODE:'guarded', OPENAI_API_KEY:'', LOGPULSE_COMPACT_SCORES:'0' });
globalThis.fetch = async () => { throw new Error('Network disabled'); };
const { startPipelineScheduler } = await import('../dist/modules/pipeline/orchestrator.js');
const { up: queue } = await import('../dist/db/migrations/036_analysis_queue.js');
const { up: deferrals } = await import('../dist/db/migrations/038_analysis_deferral.js');
const { localPageStats } = await import('../dist/modules/pipeline/localPageStats.js');
const { logger } = await import('../dist/config/logger.js');
const failures=[];
logger.error = (...args) => { failures.push(String(args[0])); console.error(...args); };

const initial=Date.parse('2026-12-20T08:00:00Z');
const at=seconds=>new Date(initial+seconds*1000);
const stamp=ms=>new Date(ms).toISOString();
const uid=n=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0');
const systems=[uid(1),uid(2)];
const scenarios=['phased','sparse','cache'];
const choose=process.argv[2]?.replace(/^--scenario=/,'');
assert.ok(!choose || scenarios.includes(choose),'Choose phased, sparse or cache');
const direct="worker.service: Failed with result 'exit-code'.";
const score={it_security:0,performance_degradation:0,failure_prediction:0,anomaly:0,
  compliance_audit:0,operational_risk:0.25};
const usage={model:'gpt-6-luna',token_input:100,token_cached:0,token_output:5,request_count:1};

// Two systems, ~1,000 events/minute, one warm-up per system. Each minute
// adds four singletons, a four-row burst and a later repeat of an older
// burst. The local-only control has identical cache and direct traffic.
function workload(cacheOnly) {
  const rows=[];
  for(const [i,system_id] of systems.entries()) {
    const add=(s,kind,message)=>{
      const exact=stamp(initial+Math.round(s*1000));
      rows.push({id:uid(rows.length+100),system_id,kind,message,timestamp:exact,received_at:exact,
        host:'host-'+i,source_ip:'192.0.2.'+(i+1),log_source_id:uid(i+10),
        program:kind==='direct'?'systemd':'application',severity:kind==='direct'?'error':'info'});
    };
    const warm='Routine inventory collection';
    const burst=m=>'Review pending archive '+String.fromCharCode(65+m);
    add(0,'warmup',warm);
    for(let m=0;m<15;m++) {
      const base=60*m+0.2*i;
      for(let j=0;j<459;j++) add(base+3.1+0.12*j,'cached',warm);
      for(let j=0;j<37;j++) add(base+4+1.5*j,'direct',direct);
      if (!cacheOnly) {
        for(const [j,region] of ['east','west','north','south'].entries()) {
          add(base+13+10*j,'singleton','Worker received manifest '+region+' '+String.fromCharCode(65+m));
        }
        for(const offset of [3,5,18,37]) add(base+offset,'burst',burst(m));
        if(m>=3) add(base+23,'repeat',burst(m-3));
      }
    }
  }
  return rows.sort((a,b)=>a.received_at.localeCompare(b.received_at));
}

async function fixture(pg,phased) {
  const db=knex({client:'pg',connection:{},pool:{min:0,max:2}});
  // One connection holds the scheduler advisory lock, one serializes all
  // normal work on PGlite's single session. No PostgreSQL sockets are opened.
  db.client.acquireRawConnection=async()=>({
    query(q,cb) {
      if(typeof q==='string') return pg.query(q);
      const {text,values}=q;
      if(/^\s*CREATE TABLE analysis_jobs/.test(text)) {
        pg.exec(text).then(()=>cb(null,{rows:[],command:'CREATE'}),cb);
        return;
      }
      pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,
        command:/^\s*WITH\b/i.test(text)&&r.fields?.length?'SELECT':text.trim().split(/\s/)[0].toUpperCase()}),cb);
    },
  });
  db.client.destroyRawConnection=async()=>{};
  await pg.exec(`
    SET TIME ZONE 'UTC';
    SET search_path=public,pg_catalog;
    CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql STABLE
      AS $$ SELECT current_setting('bench.stamp')::timestamptz $$;
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('discovery_config','{"enabled":false}');
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,event_source text DEFAULT 'postgresql');
    CREATE TABLE log_sources(id uuid,system_id uuid,label text);
    CREATE TABLE normal_behavior_templates(id uuid,system_id uuid,enabled bool,pattern text,
      pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems,
      trigger text,from_ts timestamptz,to_ts timestamptz);
    CREATE TABLE events(id uuid,system_id uuid,log_source_id uuid,connector_id uuid,"timestamp" timestamptz,
      received_at timestamptz,host text,program text,service text,source_ip text,facility text,
      message text,severity text,kind text,template_id uuid,acknowledged_at timestamptz,
      scored_at timestamptz,PRIMARY KEY(id,"timestamp"));
    CREATE INDEX ON events(system_id,"timestamp");
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,
      template_id uuid,acknowledged_at timestamptz,scored_at timestamptz,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(id uuid PRIMARY KEY,event_id text,criterion_id int,score real,score_type text,
      UNIQUE(event_id,criterion_id,score_type),reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz,last_scored_at timestamptz,cached_scores jsonb,
      score_count int,avg_max_score numeric);
    CREATE TABLE llm_usage(id uuid PRIMARY KEY,run_type text,model text,system_id uuid,window_id uuid,
      event_count int,token_input int,token_output int,request_count int,cost_estimate real);
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE meta_results(id uuid,window_id uuid,meta_scores jsonb,analysis_confidence real,summary text,
      findings jsonb,recommended_action text,key_event_ids jsonb);
    CREATE TABLE findings(id uuid,system_id uuid,status text,severity text,text text,criterion_slug text,
      confidence real,mitre_techniques jsonb,fingerprint text,occurrence_count int,consecutive_misses int,
      created_at timestamptz,last_seen_at timestamptz,reopen_count int,is_flapping bool,meta_result_id uuid,
      key_event_ids jsonb,resolved_at timestamptz,resolution_evidence jsonb);
    CREATE TABLE notification_rules(id uuid,channel_id uuid,trigger_config jsonb,filters jsonb,
      notify_only_on_state_change bool,throttle_interval_seconds int,send_recovery bool,enabled bool,trigger_type text);
    CREATE TABLE notification_channels(id uuid,type text,config jsonb,enabled bool);
    CREATE TABLE silences(scope jsonb,enabled bool,starts_at timestamptz,ends_at timestamptz);
    CREATE TABLE alert_state(system_id uuid,rule_id uuid,criterion_id int,state text,last_firing_at timestamptz,
      observed_until timestamptz);
    -- The alert evaluator checks for pending impact transitions even
    -- with no notification rules. Keep these columns aligned with 035.
    CREATE TABLE alert_outbox(id uuid PRIMARY KEY,system_id uuid,rule_id uuid,criterion_id int,state text NOT NULL);
  `);
  await setClock(pg,initial);
  await queue(db);
  await deferrals(db);
  if(!phased) await db('app_config').insert({key:'pipeline_config',value:{window_minutes:30}});
  await db('monitored_systems').insert(systems.map((id,i)=>({id,name:'synthetic '+i})));
  await db('log_sources').insert(systems.map((system_id,i)=>({id:uid(i+10),system_id,label:'local-'+i})));
  // Two independent 5-minute streams, 120s apart. A closed interval
  // with outstanding events can be retried by the real queue 30s later.
  await db('window_scan_cursors').insert(systems.map((system_id,i)=>({
    system_id,scanned_until:at(phased?-120*i:0),
  })));
  return db;
}

let clock=initial;
async function setClock(pg,ms) {
  clock=ms;
  await pg.query("SELECT set_config('bench.stamp',$1,false)",[stamp(ms)]);
  assert.equal(+(await pg.query('select now() as stamp')).rows[0].stamp,ms,'database clock');
}
const sec=()=> (clock-initial)/1000;
const realDate=Date;
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function timers() {
  const {setTimeout,clearTimeout,setInterval,clearInterval}=globalThis;
  const ticks=new Set(), midpoints=new Set();
  let scan;
  globalThis.Date=new Proxy(realDate,{
    construct:(target,args)=>new target(...(args.length ? args : [clock])),
    get:(target,key)=>key==='now'?()=>clock:target[key],
  });
  globalThis.setTimeout=(run,ms,...args)=>{
    if(run.name==='midpoint') {
      const timer={run,due:clock+ms,unref(){}};
      midpoints.add(timer);
      assert.ok(midpoints.size<=1,'more than one scan midpoint');
      return timer;
    }
    if(run.name!=='tick') return setTimeout(run,ms,...args);
    const timer={run,due:clock+ms};
    ticks.add(timer);
    return timer;
  };
  globalThis.clearTimeout=timer=>{if(!ticks.delete(timer) && !midpoints.delete(timer)) clearTimeout(timer);};
  globalThis.setInterval=(run,ms,...args)=>{
    if(run.name==='scan' && ms===60000) scan=run;
    else if(ms!==10000) return setInterval(run,ms,...args);
    // No delivery callbacks, notification rules or channels.
    return {virtual:true,unref(){}};
  };
  globalThis.clearInterval=timer=>{if(!timer?.virtual) clearInterval(timer);};
  return {scan:()=>scan(),ticks,midpoints,
    restore:()=>Object.assign(globalThis,{Date:realDate,setTimeout,clearTimeout,setInterval,clearInterval})};
}

async function settle(db,timers) {
  // scheduleNext and the startup scan finish asynchronously. Wait for all
  // queries before advancing time and require exactly one paid timer.
  let idle=0;
  for(let i=0;i<3000;i++) {
    await turn();
    const pool=db.client.pool;
    if(timers.ticks.size===1 && !pool.numUsed() && !pool.numPendingAcquires()) {
      if(++idle===4) return;
    } else idle=0;
  }
  throw Error('Scheduler did not settle at '+sec()+'s, timers='+timers.ticks.size);
}

function stats(values) {
  const sorted=[...values].sort((a,b)=>a-b);
  const n=sorted.length;
  if(!n) return {n};
  const p=q=>sorted[Math.ceil(q*n)-1];
  const late=sorted.filter(v=>v>90).length;
  return {n,late,latePct:+(late*100/n).toFixed(2),p50:p(.5),p95:p(.95),max:p(1)};
}

async function run(name) {
  const before={...localPageStats};
  const phased=name==='phased';
  const rows=workload(name==='cache');
  const pg=new PGlite();
  const db=await fixture(pg,phased);
  const timersInstalled=timers();
  const calls=[],summaries=[],timeline=[],idleWaiters=new Map(),requested=new Set();
  const adapter={
    updateConfig(){}, isConfigured:()=>true,
    async scoreEvents(batch,_description,labels) {
      for (const row of batch) {
        const key=JSON.stringify([labels,row.message]);
        assert.ok(!requested.has(key),'unexpected repeat request within the cache TTL');
        requested.add(key);
      }
      calls.push({at:sec(),n:batch.length});
      return {scores:batch.map(()=>score),usage};
    },
    async metaAnalyze() {
      summaries.push(sec());
      return {result:{meta_scores:score,summary:'Synthetic window.',findings:[],findingsFlat:[],
        key_event_refs:[1],resolvedFindings:[],resolvedFindingIndices:[],stillActiveFindingIndices:[]},usage};
    },
  };
  let scheduler,offset=0;
  async function arrive(ms) {
    await setClock(pg,ms);
    const start=offset;
    while(offset<rows.length && rows[offset].received_at<=stamp(clock)) offset++;
    if(offset>start) await pg.query('INSERT INTO events SELECT * FROM jsonb_populate_recordset(NULL::events,$1::jsonb)',
      [JSON.stringify(rows.slice(start,offset))]);
  }
  try {
    await arrive(initial);
    scheduler=startPipelineScheduler(db,adapter);
    await settle(db,timersInstalled);
    let scanAt=initial+60000;
    for(let i=0;i<300;i++) {
      const [timer]=timersInstalled.ticks;
      const [midpoint]=timersInstalled.midpoints;
      const due=Math.min(scanAt,timer.due,midpoint?.due??Infinity);
      const scan=due===scanAt;
      const local=!scan && due<timer.due;
      if(due>initial+990000) break;
      await arrive(due);
      const before=calls.length;
      if(scan) {
        scanAt+=60000;
        await timersInstalled.scan();
      } else if(local) {
        timersInstalled.midpoints.delete(midpoint);
        await midpoint.run();
      } else {
        timersInstalled.ticks.delete(timer);
        await timer.run();
      }
      await settle(db,timersInstalled);
      if(failures.length) throw Error(failures[0]);
      const pending=await db('events').whereNull('scored_at').whereNotNull('template_id').pluck('id');
      if(scan || local) for(const id of pending) if(!idleWaiters.has(id)) idleWaiters.set(id,sec());
      const page=calls.slice(before);
      timeline.push({s:sec(),action:scan?'scan':local?'midpoint':'tick',calls:page.length,reps:page.reduce((n,c)=>n+c.n,0),
        linkedWaiting:pending.length,queue:(await db('analysis_jobs')).length});
    }
    assert.equal(offset,rows.length);
    const events=await db('events').orderBy('received_at').select('id','kind','template_id','received_at','scored_at');
    assert.equal(events.length,rows.length);
    assert.equal(events.filter(e=>e.scored_at==null).length,0,'unscored rows');
    assert.equal((await db('analysis_jobs')).length,0,'unprocessed windows');
    assert.equal((await db('meta_results')).length,phased?6:0,'published windows');
    assert.equal((await db('event_scores')).length,rows.length,'one positive criterion per event');
    const invalid=await db.raw(`SELECT count(*) AS invalid FROM events e
      LEFT JOIN event_scores s ON s.event_id=e.id::text AND s.criterion_id=6 AND s.score_type='event'
      WHERE s.score IS NULL OR abs(s.score - CASE WHEN e.kind='direct' THEN 0.65 ELSE 0.25 END)>0.00001
        OR e.template_id IS NULL OR e.scored_at<e.received_at`);
    assert.equal(Number(invalid.rows[0].invalid),0,'wrong score, missing template or invalid publication time');
    assert.equal((await db('llm_usage').where('run_type','per_event')).length,calls.length);
    assert.equal((await db('llm_usage')).length,calls.length+summaries.length);
    const fresh=events.filter(e=>e.kind!=='warmup');
    const metrics=list=>stats(list.map(r=>(+r.scored_at - +r.received_at)/1000));
    const cold=fresh.filter(e=>['singleton','burst','repeat'].includes(e.kind));
    const first=new Map();
    for(const event of cold) if(!first.has(event.template_id)) first.set(event.template_id,event);
    const reps=calls.reduce((n,c)=>n+c.n,0);
    assert.equal(reps,first.size+2,'each new template requested exactly once, plus two warmups');
    const kinds=Object.fromEntries(['cached','direct','singleton','burst','repeat'].map(kind=>
      [kind,metrics(fresh.filter(e=>e.kind===kind))]));
    const paid=[...new Set(calls.map(c=>c.at))];
    assert.equal(first.size,name==='cache'?0:150,'distinct new templates');
    assert.deepEqual(calls.filter(c=>c.at<=2).map(c=>c.n),[1,1],'only warm-up calls at startup');
    assert.equal(summaries.length,phased?6:0,'exactly one summary call per closed window');
    assert.equal(timeline.filter(t=>t.action==='scan').length,16,'one scan per minute');
    assert.ok(timeline.every(t=>t.action==='tick' || t.calls===0),'local scan must not call the model');
    const ticks=timeline.filter(t=>t.action==='tick');
    // Separate startup from the repeating five-minute pattern. The probe
    // arrives just after a possible 30-second retry in that pattern.
    const probe=fresh.find(e=>e.kind==='singleton' && +e.received_at===+at(333));
    const gaps=paid.slice(1).map((s,i)=>({from:paid[i],to:s,gap:s-paid[i]}));
    const fingerprint=createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0,16);
    const midpointStats=Object.fromEntries(['midpoint_passes','midpoint_scored','midpoint_errors','midpoint_wakes'].map(k=>
      [k,(localPageStats[k]??0)-(before[k]??0)]));
    if(timeline.some(t=>t.action==='midpoint')) {
      assert.equal(midpointStats.midpoint_errors,0);
      assert.ok(midpointStats.midpoint_scored>0);
      if(name==='cache') assert.equal(midpointStats.midpoint_wakes,0);
    }
    return {name,fingerprint,midpointStats,windowMinutes:phased?5:30,eventCalls:calls.length,eventRepresentatives:reps,
      midpoints:timeline.filter(t=>t.action==='midpoint').length,
      callsAfterWarmup:calls.filter(c=>c.at>2).length,ticks:ticks.length,ticksWithoutEventCalls:ticks.filter(t=>!t.calls).length,
      probe:probe && {receipt:333,linkedPending:idleWaiters.get(probe.id)??null,scored:(+probe.scored_at-initial)/1000,
        wait:(+probe.scored_at- +probe.received_at)/1000},
      summaryCalls:summaries.length,maxEventCallGapSec:Math.max(0,...paid.slice(1).map((s,i)=>s-paid[i])),
      longGaps:gaps.filter(g=>g.gap>90),steadyFirstSeen:metrics([...first.values()].filter(e=>+e.received_at>=+at(300))),
      all:metrics(fresh),firstSeen:metrics([...first.values()]),idleWaiters:metrics(fresh.filter(e=>idleWaiters.has(e.id))),
      ...kinds,timeline};
  } finally {
    scheduler?.stop();
    timersInstalled.restore();
    await db.destroy();
    await pg.close();
  }
}

const build={};
for (const name of ['orchestrator','scoringJob']) {
  const bytes=await readFile(new URL('../dist/modules/pipeline/'+name+'.js',import.meta.url));
  build[name]=createHash('sha256').update(bytes).digest('hex').slice(0,16);
}
const results=[];
for(const name of choose?[choose]:scenarios) results.push(await run(name));
console.log(JSON.stringify({build,elapsedUnit:'virtual seconds from receipt to scored_at; nearest rank',
  late:'>90s',duration:900,through:990,excludedFromLatency:'one warm-up per system at second 0',
  constraints:'PGlite single session, mock inference, no HTTP/SQL latency or notifications',results},null,2));
