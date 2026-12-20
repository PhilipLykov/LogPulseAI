// node bench/dashboard-count.mjs
// In-memory PGlite only. Scaled synthetic data with the monthly layout of 018
// and the (system_id, timestamp) index.
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';

const pg = new PGlite();
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const ids = Array.from({ length: 12 }, (_, i) => uuid(i + 1));
const probe = uuid(11), empty = uuid(12), es = uuid(13);
const end = '2026-12-20T12:00:00.000Z';
const start = days => new Date(Date.parse(end) - days * 86400000).toISOString();
const samples = 5;
const queries = {
  // Current handler. Its unbounded upper end is intentionally kept as a control.
  original: 'SELECT system_id, count(id)::int AS cnt FROM events WHERE timestamp >= $1 GROUP BY system_id',
  bounded: `SELECT system_id, count(id)::int AS cnt FROM events
            WHERE timestamp >= $1 AND timestamp < $2 GROUP BY system_id`,
  grouped: `SELECT system_id, count(*)::int AS cnt FROM events
            WHERE timestamp >= $1 AND timestamp < $2 GROUP BY system_id`,
  filtered: `SELECT system_id, count(*)::int AS cnt FROM events
             WHERE timestamp >= $1 AND timestamp < $2 AND system_id=ANY($3::uuid[]) GROUP BY system_id`,
  // Pass the already loaded PG system IDs only. An ES system with local
  // remnants must still be counted using the configured source for [from,to).
  lateral: `SELECT s.system_id, n.cnt FROM unnest($3::uuid[]) AS s(system_id)
            CROSS JOIN LATERAL (
              SELECT count(*)::int AS cnt FROM events e WHERE e.system_id=s.system_id
              AND e.timestamp >= $1 AND e.timestamp < $2
            ) n`,
};
const names = Object.keys(queries);
const args = (name, days) => [start(days), end, ids].slice(0, name === 'original' ? 1 : ['filtered','lateral'].includes(name) ? 3 : 2);
async function counts(name, days) {
  const { rows } = await pg.query(queries[name], args(name, days));
  return new Map(rows.map(r => [r.system_id, r.cnt]));
}

function summary(plans) {
  const plan = plans.sort((a, b) => a['Execution Time'] - b['Execution Time'])[Math.floor(samples / 2)];
  const scans = new Set();
  let heapFetches = 0;
  function visit(node) {
    if (node['Relation Name']) scans.add(node['Node Type']);
    heapFetches += node['Heap Fetches'] ?? 0;
    for (const child of node.Plans ?? []) visit(child);
  }
  visit(plan.Plan);
  return { medianMs: plan['Execution Time'], sharedHits: plan.Plan['Shared Hit Blocks'],
    sharedReads: plan.Plan['Shared Read Blocks'], scans: [...scans], heapFetches };
}
async function measure(days, state) {
  const { rows: [visibility] } = await pg.query(`SELECT relallvisible AS visible, relpages AS pages
    FROM pg_class WHERE oid='events_dec'::regclass`);
  const results = {};
  for (const name of names) results[name] = await counts(name, days);
  for (const id of ids) {
    const expected = results.bounded.get(id) ?? 0;
    assert.equal(results.grouped.get(id) ?? 0, expected);
    assert.equal(results.filtered.get(id) ?? 0, expected);
    assert.equal(results.lateral.get(id), expected);
  }
  assert.equal(results.lateral.size, ids.length);
  assert.equal(results.lateral.get(empty), 0);
  assert.equal(results.lateral.has(es), false);
  assert.equal(results.filtered.has(es), false);
  assert.equal(results.original.get(es), 1);
  assert.equal(results.original.get(probe) - results.lateral.get(probe), 3);
  const plans = Object.fromEntries(names.map(n => [n, []]));
  for (let i = 0; i < samples; i++) {
    for (const name of [...names.slice(i), ...names.slice(0, i)]) {
      const { rows } = await pg.query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + queries[name], args(name, days));
      plans[name].push(rows[0]['QUERY PLAN'][0]);
    }
  }
  return { days, state, december: visibility, pgRows: [...results.lateral.values()].reduce((a,b) => a+b, 0),
    boundedCountsEqual: true, ...Object.fromEntries(names.map(n => [n, summary(plans[n])])) };
}

