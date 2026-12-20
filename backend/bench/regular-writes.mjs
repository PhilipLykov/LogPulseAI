// After a backend build: node bench/regular-writes.mjs [previous-measurements.json]
// Capture the JSON after MEASUREMENTS for comparison across builds. The only
// database is pg16.mjs's new disposable loopback instance. No HTTP provider.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { extractTemplatesAndDedup } from '../dist/modules/pipeline/dedup.js';
import { localPageStats } from '../dist/modules/pipeline/localPageStats.js';
import { temporaryDatabase } from './pg16.mjs';
import { runPerEventScoringJob } from '../dist/modules/pipeline/scoringJob.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const uuid = value => sha(value).slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.*)$/, '$1-$2-$3-$4-$5');
const previous = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, '')) : null;
const build = Object.fromEntries(['scoringJob','dedup'].map(k =>
  [k, sha(readFileSync(new URL('../dist/modules/pipeline/' + k + '.js',import.meta.url)))]));
const usage = { model:'gpt-6-luna', token_input:1000, token_cached:100, token_output:100, request_count:1 };
const criteria = ['it_security','performance_degradation','failure_prediction','anomaly','compliance_audit','operational_risk'];
const port = '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 0123.4567.89ab on port Gi1/0/3.';
const failed = "worker.service: Failed with result 'exit-code'.";
const stopped = 'worker.service: Deactivated successfully.';
const direct = n => n >= 77 && n < 89;
function message(n) {
  if (n === 1) return port;
  if (direct(n)) return n % 2 ? failed : stopped;
  return (n < 77 ? 'cached' : 'unknown') + ' telemetry channel ' +
    String.fromCharCode(65 + Math.floor(n / 26), 65 + n % 26);
}
function modelScores(n) {
  return [n >= 89 ? .5 : n % 5 ? .25 : 0, 0, 0, n % 7 === 0 ? .125 : 0, 0, 0];
}
function expected(n) {
  if (n === 1) return [.75,0,0,0,0,.15]; // model's .25 must still be calibrated
  return direct(n) ? [0,0,0,0,0,n % 2 ? .65 : 0] : modelScores(n);
}
const requests = [], input = new Map(), byText = new Map();
let duringRequest;
const adapter = {
  async scoreEvents(batch) {
    // This is a dedicated instance. Any checked-out connection here would
    // include a still-open publication transaction across a provider call.
    assert.equal(db.client.pool.numUsed(),0,'database connection pinned during scoring');
    const messages = batch.map(e=>e.message.replace(/^\[source=local\] /,''));
    const ids = messages.map(body=>byText.get(body));
    assert.ok(ids.every(n => Number.isInteger(n) && !direct(n)), 'unexpected provider input');
    assert.equal(new Set(ids.map(n=>n%2)).size,1,'senders mixed');
    requests.push(messages);
    if (duringRequest) await duringRequest();
    return {usage,scores:ids.map(n=>Object.fromEntries(criteria.map((c,i)=>[c,modelScores(n)[i]])))};
  },
};

