// Old dist: node bench/http-access.mjs --baseline
// New dist: node bench/http-access.mjs
// Only the private PostgreSQL 16 harness is used. Both arms have a real
// scoring job and a synthetic provider. No remote calls or persisted files.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { temporaryDatabase } from './pg16.mjs';
import { runPerEventScoringJob } from '../dist/modules/pipeline/scoringJob.js';
import { buildScoringPrompt } from '../dist/modules/llm/adapter.js';
import { invalidateAiConfigCache } from '../dist/modules/llm/aiConfig.js';
import { estimateCost } from '../dist/modules/llm/pricing.js';

const baseline = process.argv.includes('--baseline');
process.env.LOGPULSE_SCORE_MODE = 'guarded';
const prompt = buildScoringPrompt();
const model = 'gpt-6-luna';
const session = process.argv.includes('--session');
const regular = session
  ? 'POST /api/v1/cameras/lab-1/session HTTP/1.1" 201 402 "https://edge.test:8443/" "Mozilla/5.0 (X11)"'
  : 'GET / HTTP/1.1" 200 45 "-" "Wget"';
// Each exceptional response must retain its own template and score. Keep
// severity identical to ensure it cannot be the reason for separation.
const cases = new Map(session ? [
  [regular, [5, 0.125]],
  [regular.replace('201', '503'), [6, 0.875]],
  [regular.replace('201', '403'), [1, 0.75]],
  [regular.replace('POST', 'DELETE'), [4, 0.625]],
  [regular.replace('lab-1', 'lab-2'), [1, 0.5]],
  [regular.replace('Mozilla', 'test'), [4, 0.375]],
] : [
  [regular, [5, 0.125]],
  [regular.replace('200', '503'), [6, 0.875]],
  [regular.replace('200', '403'), [1, 0.75]],
  [regular.replace('GET', 'POST'), [4, 0.625]],
  [regular.replace('GET / ', 'GET /status '), [1, 0.5]],
  [regular.replace('Wget', 'monitor'), [4, 0.375]],
]);
const criteria = ['it_security', 'performance_degradation', 'failure_prediction',
  'anomaly', 'compliance_audit', 'operational_risk'];
const hour = 3600_000;
const now = Date.now();
const sampleHour = Date.parse('2026-12-20T04:00:00Z');
// Stay inside the real seven-day selection period when replayed later.
const epoch = now >= sampleHour + 65 * 60_000 && now < sampleHour + 6 * 24 * hour
  ? sampleHour : Math.floor((now - 65 * 60_000) / hour) * hour;
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
function message(timestamp, outcome) {
  const iso = timestamp.toISOString();
  const date = iso.slice(8, 10) + '/' + months[timestamp.getUTCMonth()] + '/' + iso.slice(0, 4);
  return (session ? '192.168.2.7' : '127.0.0.1') + ' - - [' + date + ':' + iso.slice(11, 19) + ' +0000] "' + outcome;
}
const fixture = Array.from({ length: 13 }, (_, page) => {
  const at = seconds => new Date(epoch + page * 300_000 + seconds * 1000);
  const rows = Array.from({ length: 15 }, (_, i) => [at(1 + 20 * i), regular]);
  if (page === 6) {
    [...cases.keys()].slice(1).forEach((outcome, i) => rows.push([at(2 + 20 * i), outcome]));
  }
  return rows.map(([timestamp, outcome]) => ({ timestamp, outcome, message: message(timestamp, outcome) }));
});
const arrivals = fixture.flat().sort((a, b) => a.timestamp - b.timestamp);
const byMessage = new Map(arrivals.map(row => [row.message, row.outcome]));
assert.equal(byMessage.size, arrivals.length);

