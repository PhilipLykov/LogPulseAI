// After a backend build: node bench/idle-writes.mjs [previous-measurements.json]
// Capture the JSON after MEASUREMENTS for comparison across builds. The only
// database is pg16.mjs's new disposable loopback instance. No HTTP provider.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { temporaryDatabase } from './pg16.mjs';
import { runPerEventScoringJob } from '../dist/modules/pipeline/scoringJob.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const uuid = value => sha(value).slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.*)$/, '$1-$2-$3-$4-$5');
const previous = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, '')) : null;
const build = Object.fromEntries(['scoringJob','dedup'].map(k =>
  [k, sha(readFileSync(new URL('../dist/modules/pipeline/' + k + '.js',import.meta.url)))]));
const pageSize = 1000, pages = 10;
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
const slots = Array.from({length:100}, (_,i) => i);
const byText = new Map(slots.filter(n => !direct(n)).map(n => [message(n),n]));
const requests = [];
const adapter = {
  async scoreEvents(batch) {
    const ids = batch.map(e => byText.get(e.message.replace(/^\[source=local\] /,'')));
    assert.ok(ids.every(Number.isInteger), 'unexpected provider input');
    requests.push(ids);
    return { usage, scores:ids.map(n => Object.fromEntries(criteria.map((c,i) => [c,modelScores(n)[i]]))) };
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
    await db('monitored_systems').insert({id:system_id,name:'idle-'+i,event_source:'postgresql',description:''});
    await db('log_sources').insert({id:log_source_id,system_id,label:'local',selector:'{}'});
  }

  const epoch = Date.now()-570_000;
  const input = new Map();
  function event(index,slot) {
    const id = uuid('event'+index);
    const ms = epoch + (index % 4 === 0 ? Math.floor(index / pageSize)*pageSize : index)*50;
    // Tied bursts and non-zero microseconds exercise the complete PG partition key.
    const timestamp = new Date(ms).toISOString().replace('Z','123Z');
    const body = message(slot);
    input.set(id,slot);
    return {id,...systems[slot%2],timestamp,received_at:timestamp,message:body,
      host:'edge-'+(slot%2),source_ip:'192.0.2.'+(slot%2+1),facility:'daemon',program:'worker',
      severity:body===failed?'error':body===port?'critical':'info',
      normalized_hash:sha(id),raw:{message:body,sequence:index}};
  }
  async function pass(localOnly,count) {
    const before = requests.length;
    const result = await runPerEventScoringJob(db,adapter,{localOnly,maxChunks:1,chunkSize:2000});
    assert.equal(result.errors,0);
    assert.equal(result.llmPaused,false);
    assert.equal(result.scored,count);
    if (localOnly) assert.equal(requests.length,before,'idle provider call');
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
  async function measure(count) {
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
    try { await pass(true,count); }
    finally { db.off('query',startQuery).off('query-response',endQuery); }
    const wallMs = performance.now()-start;
    assert.ok(queries > 0 && !timings.size);
    const after = await counters();
    const walBytes = (await db.raw('SELECT pg_wal_lsn_diff(?::pg_lsn,?::pg_lsn)::int AS wal',
      [after.lsn,before.lsn])).rows[0].wal;
    const updates = after.updates-before.updates;
    assert.ok(count ? updates >= pageSize && updates <= pageSize+count : updates === 0, 'unexpected event writes: '+updates);
    // queryMs sums Knex round trips (may overlap), activeMs is PG database
    // session-active time incl. the statistics queries. Neither is CPU time.
    const round = ms => Math.round(ms*10)/10;
    return {updates,hot:after.hot-before.hot,walBytes,queries,queryMs:round(queryMs),
      activeMs:round(after.active-before.active),wallMs:round(wallMs)};
  }

  async function inspect(done) {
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
      const slot = input.get(e.id);
      assert.ok(Number.isInteger(slot) && e.pattern_hash && !e.ack);
      assert.equal(e.done,done || slot<89);
      const values = e.done ? expected(slot) : [];
      const pairs = values.flatMap((value,i) => value ? [[i+1,value]] : []);
      assert.equal(e.scores.length,pairs.length, 'criteria for '+slot);
      e.scores.forEach(([k,v],i) => {
        assert.equal(k,pairs[i][0]);
        assert.ok(Math.abs(v-pairs[i][1])<1e-6,'score for '+slot);
      });
      const key = message(slot);
      if (hashes.has(key)) assert.equal(e.pattern_hash,hashes.get(key));
      hashes.set(key,e.pattern_hash);
      if (e.done) {
        marked++;
        positive+=pairs.length;
        if (!pairs.length) zeros++;
      }
    }
    const templates = (await db.raw(`
      SELECT t.pattern_hash,t.occurrence_count,t.score_count,count(e.id)::int AS linked
      FROM message_templates t LEFT JOIN events e ON e.template_id=t.id AND e.system_id=t.system_id
      GROUP BY t.id ORDER BY t.pattern_hash`)).rows;
    assert.equal(templates.length,90); // 77 cached, two direct, 11 waiting for regular scoring
    const scored = new Set(slots.filter(n => !direct(n) && (done || n<77)).map(n => hashes.get(message(n))));
    for (const t of templates) {
      assert.equal(t.occurrence_count,t.linked);
      assert.equal(t.score_count,Number(scored.has(t.pattern_hash)));
    }
    const ledger = await db('llm_usage').where({run_type:'per_event'})
      .select('system_id','model','request_count','event_count','token_input','token_output','cost_estimate')
      .orderBy(['system_id','event_count']);
    assert.equal(ledger.length,requests.length);
    assert.equal(ledger.reduce((sum,r)=>sum+r.event_count,0),77+(done?pages*pageSize*.11:0));
    assert.ok(ledger.every(r=>r.request_count===1 && Number(r.cost_estimate)>0));
    return {events:events.length,marked,positive,zeros,templates:templates.length,requests:requests.length,
      eventsHash:sha(JSON.stringify(events)),templatesHash:sha(JSON.stringify(templates)),usageHash:sha(JSON.stringify(ledger))};
  }

  // Hold a real row lock until another backend is demonstrably waiting on
  // this transaction. No timers are used to guess when scoring has started.
  async function race(action) {
    let pending;
    try {
      await db.transaction(async trx => {
        await action(trx);
        pending = pass(true,1);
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

  const warm = slots.slice(0,77).map(slot => event(-1-slot,slot));
  await db('events').insert(warm);
  await pass(false,warm.length);
  assert.deepEqual(requests.flat().sort((a,b)=>a-b),slots.slice(0,77));
  const measurements = [];
  for (let i=0; i<pages; i++) {
    await db('events').insert(Array.from({length:pageSize},(_,j)=>event(pageSize*i+j,j%100)));
    measurements.push(await measure(890));
  }
  const idle = await inspect(false);
  const repeat = await measure(0);
  assert.deepEqual(await inspect(false),idle);
  await pass(false,pages*110);
  assert.deepEqual(requests.flat().sort((a,b)=>a-b),slots.filter(n=>!direct(n)));
  const regular = await inspect(true);
  await pass(false,0);
  assert.deepEqual(await inspect(true),regular);

  let conflicts=0;
  db.on('query-error',err => { if (err.code==='40001') conflicts++; });
  const target=event(pages*pageSize+1,2), sibling=event(pages*pageSize+2,2);
  await db('events').insert([target,sibling]);
  await race(async trx => {
    assert.equal(await trx('events').where({id:target.id}).update({acknowledged_at:trx.fn.now()}),1);
  });
  async function targetState() {
    const e = await db('events').where({id:target.id}).first();
    assert.ok(e.template_id && !e.scored_at);
    assert.equal((await db('event_scores').where({event_id:target.id})).length,0);
    assert.ok((await db('events').where({id:sibling.id}).first()).scored_at);
    return Boolean(e.acknowledged_at);
  }
  assert.equal(await targetState(),true);
  // Undo commits while a separate newly-arrived cache hit is being linked.
  // The first row is already linked and only a regular pass should see it.
  const fresh=event(pages*pageSize+3,3);
  await db('events').insert(fresh);
  await race(async trx => {
    assert.equal(await trx('events').where({id:target.id}).update({acknowledged_at:null}),1);
    await trx('events').where({id:fresh.id}).forUpdate().first();
  });
  assert.equal(await targetState(),false);
  await pass(true,0);
  await pass(false,1);
  const final = await inspect(true);
  assert.equal(final.requests,regular.requests);
  assert.equal(final.marked,regular.marked+3);
  const correctness = { idle, regular, final, ackDuringLink:true, undoDuringLink:true };
  if (previous) assert.deepEqual(correctness,previous.correctness,'previous build');
  const totals = Object.fromEntries(Object.keys(measurements[0]).map(key =>
    [key,Number(measurements.reduce((sum,row)=>sum+row[key],0).toFixed(1))]));
  console.log('MEASUREMENTS '+JSON.stringify({version,build,pages,pageSize,
    perPage:{cache:770,direct:120,unknown:110},totals,measurements,repeat,
    conflicts,correctness,compared:Boolean(previous)}));
} finally {
  await close();
}
