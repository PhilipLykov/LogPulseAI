// After building backend, run: node bench/idle-score.mjs
// Only the disposable pg16.mjs database and an in-process scoring stub are used.
// Insert arrivals a minute at a time. Synthetic delays count scheduling wait
// only. Job durations are measured separately, without changing either clock.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { temporaryDatabase } from './pg16.mjs';
import { runPerEventScoringJob } from '../dist/modules/pipeline/scoringJob.js';

const cached = 'steady path sample';
const unseen = 'unseen path sample';
const failed = "worker.service: Failed with result 'exit-code'.";
const stopped = 'worker.service: Deactivated successfully.';
const debug = 'diagnostic trace';
const perMinute = 1000;
const spacing = 60_000 / perMinute;
const regularAt = 150_000;
const messages = [cached, cached, cached, cached, cached, cached, failed, stopped, debug, unseen];
const usage = { model: 'gpt-6-luna', token_input: 1000, token_cached: 100, token_output: 100, request_count: 1 };

function distribution(waits) {
  const sorted = [...waits].sort((a, b) => a - b);
  const rank = p => sorted[Math.ceil(sorted.length * p) - 1] / 1000;
  return { events: waits.length, p50: rank(0.5), p95: rank(0.95), max: rank(1) };
}

async function compareArm(db, epoch, idle) {
  const system_id = randomUUID(), log_source_id = randomUUID();
  await db('monitored_systems').insert({
    id: system_id, name: idle ? 'with-idle' : 'baseline', description: '', event_source: 'postgresql',
  });
  await db('log_sources').insert({ id: log_source_id, system_id, label: 'local', selector: '{}' });

  function event(index) {
    const id = randomUUID();
    const timestamp = new Date(epoch + index * spacing);
    const message = index < 0 ? cached : messages[index % messages.length];
    const severity = message === failed ? 'error' : message === stopped ? 'info' : message === debug ? 'debug' : 'warning';
    return { id, system_id, log_source_id, timestamp, received_at: timestamp, message, severity,
      host: 'sensor', program: 'worker', normalized_hash: id };
  }

  const requests = [];
  const adapter = {
    async scoreEvents(batch) {
      const names = batch.map(e => e.message.replace(/^\[source=local\] /, ''));
      requests.push(names);
      const scores = names.map(message => ({
        it_security: message === cached ? 0.25 : 0.5, performance_degradation: 0, failure_prediction: 0,
        anomaly: 0, compliance_audit: 0, operational_risk: 0,
      }));
      return { scores, usage };
    },
  };
  const passes = [];
  async function pass(kind, expectedScored) {
    const options = kind === 'idle' ? { localOnly: true } : { prioritizeLive: true, passMs: 90_000 };
    const before = requests.length;
    const started = performance.now();
    const result = await runPerEventScoringJob(db, adapter, { ...options, maxChunks: 1, chunkSize: 2000 });
    passes.push({ kind, durationMs: Math.round(performance.now() - started),
      scored: result.scored, requests: requests.length - before });
    assert.equal(result.errors, 0, kind);
    assert.equal(result.llmPaused, false, kind);
    assert.equal(result.scored, expectedScored, kind);
    if (kind === 'idle') assert.equal(requests.length, before, 'unexpected idle request');
  }

  // Prime the real template cache through the same scoring path in both arms.
  await db('events').insert(event(-1));
  await pass('warmup', 1);
  assert.deepEqual(requests, [[cached]]);
  const firstDone = new Map();
  const stream = () => db('events').where({ system_id }).where('received_at', '>=', new Date(epoch))
    .orderBy('received_at');
  async function observe(at, expectedRows) {
    const rows = await stream().select('received_at', 'scored_at', 'message', 'template_id');
    assert.equal(rows.length, expectedRows);
    for (const [i, row] of rows.entries()) {
      assert.equal(row.received_at.getTime(), epoch + i * spacing);
      assert.equal(row.message, messages[i % messages.length]);
      const expected = at === regularAt || (idle && row.message !== unseen);
      assert.equal(row.scored_at !== null, expected, 'unexpected publication at index ' + i);
      // A pending cache miss should already be linked, so the next idle scan
      // can skip it while a regular pass remains able to fetch it.
      assert.equal(row.template_id !== null, idle || at === regularAt, 'template link at index ' + i);
      if (row.scored_at && !firstDone.has(i)) firstDone.set(i, at);
    }
  }

  for (let minute = 0; minute < 2; minute++) {
    await db('events').insert(Array.from({ length: perMinute }, (_, i) => event(minute * perMinute + i)));
    if (idle) await pass('idle', 900);
    await observe((minute + 1) * 60_000, (minute + 1) * perMinute);
  }
  await pass('regular', idle ? 200 : 2000);
  await observe(regularAt, 2000);
  await pass('repeat', 0);
  assert.deepEqual(requests, [[cached], [unseen]]);

  const scores = (await db.raw(`
    SELECT e.message, s.criterion_id, s.score
    FROM events e LEFT JOIN event_scores s ON s.event_id=e.id::text AND s.score_type='event'
    WHERE e.system_id=? AND e.received_at>=? ORDER BY e.received_at, s.criterion_id
  `, [system_id, new Date(epoch)])).rows;
  // These fixtures each have at most one nonzero criterion. Zero results
  // require a published marker (checked above) and no stored score rows.
  assert.equal(scores.length, 2000);
  const delays = [], providerDelays = [], localDelays = [];
  for (const [i, row] of scores.entries()) {
    const expected = row.message === failed ? [6, 0.65] : row.message === cached ? [1, 0.25]
      : row.message === unseen ? [1, 0.5] : [null, null];
    assert.equal(row.criterion_id, expected[0]);
    if (expected[1] === null) assert.equal(row.score, null);
    else assert.ok(Math.abs(Number(row.score) - expected[1]) < 1e-6);
    const wait = firstDone.get(i) - i * spacing;
    assert.ok(wait >= 0);
    delays.push(wait);
    (row.message === unseen ? providerDelays : localDelays).push(wait);
  }

  const counts = (await db.raw(`
    SELECT m.template_text, m.occurrence_count, m.score_count, count(e.id)::int AS linked
    FROM message_templates m LEFT JOIN events e ON e.template_id=m.id AND e.system_id=m.system_id
    WHERE m.system_id=? GROUP BY m.id ORDER BY m.template_text
  `, [system_id])).rows;
  for (const row of counts) {
    assert.equal(row.occurrence_count, row.linked, row.template_text);
    assert.equal(row.score_count, [cached, unseen].includes(row.template_text) ? 1 : 0, row.template_text);
  }
  assert.deepEqual(counts.map(row => row.linked).sort((a,b) => a-b), [200, 200, 200, 200, 1201]);
  const ledger = await db('llm_usage').where({ system_id, run_type: 'per_event' })
    .select('event_count', 'model', 'token_input', 'token_output', 'request_count', 'cost_estimate')
    .orderBy('event_count');
  assert.deepEqual(ledger.map(row => row.event_count), [1, 200]);
  for (const row of ledger) {
    for (const key of ['model', 'token_input', 'token_output', 'request_count']) assert.equal(row[key], usage[key]);
    assert.ok(Number(row.cost_estimate) > 0);
  }
  return { scores, counts, ledger, passes, simulatedWaitSec: {
    all: distribution(delays), localEligible: distribution(localDelays), provider: distribution(providerDelays),
  } };
}

