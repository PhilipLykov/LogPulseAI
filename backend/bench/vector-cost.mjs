/**
 * node bench/vector-cost.mjs [5000..10000] from backend/ after npm ci.
 * Fresh in-memory PGlite, no application configuration, corpus or network.
 * One int4 id and one 384-dimensional embedding, no PK or metadata. Relation
 * sizes exclude WAL, backups and RAM. Warm single-client wall times include
 * the JS/WASM bridge and query parsing. They do not predict production speed.
 * Independent, dense synthetic queries test nearest-neighbour agreement only.
 * Real semantic recall, tenant/time filters and ingestion require other tests.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';

const rows = Number(process.argv[2] ?? 5000);
assert.ok(Number.isInteger(rows) && rows >= 5000 && rows <= 10000, 'Use 5000..10000 rows');
const dimensions = 384, k = 10, warmup = 10, queries = 100, seed = 0x5ea70001;
const m = 16, efConstruction = 64, efSearch = [40, 128, 320];
const round = n => Number(n.toFixed(4));

// A fixed xorshift32 stream for both corpus and held-out queries. Cosine
// normalizes the vectors. Convert corpus and queries to float32 before float16.
let state = seed;
function point() {
  const values = [];
  for (let i = 0; i < dimensions; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    values.push(Math.fround(state / 0x80000000));
  }
  return JSON.stringify(values);
}

const db = new PGlite({ extensions: { vector } });
const sql = async (text, params = []) => (await db.query(text, params)).rows;
const one = async (...args) => (await sql(...args))[0];

async function storage(table) {
  const sizes = await one(`
    SELECT pg_table_size($1::regclass) AS table_bytes,
           pg_indexes_size($1::regclass) AS index_bytes,
           pg_total_relation_size($1::regclass) AS total_bytes`, [table]);
  assert.equal(sizes.total_bytes, sizes.table_bytes + sizes.index_bytes);
  return { ...sizes, total_bytes_per_row: round(sizes.total_bytes / rows) };
}

function recall(results, baseline) {
  let hits = 0;
  for (let i = 0; i < queries; i++) {
    hits += results[i].filter(id => baseline[i].includes(id)).length;
  }
  return round(hits / (k * queries));
}

async function search(type, probes, ef = null) {
  const table = 'samples_' + type;
  const stmt = `SELECT id FROM ${table}
    ORDER BY embedding <=> $1::vector::${type} LIMIT ${k}`;
  if (ef !== null) await db.exec(`SET hnsw.ef_search = ${ef}`);
  const explain = await one('EXPLAIN (FORMAT JSON) ' + stmt, [probes[0]]);
  const plan = JSON.stringify(explain['QUERY PLAN']);
  if (ef === null) assert.match(plan, /Seq Scan/);
  else assert.ok(plan.includes(table + '_hnsw'), 'Expected HNSW plan, got ' + plan);

  const times = [], ids = [];
  for (const probe of probes) {
    const start = performance.now();
    const result = await sql(stmt, [probe]);
    times.push(performance.now() - start);
    const top = result.map(r => r.id);
    assert.equal(new Set(top).size, k);
    ids.push(top);
  }
  const sorted = times.slice(warmup).sort((a, b) => a - b);
  const percentile = p => round(sorted[Math.ceil(queries * p) - 1]);
  return {
    ids: ids.slice(warmup),
    latency: { p50_ms: percentile(0.50), p95_ms: percentile(0.95) },
  };
}

try {
  await db.exec(`
    CREATE EXTENSION vector;
    SET max_parallel_maintenance_workers = 0;
    SET maintenance_work_mem = '64MB';
    CREATE TABLE samples_vector(id int, embedding vector(${dimensions}) NOT NULL);`);
  const pg = await one(`SELECT current_setting('server_version') AS postgres,
    extversion AS pgvector, to_regtype('halfvec') IS NOT NULL AS supports_halfvec
    FROM pg_extension WHERE extname='vector'`);
  const pglite = JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve('@electric-sql/pglite')), 'utf8')).version;
  for (let start = 0; start < rows; start += 100) {
    const batch = Array.from({ length: Math.min(100, rows - start) }, point);
    await sql(`INSERT INTO samples_vector
      SELECT $1::int + n, e::vector FROM unnest($2::text[]) WITH ORDINALITY AS src(e,n)`, [start, batch]);
  }
  const probes = Array.from({ length: queries + warmup }, point);
  if (pg.supports_halfvec) {
    await db.exec(`
      CREATE TABLE samples_halfvec(id int, embedding halfvec(${dimensions}) NOT NULL);
      INSERT INTO samples_halfvec SELECT id, embedding::halfvec FROM samples_vector ORDER BY id;`);
  }

  const report = {
    environment: { node: process.version, pglite, ...pg },
    experiment: {
      rows, dimensions, seed, distance: 'cosine', k, warmup, queries, m, efConstruction,
      distribution: 'iid uniform [-1,1), independent queries, synthetic, no filters',
      machine: 'in-memory PGlite WASM, one client, unforced plans',
      limits: 'Neighbour agreement only, no semantic labels. Graph build and timings can vary.',
    },
    results: {},
  };
  let reference;
  for (const type of pg.supports_halfvec ? ['vector', 'halfvec'] : ['vector']) {
    const table = 'samples_' + type;
    await db.exec('ANALYZE ' + table);
    assert.equal((await one(`SELECT count(*) AS n FROM ${table}`)).n, rows);
    const before = await storage(table);
    assert.equal(before.index_bytes, 0);
    const exact = await search(type, probes);
    reference ??= exact.ids;
    const start = performance.now();
    await db.exec(`CREATE INDEX ${table}_hnsw ON ${table} USING hnsw
      (embedding ${type}_cosine_ops) WITH (m=${m}, ef_construction=${efConstruction})`);
    const build_ms = round(performance.now() - start);
    const indexed = await storage(table);
    assert.ok(indexed.index_bytes > 0);
    const searches = [];
    for (const ef of efSearch) {
      const approx = await search(type, probes, ef);
      searches.push({
        ef_search: ef, ...approx.latency,
        recall_at_10_same_type: recall(approx.ids, exact.ids),
        recall_at_10_float32: recall(approx.ids, reference),
      });
    }
    report.results[type] = {
      exact: { ...before, ...exact.latency, recall_at_10_float32: recall(exact.ids, reference) },
      hnsw: { ...indexed, build_ms, searches },
    };
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await db.close();
}
