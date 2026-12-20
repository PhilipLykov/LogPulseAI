// Run from backend after npm run build. No model calls or raw data export.
import { label } from './shadow/truth.mjs';
import { calibratedOutcome } from '../dist/modules/pipeline/outcomePolicy.js';
import { CRITERIA } from '../dist/types/index.js';
import { getDb, closeDb } from '../dist/db/index.js';

const stop = Date.parse(process.argv[2] ?? '');
if (!Number.isFinite(stop)) throw Error('Supply an ISO-8601 UTC end time for the previous 24 h');
const db = getDb();
const report = { segments: [], totals: {} };

async function candidates(start, end) {
  return db.transaction(async t => {
    await t.raw('SET TRANSACTION READ ONLY');
    await t.raw("SET LOCAL statement_timeout=7000");
    await t.raw("SET LOCAL lock_timeout=400");
    await t.raw("SET LOCAL max_parallel_workers_per_gather=0");
    const { rows } = await t.raw(`
      WITH candidates AS MATERIALIZED (
        SELECT id, severity, program, service, message, scored_at FROM events
        WHERE timestamp >= ? AND timestamp < ? AND acknowledged_at IS NULL AND (
          message LIKE '%Failed with result %' OR message LIKE '%Failed to start %'
          OR message LIKE '%Main process exited,%' OR message LIKE '%Gateway request failed%'
          OR message LIKE '%PSECURE_VIOLATION:%' OR message LIKE '%Deactivated successfully.%'
          OR message ILIKE '%Telegram cannot read or write its notification queue%'
          OR message LIKE '%Kernel panic - not syncing%' OR message LIKE '%Out of memory: Killed process%')
        LIMIT 30001
      )
      SELECT e.*, v.scores FROM candidates e LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(criterion_id,score) scores FROM event_scores s
        WHERE s.event_id=e.id::text AND s.score_type='event'
      ) v ON TRUE`, [start, end]);
    if (rows.length > 30000) throw Object.assign(Error('Segment too large'), { code: 'oversize' });
    return rows;
  });
}

function observe(row) {
  let ref = label(row);
  if (!ref.level && /^Gateway request failed http_status=5[0-9]{2} method=[A-Z]+ path=\S+ reason=Internal failure detail suppressed\.$/.test(row.message)) {
    ref = { criterion: 'operational_risk', reason: 'gateway_flat_5xx', level: 'error' };
  }
  if (!ref.level) return false;
  const r = report.totals[ref.reason] ??= {
    n: 0, pending: 0, before: 0, after: 0, worse: 0, orig80: 0, next80: 0,
    origPrediction: 0, nextPrediction: 0, rawMatch: 0,
  };
  r.n++;
  const expectedLevels = ref.level === 'normal' ? ['info', 'debug', 'notice', 'normal'] : [ref.level];
  if (expectedLevels.includes(row.severity)) r.rawMatch++;
  if (!row.scored_at) { r.pending++; return true; }
  const before = Object.fromEntries(CRITERIA.map(c => [c.slug, Number(row.scores?.[c.id] ?? 0)]));
  const after = calibratedOutcome(row.message, before);
  const target = v => ref.level === 'normal'
    ? Math.max(...Object.values(v)) === 0
    : v[ref.criterion] > Math.max(0, ...Object.entries(v).filter(([k]) => k !== ref.criterion).map(([,s]) => s));
  if (target(before)) r.before++;
  if (target(after)) r.after++;
  if (target(before) && !target(after)) r.worse++;
  if (Math.max(...Object.values(before)) >= 0.8) r.orig80++;
  if (Math.max(...Object.values(after)) >= 0.8) r.next80++;
  if (before.failure_prediction >= 0.6) r.origPrediction++;
  if (after.failure_prediction >= 0.6) r.nextPrediction++;
  return true;
}

try {
  for (let segment = 0; segment < 12; segment++) {
    const start = new Date(stop - (12 - segment) * 7200000).toISOString();
    const end = new Date(stop - (11 - segment) * 7200000).toISOString();
    let rows;
    try {
      rows = await candidates(start, end);
    } catch (err) {
      report.segments.push({ start, end, err: err.code ?? 'query_failed' });
      process.exitCode = 2;
      continue;
    }
    let skipped = 0;
    for (const row of rows) if (!observe(row)) skipped++;
    report.segments.push({ start, end, n: rows.length, skipped });
    await new Promise(resolve => setTimeout(resolve, 260));
  }
  console.log(JSON.stringify(report));
} finally {
  await closeDb();
}