async function run(db, control) {
  // Supplying the built-in prompt explicitly gives the conservative custom
  // prompt path. Verify that the provider actually receives identical text.
  if (control) {
    await db('app_config').insert({ key: 'scoring_system_prompt', value: JSON.stringify(prompt) })
      .onConflict('key').merge();
  } else {
    await db('app_config').where({ key: 'scoring_system_prompt' }).del();
  }
  invalidateAiConfigCache();
  const system_id = randomUUID(), log_source_id = randomUUID();
  await db('monitored_systems').insert({ id: system_id, name: control ? 'control' : 'standard',
    event_source: 'postgresql', description: '' });
  await db('log_sources').insert({ id: log_source_id, system_id, label: 'local', selector: '{}' });
  const calls = [], passes = [], ids = new Map();
  async function pass(label, expected) {
    const before = calls.length;
    // Fresh adapter on every invocation. Only the database holds scored templates.
    const adapter = {
      async scoreEvents(batch, _description, _sources, options) {
        assert.equal(options.systemPrompt, prompt);
        const scores = batch.map(event => {
          const outcome = byMessage.get(event.message.replace(/^\[source=local\] /, ''));
          assert.ok(outcome, 'unexpected model input');
          const [criterion, value] = cases.get(outcome);
          return Object.fromEntries(criteria.map((slug, i) => [slug, i + 1 === criterion ? value : 0]));
        });
        // Fixed mock overhead plus a per-representative component, not measured tokens.
        const usage = { model, token_input: 800 + 60 * batch.length, token_output: 20 * batch.length,
          token_cached: 0, request_count: 1 };
        calls.push({ size: batch.length, usage });
        return { scores, usage };
      },
    };
    const started = performance.now();
    const result = await runPerEventScoringJob(db, adapter, { systemId: system_id, maxChunks: 1, chunkSize: 2000 });
    const ms = Math.round((performance.now() - started) * 10) / 10;
    assert.equal(result.errors, 0, label);
    assert.equal(result.llmPaused, false, label);
    assert.equal(result.scored, expected, label);
    passes.push({ label, ms, scored: result.scored, requests: calls.length - before,
      representatives: calls.slice(before).reduce((n, call) => n + call.size, 0) });
  }
  for (const [page, rows] of fixture.entries()) {
    await db('events').insert(rows.map(({ timestamp, message }) => {
      const id = randomUUID();
      ids.set(message, id);
      return { id, system_id, log_source_id, timestamp, received_at: new Date(timestamp.getTime() + 3000),
        message, severity: 'info',
        host: 'web-1', source_ip: '192.0.2.10', program: 'nginx', service: 'nginx',
        facility: 'local6', connector_id: null,
        normalized_hash: createHash('sha256').update(system_id + message).digest('hex') };
    }));
    await pass(page, rows.length);
  }
  const scores = async () => (await db.raw(`
    SELECT e.id, e.message, e.timestamp, e.template_id, e.scored_at, s.criterion_id, s.score
    FROM events e LEFT JOIN event_scores s ON s.event_id=e.id::text AND s.score_type='event'
    WHERE e.system_id=? ORDER BY e.timestamp,s.criterion_id`, [system_id])).rows;
  const published = await scores();
  invalidateAiConfigCache();
  await pass('rerun', 0);
  assert.equal(passes.at(-1).requests, 0);
  assert.deepEqual(await scores(), published, 'rerun rewrote published events');
  assert.equal(published.length, arrivals.length);
  const grouped = !control && !baseline;
  const templates = new Map();
  const values = published.map((row, i) => {
    const { message, timestamp, outcome } = arrivals[i];
    assert.equal(row.id, ids.get(message));
    assert.equal(row.message, message);
    assert.deepEqual(row.timestamp, timestamp);
    assert.ok(row.scored_at && row.template_id);
    assert.deepEqual([row.criterion_id, Number(row.score)], cases.get(outcome));
    const key = grouped && outcome === regular ? Math.floor(timestamp.getTime() / hour) : message;
    if (templates.has(key)) assert.equal(templates.get(key), row.template_id, 'same-hour cache miss');
    templates.set(key, row.template_id);
    return [message, row.criterion_id, row.score];
  });
  assert.equal(new Set(templates.values()).size, templates.size, 'distinct outcomes or hours collapsed');
  const counts = (await db.raw(`
    SELECT m.occurrence_count, m.score_count, count(e.id)::int AS linked
    FROM message_templates m LEFT JOIN events e ON e.template_id=m.id AND e.system_id=m.system_id
    WHERE m.system_id=? GROUP BY m.id`, [system_id])).rows;
  assert.equal(counts.length, templates.size);
  for (const row of counts) {
    assert.equal(row.occurrence_count, row.linked);
    assert.equal(row.score_count, 1);
  }
  const ledger = await db('llm_usage').where({ system_id, run_type: 'per_event' }).orderBy('created_at');
  assert.equal(ledger.length, calls.length);
  const sum = key => ledger.reduce((n, row) => n + Number(row[key]), 0);
  for (const [i, { usage }] of calls.entries()) {
    for (const key of ['model', 'token_input', 'token_output', 'request_count']) assert.equal(ledger[i][key], usage[key]);
    const price = estimateCost(usage.token_input, usage.token_output, model, 0, true);
    assert.ok(price > 0 && Math.abs(Number(ledger[i].cost_estimate) - price) <= 0.0000005);
  }
  assert.deepEqual(passes.slice(0, -1).map(p => p.representatives),
    fixture.map((rows, i) => grouped ? (i === 6 ? cases.size - 1 : i === 0 || i === 12 ? 1 : 0) : rows.length));
  return { values, results: {
    events: values.length, templates: templates.size, repeatedGroupSizes: counts.filter(r => r.linked > 1)
      .map(r => r.linked).sort((a, b) => b - a),
    representatives: calls.reduce((n, c) => n + c.size, 0), requests: sum('request_count'),
    ledgerEvents: sum('event_count'), input: sum('token_input'), output: sum('token_output'),
    simulatedUsd: Number(sum('cost_estimate').toFixed(6)),
    scoringMs: Math.round(passes.slice(0, -1).reduce((n, p) => n + p.ms, 0)), rerun: passes.at(-1),
  } };
}

const { db, version, close } = await temporaryDatabase();
try {
  const stage = name => ({ directory: fileURLToPath(new URL('../dist/db/' + name + '/', import.meta.url)),
    loadExtensions: ['.js'] });
  await db.migrate.latest(stage('migrations'));
  await db.seed.run(stage('seeds'));
  await db('app_config').insert({ key: 'token_optimization', value: JSON.stringify({
    score_cache_enabled: true, score_cache_ttl_minutes: 360, severity_filter_enabled: false, scoring_batch_size: 20,
  }) }).onConflict('key').merge();
  const a = await run(db, true);
  const b = await run(db, false);
  assert.deepEqual(a.values, b.values);
  if (!baseline) assert.ok(b.results.simulatedUsd < a.results.simulatedUsd);
  console.log('MEASUREMENTS ' + JSON.stringify({ version, baseline, session, model, start: arrivals[0].timestamp,
    pages: fixture.length, identicalScores: a.values.length, rareOutcomes: cases.size - 1,
    explicitDefault: a.results, standard: b.results }));
} finally {
  await close();
}