try {
  await pg.exec(`
    SET TIME ZONE 'UTC';
    CREATE TABLE events (
      id uuid NOT NULL, system_id uuid NOT NULL, timestamp timestamptz NOT NULL,
      received_at timestamptz NOT NULL, message text NOT NULL, scored_at timestamptz, acknowledged_at timestamptz,
      PRIMARY KEY (id, timestamp)
    ) PARTITION BY RANGE (timestamp);
    CREATE TABLE events_oct PARTITION OF events FOR VALUES FROM ('2026-10-01') TO ('2026-11-01');
    CREATE TABLE events_nov PARTITION OF events FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
    CREATE TABLE events_dec PARTITION OF events FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
    CREATE TABLE events_jan PARTITION OF events FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
    CREATE TABLE events_default PARTITION OF events DEFAULT;
    -- Most traffic in December, one busy system and nine smaller ones.
    INSERT INTO events
      SELECT md5(n::text)::uuid,
        ('00000000-0000-4000-8000-' || lpad((CASE WHEN n%5<3 THEN 1 ELSE 2+n%9 END)::text,12,'0'))::uuid,
        ts, ts + interval '1 second', repeat('synthetic log ', 16), ts, CASE WHEN n%17=0 THEN ts END
      FROM (SELECT n, '${end}'::timestamptz -
        CASE WHEN n<=120000 THEN n*interval '14 seconds'
             ELSE interval '20 days' + (n-120000)*interval '180 seconds' END ts
        FROM generate_series(1,144000) n) data;
    CREATE INDEX idx_events_system_ts ON events(system_id,timestamp);
    -- ACK and pending events count on the card. Both bounds are tested at microsecond precision.
    INSERT INTO events
      SELECT gen_random_uuid(), '${probe}', ts, '${end}', 'probe', NULL, '${end}'
      FROM (VALUES ('${start(7)}'::timestamptz - interval '1 microsecond'),
            ('${start(7)}'::timestamptz), ('${end}'::timestamptz - interval '1 microsecond'),
            ('${end}'::timestamptz), ('${end}'::timestamptz + interval '1 microsecond'),
            ('2027-01-02'::timestamptz)) v(ts);
    INSERT INTO events VALUES (gen_random_uuid(),'${es}','${start(0.5)}','${end}','pre-switch PG row',NULL,NULL);
  `);
  for (const name of ['events_oct', 'events_nov', 'events_dec', 'events_jan']) {
    await pg.exec('VACUUM (ANALYZE) ' + name);
  }
  await pg.exec('ANALYZE events');
  const before = await counts('lateral', 7);
  assert.equal(before.get(probe), 2);
  const results = [await measure(7, 'vacuumed')];
  // A late insert changes a past interval even when the requested bounds do not change.
  await pg.exec(`INSERT INTO events VALUES (gen_random_uuid(),'${probe}','${start(6)}',
    '${end}'::timestamptz + interval '5 seconds','late',NULL,NULL)`);
  assert.equal((await counts('lateral', 7)).get(probe), 3);
  // Simulate score updates on recent pages without refreshing the visibility map.
  await pg.exec(`UPDATE events SET scored_at=NULL WHERE timestamp>='${start(1)}' AND timestamp<'${end}'`);
  await pg.exec('ANALYZE events');
  for (const days of [1,7,90]) results.push(await measure(days, 'recent updates'));
  await pg.exec(`UPDATE events SET scored_at=NULL WHERE timestamp>='${start(7)}' AND timestamp<'${start(1)}'`);
  await pg.exec('ANALYZE events');
  results.push(await measure(7, 'seven days updated'));
  // Other installations can also have the standalone time index from 018.
  await pg.exec('CREATE INDEX idx_events_timestamp ON events(timestamp DESC)');
  await pg.exec('ANALYZE events');
  results.push(await measure(7, 'seven days updated, time index'));
  console.log('MEASUREMENTS ' + JSON.stringify({ engine: 'PGlite', samples, lateCount: [2,3], results }));
} finally {
  await pg.close();
}
