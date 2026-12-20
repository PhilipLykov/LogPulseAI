// After building backend, run: node bench/summary-unit.mjs
// Use a private, disposable PostgreSQL 16 database. No HTTP calls or dispatchers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { temporaryDatabase } from './pg16.mjs';
import { metaAnalyzeWindow } from '../dist/modules/pipeline/metaAnalyze.js';
import { PgEventSource } from '../dist/services/PgEventSource.js';

const unit = 'job@night.service';
const failed = unit + ": Failed with result 'exit-code'.";
const finished = 'Finished ' + unit + ' - Run nightly task.';
const scores = { it_security: 0, performance_degradation: 0, failure_prediction: 0,
  anomaly: 0, compliance_audit: 0, operational_risk: 0.5 };

async function runCase(db, failures) {
  const system_id = randomUUID(), log_source_id = randomUUID();
  const window_id = randomUUID(), previous = randomUUID(), meta_result_id = randomUUID();
  const epoch = Date.now() - 600_000;
  const at = seconds => new Date(epoch + seconds * 1000);
  await db('monitored_systems').insert({ id: system_id, name: 'summary-' + failures.length, event_source: 'postgresql' });
  await db('log_sources').insert({ id: log_source_id, system_id, label: 'worker', selector: '{}' });
  await db('windows').insert([
    { id: previous, system_id, trigger: 'time', from_ts: at(-300), to_ts: at(0) },
    { id: window_id, system_id, trigger: 'time', from_ts: at(0), to_ts: at(300) },
  ]);

  // The same producer reports two distinct templates. Within each template
  // equal scores make the earliest row the SQL representative.
  const templates = [failed, finished].map(template_text => ({
    id: randomUUID(), system_id, template_text, pattern_hash: randomUUID(), occurrence_count: failures.length + 1,
  }));
  await db('message_templates').insert(templates);
  const event = (seconds, failure) => {
    const id = randomUUID(), timestamp = at(seconds);
    return { id, system_id, log_source_id, timestamp, received_at: timestamp, scored_at: timestamp,
      normalized_hash: id, host: 'worker', source_ip: '192.0.2.17', program: 'systemd',
      message: failure ? failed : finished, severity: failure ? 'error' : 'info',
      template_id: templates[failure ? 0 : 1].id };
  };
  const prior = event(-35, true);
  const events = [event(5, false), ...failures.flatMap(t => [event(t, true), event(t + 7, false)])];
  await db('events').insert([prior, ...events]);
  await db('event_scores').insert([prior, ...events].filter(e => e.message === failed).map(e => ({
    id: randomUUID(), event_id: e.id, criterion_id: 6, score_type: 'event', score: 0.65,
  })));
  await db('meta_results').insert({ id: meta_result_id, window_id: previous,
    meta_scores: JSON.stringify(scores), summary: 'Previous run failed.', findings: '[]' });
  await db('findings').insert({ id: randomUUID(), system_id, meta_result_id, severity: 'medium',
    criterion_slug: 'operational_risk', text: unit + ' failed to start.', status: 'open',
    created_at: at(-30), last_seen_at: at(-30), key_event_ids: JSON.stringify([prior.id]) });
  const lifecycle = () => db('findings').where({ system_id })
    .select('id', 'status', 'resolved_at', 'resolved_by_meta_id', 'key_event_ids');
  const before = await lifecycle();
  const evidence = await new PgEventSource(db).getWindowEvidence(system_id, at(0).toISOString(),
    at(300).toISOString(), { limit: 20, filterNormal: false, excludeAcknowledged: false });
  assert.equal(evidence.examples.length, 2);
  const success = evidence.examples.find(e => e.message === finished);
  assert.equal(success.id, events[0].id);
  assert.equal(success.count, failures.length + 1);
  assert.equal(success.lastTimestamp, events.at(-1).timestamp.toISOString());

  let requests = 0;
  const adapter = {
    async metaAnalyze(batch) {
      requests++;
      assert.equal(batch.length, 2);
      const refs = [failed, finished].map(message => batch.findIndex(row => row.message === message) + 1);
      assert.ok(refs.every(ref => ref > 0));
      // The model cites only the two visible representatives, never a raw ID.
      return {
        result: { meta_scores: { ...scores }, analysis_confidence: 0.9,
          summary: unit + ' failed and a later run finished.', key_event_refs: refs,
          findings: [], findingsFlat: [], resolvedFindingIndices: [], resolvedFindings: [],
          stillActiveFindingIndices: [], activeEvidence: [] },
        usage: { model: 'gpt-6-luna', request_count: 1, token_input: 500, token_output: 80 },
      };
    },
  };
  const run = () => metaAnalyzeWindow(db, adapter, window_id, { wMeta: 0.7 });
  assert.equal((await run()).active, events.length);
  await run(); // A repeated scheduler visit must reuse the committed result.
  assert.equal(requests, 1);
  assert.deepEqual(await db('llm_usage').where({ system_id }).select('run_type', 'request_count', 'event_count'),
    [{ run_type: 'meta', request_count: 1, event_count: events.length }]);
  assert.deepEqual(await lifecycle(), before);
  const [report] = await db('meta_results').where({ window_id });
  assert.deepEqual(report.meta_scores, scores);
  const effective = await db('effective_scores').where({ window_id }).orderBy('criterion_id');
  assert.equal(effective.length, 6);
  const expected = failures.length >= 3 ? 0.8 : 0.545;
  for (const row of effective) {
    const operations = row.criterion_id === 6;
    assert.ok(Math.abs(row.max_event_score - (operations ? 0.65 : 0)) < 1e-6);
    assert.ok(Math.abs(row.meta_score - (operations ? 0.5 : 0)) < 1e-6);
    assert.ok(Math.abs(row.effective_value - (operations ? expected : 0)) < 1e-6);
  }
  const refs = new Set(report.key_event_ids);
  assert.ok([...refs].every(id => events.some(e => e.id === id)));
  return { failures, requests, status: before[0].status, operationalRisk: effective[5].effective_value,
    representativeSec: 5, citedSeconds: events.filter(e => refs.has(e.id)).map(e => (e.timestamp - epoch) / 1000),
    citesFailure: events.some(e => e.message === failed && refs.has(e.id)),
    citesLastFailure: refs.has(events.at(-2).id), citesLaterFinish: refs.has(events.at(-1).id) };
}

process.env.LOGPULSE_SCORE_MODE = 'guarded';
const { db, version, close } = await temporaryDatabase();
try {
  for (const stage of ['migrations', 'seeds']) {
    const directory = fileURLToPath(new URL('../dist/db/' + stage + '/', import.meta.url));
    const cfg = { directory, loadExtensions: ['.js'] };
    if (stage === 'migrations') await db.migrate.latest(cfg);
    else await db.seed.run(cfg);
  }
  const cases = [];
  for (const failures of [[20], [20, 149], [20, 85, 149]]) cases.push(await runCase(db, failures));
  console.log('MEASUREMENTS ' + JSON.stringify({ version, cases }));
  for (const result of cases) {
    assert.ok(result.citesFailure, 'missing failure evidence');
    assert.ok(result.citesLaterFinish, 'missing Finished after the last failure at +' + result.failures.at(-1) + 's');
    assert.ok(result.citesLastFailure, 'missing last failure evidence');
  }
} finally {
  await close();
}
