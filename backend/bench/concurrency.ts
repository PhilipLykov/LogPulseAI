// Run from backend: node --import tsx bench/concurrency.ts > ../../concurrency.json
// Offline deterministic schedule replay, not a measurement of provider throughput.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import type { Knex } from 'knex';
import { claimAnalysisJob, type AnalysisJob } from '../src/modules/pipeline/analysisQueue.js';
import { up } from '../src/db/migrations/036_analysis_queue.js';
import { up as addDeferral } from '../src/db/migrations/038_analysis_deferral.js';
import { up as indexBusy } from '../src/db/migrations/037_active_leases.js';

type Source = [number, number, number, number | null, unknown];
type Item = { id: string; sid: number; end: number; opened: number; finished: number | null };
type Result = Item & { done: number; historyOnly: boolean };
const cutoff = '2026-12-19T11:32:00Z';
const epoch = Date.parse(cutoff);
const hour = 3_600_000, start = -24 * hour;
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n + 1).padStart(12, '0');
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const fixture = readFileSync(new URL('./windows.json.gz', import.meta.url));
const fixtureHash = sha(fixture);
assert.equal(fixtureHash, 'a79b6902477680dc7b5bca795a4a08cc6ebe93b52cef29006526ecc8e6c74a2a');
const records: Item[] = (JSON.parse(gunzipSync(fixture).toString()) as Source[])
  .map(([sid, end, opened, finished], i) => ({ id: uuid(i), sid, end, opened, finished }));
for (const row of records) {
  assert.ok(row.end <= row.opened);
  assert.ok(row.finished === null || row.opened <= row.finished);
}
const visible = records.filter(r => r.opened <= 0);
const completedBeforeStart = visible.filter(r => r.finished !== null && r.finished < start);
const eligible = visible.filter(r => r.finished === null || r.finished >= start);
const old = eligible.filter(r => r.opened < start);
const fresh = eligible.filter(r => r.opened >= start);
const actual = eligible.filter(r => r.finished !== null && r.finished <= 0)
  .map(row => ({ ...row, done: row.finished!, historyOnly: row.opened < start }))
  .sort((a, b) => a.done - b.done);
const slots = actual.map(row => row.done);
assert.equal(slots.length, 1030);
assert.equal(new Set(slots).size, slots.length);
assert.equal(eligible.length, 13753);
assert.equal(fresh.length, 2832);
// A window already older than one hour on arrival cannot meet an hour-from-end SLO.
// An on-time arrival must also have a subsequent observed slot before its deadline.
const lateAtCreation = fresh.filter(r => r.opened - r.end > hour).length;
const attainable = fresh.filter(r => slots.some(t => t >= r.opened && t <= r.end + hour)).length;
assert.equal(lateAtCreation, 1867);
assert.equal(attainable, 948);
const idMap = new Map(eligible.map(row => [row.id, row]));
const percent = (value: number, denominator: number) =>
  denominator ? +(value * 100 / denominator).toFixed(2) : null;
function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (p: number) => values.length ? +(values[Math.ceil(values.length * p) - 1] / 60_000).toFixed(2) : null;
  return { p50: at(0.5), p95: at(0.95) };
}
function latency(completed: Result[]) {
  return {
    completed: completed.length,
    withinHourOfEnd: completed.filter(r => r.done - r.end <= hour).length,
    ageAtCompletionMins: distribution(completed.map(r => r.done - r.end)),
    waitAfterCreationMins: distribution(completed.map(r => r.done - r.opened)),
  };
}
function cohort(input: Item[], completed: Result[]) {
  const ids = new Set(completed.map(r => r.id));
  const remaining = input.filter(r => !ids.has(r.id));
  assert.equal(input.length, completed.length + remaining.length);
  const metrics = latency(completed);
  return {
    available: input.length, ...metrics,
    coveragePct: percent(completed.length, input.length),
    withinHourOfEndPctOfInput: percent(metrics.withinHourOfEnd, input.length),
    pendingAtCutoff: remaining.length,
    pendingWaitMinsAtCutoff: distribution(remaining.map(r => -r.opened)),
    pendingOverOneHourSinceCreation: remaining.filter(r => -r.opened > hour).length,
  };
}
function summarize(results: Result[]) {
  const arrivals = results.filter(r => r.opened >= start);
  const backlog = results.filter(r => r.opened < start);
  const bySystem = [...new Set(eligible.map(r => r.sid))].sort((a, b) => a - b).map(system => {
    const incoming = fresh.filter(r => r.sid === system).length;
    const current = arrivals.filter(r => r.sid === system).length;
    const prior = backlog.filter(r => r.sid === system).length;
    return { system, incoming, current, prior, pendingNew: incoming - current, completed: current + prior };
  });
  return {
    all: latency(results),
    createdDuring24h: cohort(fresh, arrivals),
    pendingAtStart: cohort(old, backlog),
    remainingAll: eligible.length - results.length,
    backlogGrowth: fresh.length - results.length,
    bySystem,
  };
}

