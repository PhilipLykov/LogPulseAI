// Synthetic only. Run in a disposable local PostgreSQL container, see docs/pg18-templates.md.
import knex from 'knex';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
assert.equal(process.argv[2], '--isolated-benchmark');
const owner = '00000000-0000-4000-a000-000000000001';
const db = knex({
  client: 'pg',
  connection: {
    host: '127.0.0.1',
    user: 'postgres',
    database: 'logpulse_template_bench',
    port: 5432,
    ssl: false,
  },
  pool: { min: 0, max: 2 },
});
const md5 = (s) => createHash('md5').update(s).digest('hex');
const uuid = (g) => md5('id' + g).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const trials = 100;
async function load(dir) {
  return {
    ...(await import('../' + dir + '/modules/features/vectorStore.js')),
    ...(await import('../' + dir + '/modules/pipeline/dedup.js')),
  };
}
const code = [await load('baseline'), await load('dist')];
try {
  assert.equal(
    (await db.raw("select current_setting('server_version_num')::int as ver")).rows[0].ver,
    180007,
  );
  assert.equal(
    (await db.raw('select current_database() as name, getdatabaseencoding() as encoding')).rows[0].name,
    'logpulse_template_bench',
  );
  assert.equal((await db.raw('select getdatabaseencoding() as enc')).rows[0].enc, 'SQL_ASCII');
  assert.equal(
    (await db.raw("select count(*)::int n from pg_tables where schemaname='public'")).rows[0].n,
    0,
  );
  await db.raw(`CREATE SCHEMA logpulse_vec;
CREATE EXTENSION vector WITH SCHEMA logpulse_vec;
CREATE TABLE app_config (key text primary key, value jsonb);
CREATE TABLE monitored_systems(id uuid PRIMARY KEY, event_source text not null default 'postgresql');
INSERT INTO monitored_systems(id) VALUES ('00000000-0000-4000-a000-000000000001');
CREATE TABLE windows(id uuid primary key, system_id uuid, trigger text, from_ts timestamptz, to_ts timestamptz);
CREATE TABLE meta_results(id uuid primary key, window_id uuid, created_at timestamptz,summary text);
CREATE TABLE message_templates (
 id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems(id) ON DELETE SET NULL,
 template_text text NOT NULL,pattern_hash varchar(128) NOT NULL UNIQUE,
 occurrence_count int NOT NULL DEFAULT 1,first_seen_at timestamptz NOT NULL DEFAULT now(),
 last_seen_at timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now(),
 last_scored_at timestamptz, cached_scores jsonb,score_count int default 0,avg_max_score numeric(5,4));
CREATE INDEX ON message_templates(system_id);
CREATE INDEX ON message_templates(last_scored_at) WHERE last_scored_at IS NOT NULL;
INSERT INTO message_templates(id,system_id,template_text,pattern_hash)
SELECT md5('id'||g)::uuid,'00000000-0000-4000-a000-000000000001',
'worker normal routine '||repeat(md5('body'||g),6)||' "quoted" '||g,md5('a'||g)||md5('b'||g)
FROM generate_series(1,320000) g;
`);
  await db.raw('VACUUM (ANALYZE) message_templates');
  await code[0].installVectorStore(db);
  {
    await code[0].indexVectorPage(db, 1);
    await db.raw(`INSERT INTO logpulse_template_vectors(source_id,system_id,at,model,content_hash,embedding)
 SELECT id,system_id,created_at,(SELECT model FROM logpulse_vector_progress WHERE kind='template'),
 sha256(convert_to(template_text,'SQL_ASCII')),'{1:1}/1048576'::logpulse_vec.sparsevec
 FROM message_templates where substr(pattern_hash,1,1) in ('0','1')`);
    await db.raw('VACUUM (ANALYZE) logpulse_template_vectors');
  }
  // Report mean, median and empirical p95. Each case has 13 warm-ups
  // (8 of them also collect server plans) and 100 measured pairs.
  const stats = (xs) => {
    const a = [...xs].sort((a, b) => a - b);
    return [
      a.reduce((a, b) => a + b, 0) / a.length,
      a[Math.floor(0.5 * a.length)],
      a[Math.floor(0.95 * a.length)],
    ].map((n) => +n.toFixed(3));
  };
  let capture,
    records = {};
  db.on('query', (q) => {
    if (capture && /message_templates/.test(q.sql)) capture.push(q);
  });
  const rollback = Error('rollback');
  async function trial(tag, i, n, act) {
    let time,
      rows,
      plans = [];
    const analyze = n < 0 && n >= -8;
    try {
      await db.transaction(async (t) => {
        if (analyze) await t.raw('SAVEPOINT before_call');
        capture = [];
        const a = performance.now();
        rows = await act(t, code[i]);
        time = performance.now() - a;
        const cmds = capture;
        capture = null;
        // Keep EXPLAIN runs separate from client timings. An INSERT must not see
        // its own newly created keys as conflicts in the plan experiment.
        if (analyze) {
          if (tag.startsWith('reserve')) await t.raw('ROLLBACK TO SAVEPOINT before_call');
          const c = await t.client.acquireConnection();
          for (const q of cmds) {
            if (!/message_templates/.test(q.sql)) continue;
            const pre = t.client.positionBindings(q.sql);
            const x = (
              await c.query('EXPLAIN (ANALYZE,BUFFERS,WAL,TIMING OFF,FORMAT JSON) ' + pre, q.bindings)
            ).rows[0]['QUERY PLAN'][0];
            const p = x.Plan;
            plans.push({
              op: p['Node Type'],
              ms: x['Execution Time'],
              hits: p['Shared Hit Blocks'],
              reads: p['Shared Read Blocks'],
              wal: p['WAL Bytes'] || 0,
              dirty: p['Shared Dirtied Blocks'],
              binds: q.bindings.length,
            });
          }
        }
        if (n >= 0 || analyze) (records[tag + ' ' + i] ??= []).push({ n, time, calls: cmds.length, plans });
        throw rollback;
      });
    } catch (e) {
      if (e !== rollback) throw e;
    }
    return rows;
  }
  async function run(tag, fn) {
    for (let j = -13; j < trials; j++) {
      // Alternate which implementation pays to warm a particular key range.
      const ix = j & 1,
        work = fn(j + 14);
      const a = await trial(tag, ix, j, work);
      const b = await trial(tag, 1 - ix, j, work);
      assert.deepEqual(a, b);
    }
    for (const i of [0, 1]) {
      const r = records[tag + ' ' + i],
        timed = r.filter((x) => x.n >= 0),
        planned = r.filter((x) => x.n < 0);
      console.log(
        JSON.stringify({
          tag,
          i,
          ms: stats(timed.map((x) => x.time)),
          calls: timed[0].calls,
          plan: planned[0].plans,
          server: stats(planned.map((x) => x.plans.reduce((n, p) => n + p.ms, 0))),
          wal: stats(planned.map((x) => x.plans.reduce((n, p) => n + p.wal, 0))),
          pages: stats(planned.map((x) => x.plans.reduce((n, p) => n + p.hits + p.reads, 0)))[0],
        }),
      );
    }
  }

  for (const hint of [0, 64]) {
    await run('sweep' + hint, (j) => async (t, c) => {
      const start = uuid(j * 761);
      await t('logpulse_vector_progress')
        .where({ kind: 'template' })
        .update({ cursor: start, next_sweep: null });
      for (let k = 1; k <= hint; k++) c.queueVector('template', uuid(j * 100 + k));
      const res = await c.indexVectorPage(t, 192);
      const row = await t('logpulse_vector_progress').where({ kind: 'template' }).first('cursor');
      assert.equal(res.template.written, 0);
      return [row.cursor, res.template];
    });
  }
  for (const pct of [0, 50, 100]) {
    await run('reserve' + pct, (j) => {
      const batch = Array.from({ length: 250 }, (_, k) => {
        const g = (k < pct * 2.5 ? 0 : 1000000) + j * 320 + k;
        return {
          patternHash: md5('a' + g) + md5('b' + g),
          templateText: 'worker normal routine ' + md5('body' + g).repeat(6) + ' "quoted" ' + g,
          events: [{ id: uuid(500000 + g), system_id: owner, message: 'sample' }],
        };
      });
      return async (t, c) => {
        const inserted = new Set();
        const reps = await c.reserveLocalPage(t, batch, inserted);
        assert.equal(reps.length, 250);
        assert.equal(inserted.size, 250 - pct * 2.5);
        return reps.map((r) => (inserted.has(r.templateId) ? 'new' : r.templateId));
      };
    });
  }
} finally {
  await db.destroy();
}