const { db, version, close } = await temporaryDatabase();
try {
  for (const stage of ['migrations', 'seeds']) {
    const directory = fileURLToPath(new URL('../dist/db/' + stage + '/', import.meta.url));
    const cfg = { directory, loadExtensions: ['.js'] };
    if (stage === 'migrations') await db.migrate.latest(cfg);
    else await db.seed.run(cfg);
  }
  await db('app_config').insert({ key: 'token_optimization', value: JSON.stringify({
    severity_filter_enabled: true, severity_skip_levels: ['debug'], severity_default_score: 0,
    score_cache_enabled: true, score_cache_ttl_minutes: 360, scoring_batch_size: 20,
  }) }).onConflict('key').merge();
  const epoch = Date.now() - 240_000;
  const baseline = await compareArm(db, epoch, false);
  const candidate = await compareArm(db, epoch, true);
  for (const key of ['scores', 'counts', 'ledger']) assert.deepEqual(candidate[key], baseline[key], key);
  assert.deepEqual(candidate.simulatedWaitSec.provider, baseline.simulatedWaitSec.provider);
  assert.ok(candidate.simulatedWaitSec.all.p95 < baseline.simulatedWaitSec.all.p95);
  const results = arm => ({ simulatedWaitSec: arm.simulatedWaitSec, passes: arm.passes });
  console.log('MEASUREMENTS ' + JSON.stringify({
    version, perMinute, idleAtSec: [60, 120], regularAtSec: regularAt / 1000,
    baseline: results(baseline), candidate: results(candidate), identicalScores: baseline.scores.length,
    identicalTemplatesIncludingWarmup: baseline.counts, identicalMockUsageIncludingWarmup: baseline.ledger,
  }));
} finally {
  await close();
}