// Keep the real SQL, using one local PGlite session. Clock substitutions make
// the replay deterministic. For within-slot fairness use the order of claims
// at microsecond precision; eligibility time is identical across all workers.
const pg = new PGlite();
let now = start;
let withinSlot = 0;
const clock = () => 'to_timestamp(' + (epoch + now) / 1000 + '::double precision)';
const db = {
  async raw(text: string, values?: unknown[]) {
    const claimed = '(' + clock() + " + interval '" + withinSlot + " microseconds')";
    const timed = text.replaceAll('clock_timestamp()', claimed).replaceAll('now()', clock());
    if (!values) return pg.exec(timed);
    let pos = 0;
    const sql = timed.replace(/\?/g, () => '$' + ++pos);
    assert.equal(pos, values.length);
    return pg.query(sql, values);
  },
} as unknown as Knex;

async function prepare() {
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems,to_ts timestamptz,trigger text);
    CREATE INDEX ON windows(system_id,to_ts DESC);
    CREATE TABLE meta_results(window_id uuid PRIMARY KEY);
    CREATE TEMP TABLE input(id uuid,sid uuid,ended timestamptz,opened timestamptz,finished timestamptz);
  `);
  const input = visible.map(row => [row.id, uuid(row.sid), epoch + row.end,
    epoch + row.opened, row.finished === null ? null : epoch + row.finished]);
  await pg.query(`INSERT INTO input SELECT (v->>0)::uuid,(v->>1)::uuid,to_timestamp((v->>2)::bigint/1000.0),
      to_timestamp((v->>3)::bigint/1000.0),to_timestamp((v->>4)::bigint/1000.0)
      FROM jsonb_array_elements($1::jsonb) v`, [JSON.stringify(input)]);
  await pg.exec(`
    INSERT INTO monitored_systems SELECT DISTINCT sid FROM input;
    INSERT INTO windows SELECT id,sid,ended,'time' FROM input;
    INSERT INTO meta_results SELECT id FROM input WHERE finished < ${clock()};
  `);
  await up(db);
  await addDeferral(db);
  await indexBusy(db);
  await pg.exec(`
    UPDATE analysis_jobs j SET historical=(i.opened < ${clock()}), available_at=i.opened
      FROM input i WHERE i.id=j.window_id;
    CREATE TEMP TABLE initial_jobs AS SELECT * FROM analysis_jobs;
    CREATE TEMP TABLE initial_meta AS SELECT * FROM meta_results;
  `);
  const check = (await pg.query<{ held: number; pending: number }>(
    'SELECT count(*) FILTER (WHERE held)::int AS held, count(*)::int AS pending FROM initial_jobs'
  )).rows[0];
  assert.equal(check.pending, eligible.length);
  assert.equal(check.held, 0);
}

async function simulate(workers: number, attainableLimit = attainable) {
  await pg.exec(`
    TRUNCATE analysis_jobs,analysis_turns,meta_results;
    INSERT INTO analysis_jobs SELECT * FROM initial_jobs;
    INSERT INTO meta_results SELECT * FROM initial_meta;
    ANALYZE;`);
  const processed = new Set<string>();
  const results: Result[] = [];
  let noRecentFallbacks = 0;
  for (const slot of slots) {
    now = slot;
    const busy: string[] = [];
    const claims: AnalysisJob[] = [];
    for (withinSlot = 0; withinSlot < workers; withinSlot++) {
      const recent = results.length % 4 !== 3;
      let job = await claimAnalysisJob(db, recent);
      if (!job && recent) {
        noRecentFallbacks++;
        job = await claimAnalysisJob(db, false);
      }
      if (!job) break;
      assert.ok(!busy.includes(job.system_id), 'same system admitted twice in one slot');
      assert.ok(!processed.has(job.window_id), 'repeated window');
      const row = idMap.get(job.window_id);
      assert.ok(row && row.opened <= now && row.end <= now, 'future or already completed window');
      assert.equal(job.system_id, uuid(row.sid));
      if (row.opened < start) assert.ok(job.historical);
      busy.push(job.system_id);
      processed.add(job.window_id);
      results.push({ ...row, done: now, historyOnly: job.historical });
      claims.push(job);
    }
    // Publish only after every worker has claimed. No other task can observe
    // same-slot outcomes when assessing historical status.
    for (const job of claims) {
      const result = await pg.query(`
        WITH d AS (DELETE FROM analysis_jobs WHERE window_id=$1 AND lease_id=$2 RETURNING window_id)
        INSERT INTO meta_results SELECT window_id FROM d RETURNING window_id`, [job.window_id, job.lease_id]);
      assert.equal(result.rows.length, 1);
    }
  }
  const remaining = (await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM analysis_jobs')).rows[0].n;
  assert.equal(remaining + processed.size, eligible.length);
  const capacity = slots.length * workers;
  const withinHour = results.filter(r => r.opened >= start && r.done - r.end <= hour).length;
  assert.ok(withinHour <= attainableLimit);
  return {
    workers, capacity, withinHourPctOfAttainable: percent(withinHour, attainableLimit), unusedSlots: capacity - results.length, noRecentFallbacks,
    theoreticalDeficitAgainstArrivals: Math.max(0, fresh.length - capacity),
    historyOnly: results.filter(r => r.historyOnly).length,
    createdDuring24hButAlreadySuperseded: results.filter(r => r.opened >= start && r.historyOnly).length,
    digest: sha(JSON.stringify(results.map(r => [r.id, r.done, r.historyOnly]))),
    ...summarize(results),
  };
}

try {
  await prepare();
  const scenarios: Awaited<ReturnType<typeof simulate>>[] = [];
  for (const workers of [1, 2, 3, 4]) scenarios.push(await simulate(workers));
  const first = scenarios[0];
  // Independent cross-check versus the established one-worker bench/windows.ts run.
  assert.deepEqual(first.all, {
    completed: 1030, withinHourOfEnd: 759,
    ageAtCompletionMins: { p50: 48.23, p95: 10683.05 },
    waitAfterCreationMins: { p50: 4.71, p95: 10638.75 },
  });
  assert.equal(first.createdDuring24h.completed, 761);
  assert.equal(first.historyOnly, 269);
  assert.deepEqual(first.bySystem.map(r => r.completed), [94,94,91,86,95,93,13,95,1,94,94,95,85]);
  const originalFresh = fresh.map(r => ({ ...r }));
  const actualObserved = summarize(actual);
  // Counterfactual minute scanner. Preserve cohort membership for intervals
  // ending before the start, when the new timer was not active.
  const revised = fresh.filter(r => r.end >= start);
  for (const row of revised) row.opened = Math.ceil(row.end / 60_000) * 60_000;
  await pg.query(`UPDATE initial_jobs j SET available_at=to_timestamp((v->>1)::bigint/1000.0)
    FROM jsonb_array_elements($1::jsonb) v WHERE j.window_id=(v->>0)::uuid`,
    [JSON.stringify(revised.map(r => [r.id,epoch+r.opened]))]);
  const timely = fresh.filter(r => slots.some(t => t >= r.opened && t <= r.end + hour)).length;
  const minuteScanner = {
    assumption: 'Same arrivals and completion slots. Only intervals ending during the day are indexed at the next UTC minute. Assumes events already arrived and were scored. No measurement of actual scan time or provider speed.',
    revisedWindows: revised.length,
    attainableWithinHourOfEnd: timely,
    scenarios: [] as typeof scenarios,
  };
  for (const workers of [1,2,3,4]) minuteScanner.scenarios.push(await simulate(workers,timely));
  console.log(JSON.stringify({
    cutoff, fixtureHash, node: process.version,
    selectorSha256: sha(readFileSync(new URL('../src/modules/pipeline/analysisQueue.ts', import.meta.url), 'utf8').replaceAll('\r\n','\n')),
    records: records.length, excludedFuture: records.length - visible.length,
    completedBeforeStart: completedBeforeStart.length, backlogAtStart: old.length,
    arrivals: fresh.length, arrivalsEndingBeforeStart: fresh.filter(r => r.end < start).length,
    arrivalsAfterLastSlot: originalFresh.filter(r => r.opened > slots.at(-1)!).length,
    creationBottleneck: {
      endToCreationMins: distribution(originalFresh.map(r => r.opened - r.end)),
      lateAtCreation, noSlotInTimeAfterOnTimeCreation: fresh.length - lateAtCreation - attainable,
      attainableWithinHourOfEnd: attainable, attainablePctOfArrivals: percent(attainable, fresh.length),
    },
    observedSlots: slots.length, capacityMultipleToMatchArrivals: +(fresh.length / slots.length).toFixed(3),
    singleWorkerReference: 'PASS: bench/windows.ts counts, age and wait quantiles, history-only flags and completed counts for all 13 systems.',
    assumptions: {
      schedule: 'Exact observed 24h completion times, repeated per worker. All windows ready at creation. Independent systems only in each slot. Every fourth global claim allows backlog, with all-age fallback. No use of future scores or later completion times for selection.',
      quota: 'Optimistic capacity scenario. Requires proportional provider concurrency and request/token budget. If total capacity remains 1,030 windows/day, at least 1,802 arrivals/day cannot fit before any legacy work. No inference, API, network, provider delay, cycle limit, pause or cost modeled.',
      metrics: 'Nearest-rank p50/p95 minutes for completed jobs only. Pending wait at cutoff is censored. Age starts at window end, waiting starts at creation. Creation cohort and queue historical flag differ. Positive backlogGrowth means growth, negative means net drainage.',
    },
    actual: actualObserved, scenarios, minuteScanner,
  }, null, 2));
} finally {
  await pg.close();
}