const {db,version,close} = await temporaryDatabase();
try {
  for (const stage of ['migrations','seeds']) {
    const directory = fileURLToPath(new URL('../dist/db/' + stage + '/',import.meta.url));
    const cfg = { directory, loadExtensions:['.js'] };
    if (stage === 'migrations') await db.migrate.latest(cfg);
    else await db.seed.run(cfg);
  }
  await db('app_config').insert({ key:'token_optimization', value:JSON.stringify({
    severity_filter_enabled:true, severity_skip_levels:['debug'], severity_default_score:0,
    score_cache_enabled:true, score_cache_ttl_minutes:360, scoring_batch_size:20,
  }) }).onConflict('key').merge();
  const systems = [0,1].map(i => ({system_id:uuid('system'+i),log_source_id:uuid('source'+i)}));
  for (const [i,{system_id,log_source_id}] of systems.entries()) {
    await db('monitored_systems').insert({id:system_id,name:'scheduled-'+i,event_source:'postgresql',description:''});
    await db('log_sources').insert({id:log_source_id,system_id,label:'local',selector:'{}'});
  }

  const epoch = Date.now()-480_000;
  function event(slot,body=message(slot),old=false) {
    const n = input.size, id = uuid('event'+n);
    // Replays share one timestamp. Other events retain microseconds.
    const ms = epoch+(n%4===0?0:n)*15-(old?3_600_000:0);
    const timestamp = new Date(ms).toISOString().replace('Z','123Z');
    input.set(id,{slot,body});
    byText.set(body,slot);
    return {id,...systems[slot%2],timestamp,received_at:timestamp,message:body,
      host:'edge-'+(slot%2),source_ip:'192.0.2.'+(slot%2+1),facility:'daemon',program:'worker',
      severity:direct(slot)&&slot%2?'error':body===port?'critical':'info',
      normalized_hash:sha(id),raw:{message:body,sequence:n}};
  }

  // Reproduce a previous assignment that committed before score publication.
  // This is fixture setup, outside the measured transaction/WAL interval.
  async function stage(events,linked=0) {
    await db('events').insert(events);
    if (linked) {
      const pending = await db('events').whereIn('id',events.slice(0,linked).map(e=>e.id))
        .select('*',db.raw('"timestamp"::text AS stamp'));
      assert.equal(pending.length,linked);
      await extractTemplatesAndDedup(db,pending.map(e=>({...e,timestamp:e.stamp})));
    }
    const check = await db('events').whereNull('scored_at').whereNull('acknowledged_at')
      .count({total:'*',linked:'template_id'}).first();
    assert.equal(Number(check.total),events.length);
    assert.equal(Number(check.linked),linked);
  }
  async function pass(count) {
    const result = await runPerEventScoringJob(db,adapter,{
      prioritizeLive:true,passMs:90_000,maxChunks:1,chunkSize:2000,batchLive:true,
    });
    assert.equal(result.errors,0);
    assert.equal(result.llmPaused,false);
    assert.equal(result.scored,count);
  }

  // Flush every session in this private, otherwise idle Knex pool. Statistics
  // are read outside the timer. Only the real scoring job runs inside it.
  async function counters() {
    const connections = [];
    try {
      for (let i=0; i<db.client.pool.max; i++) connections.push(await db.client.acquireConnection());
      await Promise.all(connections.map(c => c.query('SELECT pg_stat_force_next_flush()')));
    } finally {
      await Promise.all(connections.map(c => db.client.releaseConnection(c)));
    }
    return (await db.raw(`
      SELECT pg_current_wal_insert_lsn()::text AS lsn,
        (SELECT active_time FROM pg_stat_database WHERE datname=current_database()) AS active,
        sum(n_tup_upd)::int AS updates, sum(n_tup_hot_upd)::int AS hot
      FROM pg_stat_all_tables WHERE relid IN
        (SELECT relid FROM pg_partition_tree('events') WHERE isleaf)`)).rows[0];
  }
  async function measure(events,linked,unknown) {
    const count=events.length, startRequests=requests.length;
    const prior = {...localPageStats};
    const before = await counters();
    const timings = new Map();
    let queryMs = 0, queries = 0;
    const startQuery = q => {
      if (q.__knexQueryUid) timings.set(q.__knexQueryUid,performance.now());
    };
    const endQuery = (_,q) => {
      const start = timings.get(q.__knexQueryUid);
      if (start !== undefined) {
        queryMs += performance.now()-start;
        queries++;
        timings.delete(q.__knexQueryUid);
      }
    };
    db.on('query',startQuery).on('query-response',endQuery);
    const start = performance.now();
    try { await pass(count); }
    finally { db.off('query',startQuery).off('query-response',endQuery); }
    const wallMs = performance.now()-start;
    assert.ok(queries > 0 && !timings.size);
    const after = await counters();
    const walBytes = (await db.raw('SELECT pg_wal_lsn_diff(?::pg_lsn,?::pg_lsn)::int AS wal',
      [after.lsn,before.lsn])).rows[0].wal;
    const updates = after.updates-before.updates;
    const freshMiss = events.slice(linked).filter(e=>unknown.includes(e.message)).length;
    const missed = events.filter(e=>unknown.includes(e.message)).length;
    // A new miss must be linked before the provider call and marked afterwards.
    assert.ok(updates >= count+freshMiss && updates <= count*2-linked,'unexpected writes: '+updates);
    const batches = requests.slice(startRequests);
    assert.deepEqual(batches.flat().sort(),[...unknown].sort(),'missing or duplicate request');
    assert.equal(batches.length,unknown.length?2:0);
    const localMarks = count-missed;
    assert.equal(localPageStats.regular_pages-prior.regular_pages,Number(count>0));
    assert.equal(localPageStats.regular_events-prior.regular_events,count);
    assert.equal(localPageStats.regular_local_marks-prior.regular_local_marks,localMarks);
    // Check the new counters against actual physical event UPDATEs, including
    // the two fallback shapes. The previous build has no combined path.
    const separateWrites = 2*count-linked;
    if ('regular_saved_updates' in prior) {
      const combined = count>0 && count<=1000 && new Set(events.map(e=>e.message)).size<=250;
      const delta = key => localPageStats[key]-prior[key];
      assert.equal(delta('regular_combined_pages'),Number(combined));
      assert.equal(delta('regular_combined_events'),combined?count:0);
      assert.equal(delta('regular_link_changes'),combined?count-linked:0);
      assert.equal(delta('regular_saved_updates'),combined?count-linked-freshMiss:0);
      assert.equal(delta('regular_saved_updates'),separateWrites-updates);
    } else assert.equal(updates,separateWrites);
    // queryMs sums Knex round trips (may overlap), activeMs is PG database
    // session-active time incl. the statistics queries. Neither is CPU time.
    const round = ms => Math.round(ms*10)/10;
    return {events:count,linked,localMarks,missing:missed,requests:batches.length,updates,hot:after.hot-before.hot,walBytes,queries,queryMs:round(queryMs),
      activeMs:round(after.active-before.active),wallMs:round(wallMs)};
  }

  async function inspect() {
    const events = (await db.raw(`
      SELECT e.id, e.scored_at IS NOT NULL AS done, e.acknowledged_at IS NOT NULL AS ack, t.pattern_hash,
        coalesce(jsonb_agg(jsonb_build_array(s.criterion_id,s.score) ORDER BY s.criterion_id)
          FILTER (WHERE s.id IS NOT NULL),'[]'::jsonb) AS scores
      FROM events e LEFT JOIN message_templates t ON t.id=e.template_id AND t.system_id=e.system_id
      LEFT JOIN event_scores s ON s.event_id=e.id::text AND s.score_type='event'
      GROUP BY e.id,e.timestamp,t.pattern_hash ORDER BY e.id`)).rows;
    assert.equal(events.length,input.size);
    let marked=0,positive=0,zeros=0;
    const hashes = new Map();
    for (const e of events) {
      const {slot,body} = input.get(e.id);
      assert.ok(Number.isInteger(slot) && e.pattern_hash && !e.ack);
      assert.equal(e.done,true);
      const values = expected(slot);
      const pairs = values.flatMap((value,i) => value ? [[i+1,value]] : []);
      assert.equal(e.scores.length,pairs.length, 'criteria for '+slot);
      e.scores.forEach(([k,v],i) => {
        assert.equal(k,pairs[i][0]);
        assert.ok(Math.abs(v-pairs[i][1])<1e-6,'score for '+slot);
      });
      if (hashes.has(body)) assert.equal(e.pattern_hash,hashes.get(body));
      hashes.set(body,e.pattern_hash);
      marked++;
      positive+=pairs.length;
      if (!pairs.length) zeros++;
    }
    const templates = (await db.raw(`
      SELECT t.pattern_hash,t.template_text,t.occurrence_count,t.score_count,count(e.id)::int AS linked
      FROM message_templates t LEFT JOIN events e ON e.template_id=t.id AND e.system_id=t.system_id
      GROUP BY t.id ORDER BY t.pattern_hash`)).rows;
    assert.equal(templates.length,hashes.size);
    const scored = new Set(requests.flat().map(body => hashes.get(body)));
    assert.equal(scored.size,requests.flat().length,'template requested repeatedly');
    for (const t of templates) {
      assert.equal(t.occurrence_count,t.linked);
      assert.equal(t.score_count,Number(scored.has(t.pattern_hash)));
    }
    const ledger = await db('llm_usage').where({run_type:'per_event'})
      .select('system_id','model','request_count','event_count','token_input','token_output','cost_estimate')
      .orderBy(['system_id','event_count']);
    assert.equal(ledger.length,requests.length);
    // Charge warm-up once. Later paid events belong only to new templates.
    assert.equal(ledger.reduce((sum,r)=>sum+r.event_count,0),77+[...input.values()].filter(e=>e.slot>=89).length);
    assert.ok(ledger.every(r=>r.request_count===1 && Number(r.cost_estimate)>0));
    return {events:events.length,marked,positive,zeros,templates:templates.length,requests:requests.length,
      inputHash:sha(JSON.stringify(requests.map(r=>r.slice().sort()).sort())),
      eventsHash:sha(JSON.stringify(events)),templatesHash:sha(JSON.stringify(templates)),usageHash:sha(JSON.stringify(ledger))};
  }

  // Hold a real row lock until another backend is demonstrably waiting on
  // this transaction. No timers are used to guess when scoring has started.
  async function race(action,count) {
    let pending;
    try {
      await db.transaction(async trx => {
        await action(trx);
        pending = pass(count);
        // Observe errors immediately, then propagate them after releasing the lock.
        pending.catch(()=>{});
        for (let n=0;n<250;n++) {
          const {rows} = await trx.raw(`SELECT EXISTS (
            SELECT FROM pg_locks WHERE NOT granted AND pid IS NOT NULL
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`);
          if (rows[0].waiting) return;
          await delay(20);
        }
        assert.fail('worker did not reach a conflicting row lock');
      });
    } finally {
      await pending;
    }
  }

  const warm = Array.from({length:77},(_,slot)=>event(slot));
  await stage(warm);
  await pass(warm.length);
  assert.deepEqual(requests.flat().sort(),warm.map(e=>e.message).sort());
  assert.equal(requests.length,4);

  const measurements = [];
  const shapes = [
    ['fresh',0], ['mixed',300], ['linked',1000],
    ['mixed',300], ['fresh',0], ['mixed',300],
    ['linked',1000], ['mixed',300], ['fresh',0], ['linked',1000],
    ['large',300,1200],
  ];
  for (const [p,[profile,linked,count=1000]] of shapes.entries()) {
    // Eleven genuinely new templates on each page. The same unknown can
    // have both unlinked and previously linked records in this pass.
    const unknown = Array.from({length:11},(_,i)=>message(89+i)+' page '+String.fromCharCode(65+p));
    const events = Array.from({length:count},(_,j)=>{
      const slot=j%100;
      return event(slot,slot<89?message(slot):unknown[slot-89],j<linked);
    });
    await stage(events,linked);
    measurements.push({profile,...await measure(events,linked,unknown)});
  }
  // Also exceed the 250-group limit without exceeding the event limit.
  const wide = Array.from({length:300},(_,i)=>event(77,'worker-'+i+".service: Failed with result 'exit-code'."));
  await stage(wide);
  measurements.push({profile:'wide',...await measure(wide,0,[])});
  const regular = await inspect();
  const repeat = await measure([],0,[]);
  assert.deepEqual(await inspect(),regular);

  // ACK a local hit while the worker waits on the same row. Then ACK one
  // event on the provider boundary; its sibling must keep the paid score.
  const target=event(2), sibling=event(2);
  await stage([sibling,target],1);
  await race(async trx => {
    assert.equal(await trx('events').where({id:target.id}).update({acknowledged_at:trx.fn.now()}),1);
  },1);
  const unknown = 'unseen provider acknowledgement';
  const first = event(89,unknown), second=event(89,unknown);
  await stage([first,second],1);
  const calls=requests.length;
  duringRequest=async()=>{
    assert.equal(await db('events').where({id:first.id}).update({acknowledged_at:db.fn.now()}),1);
  };
  await pass(1);
  duringRequest=undefined;
  assert.equal(requests.length,calls+1);
  for (const [acked,other] of [[target,sibling],[first,second]]) {
    const blocked = await db('events').where({id:acked.id}).first();
    const scored = await db('events').where({id:other.id}).first();
    assert.ok(blocked.template_id && blocked.acknowledged_at && !blocked.scored_at);
    assert.equal(blocked.template_id,scored.template_id);
    assert.ok(scored.scored_at && !scored.acknowledged_at);
    assert.equal((await db('event_scores').where({event_id:acked.id})).length,0);
    assert.equal((await db('event_scores').where({event_id:other.id})).length,1);
  }
  await db('events').whereIn('id',[target.id,first.id]).update({acknowledged_at:null});
  await pass(2);
  await pass(0);
  assert.equal(requests.length,calls+1,'undo must reuse both results');
  const final = await inspect();
  const correctness = {regular,final,ackDuringLink:true,ackDuringProvider:true,undo:true};
  if (previous) assert.deepEqual(correctness,previous.correctness,'previous build');
  function totals(rows) {
    return Object.fromEntries(Object.keys(repeat).map(key=>
      [key,Number(rows.reduce((sum,row)=>sum+row[key],0).toFixed(1))]));
  }
  const profiles = Object.fromEntries([...new Set(measurements.map(m=>m.profile))].map(profile=>
    [profile,totals(measurements.filter(m=>m.profile===profile))]));
  console.log('MEASUREMENTS '+JSON.stringify({version,build,profiles,totals:totals(measurements),
    measurements,repeat,correctness,compared:Boolean(previous)}));
} finally {
  await close();
}
