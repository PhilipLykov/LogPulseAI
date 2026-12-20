// Standalone storage comparison. No database URL or production data accepted.
// Run with node bench/delivery-storage.mjs against disposable PostgreSQL 16.
import { strict as assert } from 'node:assert';
import { performance } from 'node:perf_hooks';
import { temporaryDatabase } from './pg16.mjs';

const { db, version, close } = await temporaryDatabase();
const kinds = ['hex', 'binary'];
const rows = 60000;
const size = 100;
const measures = {};
const quantile = (values, q) => {
  const sorted = values.slice().sort((a, b) => a - b);
  return +sorted[Math.ceil(q * sorted.length) - 1].toFixed(3);
};
try {
  // Same bytes in each arm. Common fixed-width payload stands in for the
  // other event fields. Include packed zeros at all positions in driver tests.
  await db.raw(`create unlogged table fixture as
    select n, timestamptz '2026-01-01T00:00:00Z' + ((n / 30) - n % 9) * interval '1 second' as stamp,
      sha256(convert_to(n::text,'UTF8')) as digest, repeat('x',280) as msg
    from generate_series(1,${rows}) n`);
  await db.raw('create unique index fixture_n on fixture(n)');
  await db.raw('analyze fixture');
  for (const kind of kinds) {
    const binary = kind === 'binary';
    await db.raw(`create unlogged table delivery_${kind}(
      id int not null, stamp timestamptz not null, dedup ${binary ? 'bytea' : 'varchar(128)'} not null,
      msg text not null, unique(dedup,stamp))`);
    measures[kind] = { insert: [], replay: [], inserted: 0, repeated: 0 };
  }
  for (const phase of ['insert', 'replay']) {
    for (let i = 0; i < rows; i += size) {
      for (const kind of (i / size) % 2 ? kinds : [...kinds].reverse()) {
        const start = performance.now();
        const key = kind === 'binary' ? 'digest' : "encode(digest,'hex')";
        const change = await db.raw(`insert into delivery_${kind}
          select n,stamp,${key},msg from fixture where n>? and n<=? order by n
          on conflict (dedup,stamp) do nothing`, [i, i + size]);
        const sample = measures[kind];
        sample[phase].push(performance.now() - start);
        if (phase === 'insert') sample.inserted += change.rowCount;
        else sample.repeated += change.rowCount;
      }
    }
  }
  for (const kind of kinds) {
    const arm = measures[kind];
    assert.equal(arm.inserted, rows);
    assert.equal(arm.repeated, 0);
    const relation = 'delivery_' + kind;
    const stats = (await db.raw(`select round(avg(pg_column_size(dedup)),1) key_bytes,
      round(avg(pg_column_size(d)),1) row_bytes,
      pg_relation_size('${relation}')::int heap,pg_indexes_size('${relation}')::int indexes
      from ${relation} d`)).rows[0];
    for (const op of ['insert','replay']) {
      arm[op] = { p50ms:quantile(arm[op],.5), p95ms:quantile(arm[op],.95) };
    }
    Object.assign(arm,stats);
  }
  const match = await db.raw(`select count(*)::int n from delivery_hex h join delivery_binary b
    on h.id=b.id and h.stamp=b.stamp and h.msg=b.msg and h.dedup=encode(b.dedup,'hex')`);
  assert.equal(match.rows[0].n, rows);
  const roundTrips = Array.from({length:32}, (_, i) => {
    const bytes = Buffer.alloc(32, 0xff);
    bytes[i] = 0;
    return { id:rows+i+1, stamp:new Date(0), dedup:bytes, msg:'buffer test' };
  });
  await db('delivery_binary').insert(roundTrips);
  const back = await db('delivery_binary').where('id','>',rows).orderBy('id').pluck('dedup');
  assert.deepEqual(back,roundTrips.map(r => r.dedup));
  console.log('MEASUREMENTS ' + JSON.stringify({version,rows,batch:size,roundTrips:back.length,measures}));
} finally {
  await close();
}
