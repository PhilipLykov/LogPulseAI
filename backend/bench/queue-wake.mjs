// Run as a standalone process. Only the PG16 harness's private DB is used.
// Drive the real scheduler manually without accelerating provider or DB clocks.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { temporaryDatabase } from './pg16.mjs';
import { startPipelineScheduler } from '../dist/modules/pipeline/orchestrator.js';
import { queueStatus } from '../dist/modules/pipeline/analysisQueue.js';

const { db, close } = await temporaryDatabase();
const stats = { timers: [], calls: 0, meta: 0 };
const { setTimeout: originalTimer, setInterval: originalInterval, clearTimeout: originalClear } = globalThis;
let handle;
try {
  for (const stage of ['migrations', 'seeds']) {
    const directory = fileURLToPath(new URL('../dist/db/' + stage + '/', import.meta.url));
    const cfg = { directory, loadExtensions: ['.js'] };
    if (stage === 'migrations') await db.migrate.latest(cfg);
    else await db.seed.run(cfg);
  }
  // Make the simulated live window unambiguously newer than installation.
  // The old fixture ended one second before now and raced the migration clock.
  await db('knex_migrations').where('name','036_analysis_queue.js')
    .update({migration_time: db.raw("now()-interval '1 hour'")});
  const id = randomUUID(), sid = randomUUID();
  await db('monitored_systems').insert({ id, name: 'wake-test', description: '' });
  await db('log_sources').insert({ id: sid, system_id: id, label: 'local', selector: '{}' });
  const score = { it_security: 0.1, performance_degradation: 0, failure_prediction: 0,
    anomaly: 0, compliance_audit: 0, operational_risk: 0.1 };
  const usage = { model: 'gpt-6-luna', request_count: 1, token_input: 500, token_output: 80, token_cached: 0 };
  let configured = true;
  const adapter = {
    isConfigured: () => configured,
    updateConfig() {},
    async scoreEvents(batch) {
      stats.calls++;
      return { scores: batch.map(() => score), usage };
    },
    async metaAnalyze() {
      stats.meta++;
      return { result: { meta_scores: score, summary: 'test', findings: [], findingsFlat: [],
        resolvedFindingIndices: [], resolvedFindings: [], stillActiveFindingIndices: [] }, usage };
    },
  };

  let tick, scan, handleId;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (fn.name !== 'tick') return originalTimer(fn, ms, ...rest);
    assert.ok(!tick, 'duplicate scheduler timer');
    stats.timers.push(ms);
    tick = fn;
    handleId = {};
    return handleId;
  };
  globalThis.clearTimeout = timer => {
    if (timer === handleId) tick = null;
    else originalClear(timer);
  };
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (fn.name !== 'scan' || ms !== 60_000) return originalInterval(fn, ms, ...rest);
    scan = fn;
    return { unref() {} };
  };
  async function until(fn) {
    for (let i = 0; i < 300; i++) {
      if (await fn()) return;
      await sleep(20);
    }
    throw Error('Scheduler did not advance ' + JSON.stringify(stats));
  }
  async function turn() {
    await until(() => tick);
    const fn = tick;
    tick = null;
    await fn();
    await until(() => tick);
  }
  handle = startPipelineScheduler(db, adapter);
  await until(async () => tick && await db('window_scan_cursors').first());
  await turn();
  assert.ok(stats.timers.at(-1) >= 900_000);
  await scan();
  assert.equal(stats.timers.length, 2);

  // With no closed window, publish only local evidence. One unresolved
  // error advances the regular timer once. No paid call from the scan.
  const localId = randomUUID(), unknownId = randomUUID();
  const incoming = (eventId, message) => ({
    id: eventId, system_id: id, log_source_id: sid, timestamp: db.fn.now(), received_at: db.fn.now(),
    message, severity: 'error', normalized_hash: eventId,
  });
  await db('events').insert([
    incoming(localId, 'Failed to start sample.service - Test.'),
    incoming(unknownId, 'Unexpected probe result'),
  ]);
  const oldTimer = handleId;
  await scan();
  assert.notEqual(handleId, oldTimer);
  const fastTimer = handleId;
  assert.equal(stats.timers.at(-1), 2_000);
  assert.equal(stats.calls + stats.meta, 0);
  assert.ok((await db('events').where({ id: localId }).first()).scored_at, 'idle scan skipped direct evidence');
  assert.equal((await db('events').where({ id: unknownId }).first()).scored_at, null);
  assert.equal((await db('llm_usage')).length, 0);
  await scan();
  assert.equal(handleId, fastTimer);
  assert.equal(stats.calls + stats.meta, 0);
  assert.equal((await db('message_templates').sum('occurrence_count as n').first()).n.toString(), '2');
  await db('event_scores').where({event_id:localId}).del();
  await db('events').whereIn('id',[localId,unknownId]).del();
  stats.localOnly = 1;
  await turn(); // withdrawn inputs must not be billed
  assert.equal(stats.calls + stats.meta, 0);
  assert.ok(stats.timers.at(-1) >= 900_000);
  const beforeWindow = stats.timers.length;

  await db.raw(`INSERT INTO events(id,system_id,log_source_id,timestamp,received_at,message,severity,normalized_hash)
    SELECT gen_random_uuid(),?,?,now()-interval '2 minutes',now(),'systemd: Unit active','info',md5(n::text)
    FROM generate_series(1,1000)n`, [id, sid]);
  await db('window_scan_cursors').update({
    scanned_until: db.raw("date_trunc('second',now())-interval '301 seconds'+interval '471 microseconds'"),
  });
  await scan();
  assert.equal(stats.timers.at(-1), 2_000);
  assert.equal((await queueStatus(db)).ready, 1);
  assert.equal((await db('analysis_jobs').first()).historical, false);
  await scan();
  assert.equal(stats.timers.length, beforeWindow + 1);
  await turn();
  assert.equal(Number((await db('events').whereNotNull('scored_at').count().first()).count), 1000);
  // A dispatcher that raced the event scorer can defer a not-yet-ready window.
  if ((await queueStatus(db)).deferred) {
    assert.equal((await db('analysis_jobs').first()).problem, 'waiting_events');
    await db('analysis_jobs').update({ available_at: db.fn.now() });
    await turn();
  }
  stats.done = Number((await db('meta_results').count().first()).count);
  stats.final = await queueStatus(db);
  assert.equal(stats.done, 1);
  assert.equal(stats.final.failed + stats.final.deferred + stats.final.leased + stats.final.ready, 0);
  assert.equal(stats.calls, 1);
  assert.equal(stats.meta, 1);
  assert.equal(Number((await db('event_scores').countDistinct('event_id').first()).count), 1000);

  const pastId = randomUUID();
  await db.raw(`insert into windows(id,system_id,from_ts,to_ts,trigger)
    values(?,?,now()-interval '121 minutes',now()-interval '116 minutes','time')`,[pastId,id]);
  const past = randomUUID();
  await db.raw(`insert into events(id,system_id,log_source_id,timestamp,received_at,message,severity,normalized_hash,scored_at)
    values(?,?,?,now()-interval '120 minutes',now(),'heartbeat','info',md5('heartbeat'),now())`,[past,id,sid]);
  await db('event_scores').insert({id:randomUUID(),event_id:past,criterion_id:1,score:0.1,score_type:'event'});
  assert.equal((await db('analysis_jobs').where({window_id:pastId}).first()).historical,true);
  await turn();
  const aggregate = await db('meta_results').where({window_id:pastId}).first();
  assert.match(aggregate.summary,/^Historical aggregate/);
  assert.deepEqual(aggregate.key_event_ids,[past]);
  assert.equal(stats.meta,1);
  assert.equal((await db('llm_usage').where({window_id:pastId})).length,0);
  assert.equal((await db('effective_scores').where({window_id:pastId})).length,6);

  configured = false;
  await turn();
  await db('windows').insert({ id: randomUUID(), system_id: id, from_ts: new Date(Date.now()-1000),
    to_ts: new Date(), trigger: 'time' });
  const len = stats.timers.length;
  await scan();
  assert.equal(stats.timers.length, len);
  configured = true;
  await db('app_config').insert({ key: 'llm_provider_health', value: {
    state: 'paused', pause_until: new Date(Date.now()+300_000).toISOString(),
  } }).onConflict('key').merge();
  await turn();
  await scan();
  assert.equal(stats.timers.length, len+1);
  assert.ok(stats.timers.at(-1) > 290_000 && stats.timers.at(-1) < 310_000);
  assert.equal(stats.calls + stats.meta, 2);
  stats.verified = 1000;
  console.log('MEASUREMENTS ' + JSON.stringify(stats));
} finally {
  handle?.stop();
  Object.assign(globalThis, { setTimeout: originalTimer, setInterval: originalInterval, clearTimeout: originalClear });
  await close();
}
