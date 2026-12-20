// From backend: node --import tsx bench/queue-wake-index.mjs
// Only a disposable, in-memory PGlite database. No connection string or server.
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { up as queue } from '../src/db/migrations/036_analysis_queue.ts';
import { up as leases } from '../src/db/migrations/037_active_leases.ts';
import { up as deferrals } from '../src/db/migrations/038_analysis_deferral.ts';
import { nextAnalysisWake, queueStatus } from '../src/modules/pipeline/analysisQueue.ts';

const pg = new PGlite();
const db = { raw: sql => pg.query(sql) };
const migration = { raw: sql => pg.exec(sql) };
const samples = 7;

// Profile the exact production statements. Capture the plan separately because
// the functions themselves unwrap the first row and handle an empty result.
async function explain(read) {
  let plan;
  await read({ raw: async sql => {
    const res = await pg.query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + sql);
    plan = res.rows[0]['QUERY PLAN'][0];
    return { rows: [] };
  } });
  return plan;
}

function metrics(plans) {
  const median = plans.sort((a, b) => a['Execution Time'] - b['Execution Time'])[Math.floor(samples / 2)];
  const root = median.Plan;
  const path = [];
  let scan = root;
  for (;;) {
    path.push(scan['Node Type']);
    if (!scan.Plans?.length) break;
    scan = scan.Plans[0];
  }
  return {
    path, index: scan['Index Name'], scanRows: scan['Actual Rows'], heapFetches: scan['Heap Fetches'],
    sharedHits: root['Shared Hit Blocks'], sharedReads: root['Shared Read Blocks'],
    medianExecutionMs: median['Execution Time'],
  };
}

async function measure(name, expectedReady) {
  await pg.exec('ANALYZE analysis_jobs');
  const full = await queueStatus(db);
  const wake = await nextAnalysisWake(db);
  assert.equal(full.legacy_held, 100_000);
  assert.deepEqual(wake, { ready: full.ready > 0, next_due: full.next_due });
  assert.equal(wake.ready, expectedReady);
  const old = [], indexed = [];
  for (let i = 0; i < samples; i++) {
    old.push(await explain(queueStatus));
    indexed.push(await explain(nextAnalysisWake));
  }
  const after = metrics(indexed);
  assert.equal(after.index, 'analysis_jobs_due');
  assert.ok(after.scanRows <= 1);
  return {
    name, held: full.legacy_held, ready: full.ready, deferred: full.deferred, leased: full.leased,
    equal: true, before: metrics(old), after,
  };
}

try {
  // now() is fixed throughout the comparison, including expired leases.
  await pg.exec(`
    BEGIN;
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY);
    CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid NOT NULL, to_ts timestamptz NOT NULL, trigger text);
    CREATE TABLE meta_results(window_id uuid);
    INSERT INTO monitored_systems VALUES(gen_random_uuid());
    INSERT INTO windows
    SELECT gen_random_uuid(), s.id, now()-interval '8 days'-n*interval '5 minutes', 'time'
    FROM monitored_systems s CROSS JOIN generate_series(1,100000) n;
  `);
  for (const up of [queue, leases, deferrals]) await up(migration);
  const results = [await measure('only held', false)];
  await pg.exec(`
    INSERT INTO windows
    SELECT gen_random_uuid(), s.id, now()-n*interval '5 minutes', 'time'
    FROM monitored_systems s CROSS JOIN generate_series(1,64) n;
    UPDATE analysis_jobs SET available_at=now()+interval '30 seconds' WHERE NOT held;
    UPDATE analysis_jobs SET lease_id=gen_random_uuid(), available_at=now()+interval '15 seconds'
    WHERE NOT held AND to_ts=now()-interval '5 minutes';
  `);
  results.push(await measure('future lease and deferred', false));
  await pg.exec('UPDATE analysis_jobs SET available_at=now() WHERE NOT held AND lease_id IS NOT NULL');
  results.push(await measure('expired lease', true));
  await pg.exec('ROLLBACK');
  console.log('MEASUREMENTS ' + JSON.stringify({ engine: 'PGlite', samples, results }));
} finally {
  await pg.close();
}
