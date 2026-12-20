// node --import tsx --test src/modules/storage/partitions.test.ts
// PGlite only. Never connect to the application database or rewrite an existing partition.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { runMaintenance } from '../maintenance/maintenanceJob.js';
import { PgEventSource } from '../../services/PgEventSource.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import { up as partition, down as unpartition } from '../../db/migrations/018_events_partitioning.js';
import { up as optimize } from '../../db/migrations/025_performance_optimization.js';
import { up as deduplicate } from '../../db/migrations/029_ingest_dedup_index.js';
import { up as hotPaths } from '../../db/migrations/032_hot_path_indexes.js';

async function fixture(t: TestContext, afterQuery?: (pg: PGlite, text: string) => Promise<void>) {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: {text:string;values:unknown[]}, cb:(err:unknown,res?:unknown)=>void) {
      pg.query(text, values).then(async res => {
        await afterQuery?.(pg, text);
        return { ...res, rowCount: res.affectedRows, command: text.trim().split(/\s/)[0].toUpperCase() };
      }).then(res => cb(null, res), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { await db.destroy(); await pg.close(); });
  return { db, pg };
}

const pre018 = `
CREATE TABLE events(
  id uuid PRIMARY KEY,system_id uuid,log_source_id uuid,connector_id uuid,
  received_at timestamptz,"timestamp" timestamptz,message text,severity varchar(32),
  host varchar(255),service varchar(255),facility varchar(64),program varchar(255),
  trace_id varchar(128),span_id varchar(128),raw jsonb,normalized_hash varchar(128),
  external_id varchar(255),template_id uuid,acknowledged_at timestamptz,source_ip varchar(45)
);
`;

test('cold partition index trial preserves payloads, search, dedup and partition pruning', async t => {
  const { pg, db } = await fixture(t);
  // Start with an empty pre-018 table. Use the actual partition DDL and indexes.
  await pg.exec(`
    SET TIME ZONE 'UTC';
    ${pre018}
    CREATE TABLE event_scores(id uuid, event_id text, criterion_id int, score real, score_type text);
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE windows(system_id uuid,to_ts timestamptz);
    CREATE TABLE findings(system_id uuid,resolved_at timestamptz,status text);
    CREATE TABLE meta_results(created_at timestamptz);
    CREATE TABLE effective_scores(system_id uuid,criterion_id int,effective_value real,window_id uuid);
  `);
  await partition(db);
  await optimize(db);
  await deduplicate(db);
  await hotPaths(db);
  await pg.exec(`
    CREATE TABLE trial_default PARTITION OF events FOR VALUES FROM ('2001-01-01') TO ('2001-02-01');
    CREATE TABLE trial_compact PARTITION OF events FOR VALUES FROM ('2001-02-01') TO ('2001-03-01');
    CREATE TABLE trial_batched PARTITION OF events FOR VALUES FROM ('2001-03-01') TO ('2001-04-01');
    CREATE TABLE trial_paced PARTITION OF events FOR VALUES FROM ('2001-04-01') TO ('2001-05-01');
    -- Mixed synthetic data. Half short events, 40% repetitive metadata and
    -- 10% higher-entropy text. Both partitions carry identical payloads.
    CREATE TEMP TABLE sample AS
    SELECT md5(n::text)::uuid AS id, md5((n%32)::text)::uuid AS system_id,
      md5('source')::uuid AS log_source_id, n * interval '1 second' AS offset_time,
      CASE WHEN n%13=0 THEN 'daemon failure' ELSE 'heartbeat ok' END AS message,
      CASE WHEN n%13=0 THEN 'error' ELSE 'info' END AS severity,
      md5(n::text)||md5('event'||n) AS normalized_hash,
      CASE WHEN n%10<5 THEN NULL WHEN n%10<9 THEN
        jsonb_build_object('data',repeat('repeated structured property ',45),'seq',n)
      ELSE jsonb_build_object('data',(SELECT string_agg(md5(n||':'||j),'') FROM generate_series(1,40) j))
      END AS raw
    FROM generate_series(1,4096) n;
  `);
  const sizes = [];
  for (const [leaf, start] of [
    ['trial_default','2001-01-01'], ['trial_compact','2001-02-01'],
    ['trial_batched','2001-03-01'], ['trial_paced','2001-04-01'],
  ]) {
    const insert = (skip: number, batch: number) => pg.exec(`
      INSERT INTO events(id,system_id,log_source_id,"timestamp",message,severity,normalized_hash,raw)
      SELECT id,system_id,log_source_id,'${start}'::timestamptz+offset_time,message,severity,normalized_hash,raw
        FROM sample ORDER BY offset_time LIMIT ${batch} OFFSET ${skip}
    `);
    const size = async () => (await pg.query<{heap:number; indexes:number; total:number}>(`
      SELECT pg_relation_size('${leaf}')::int heap,pg_indexes_size('${leaf}')::int indexes,
        pg_total_relation_size('${leaf}')::int total
    `)).rows[0];
    const batched = leaf === 'trial_batched' || leaf === 'trial_paced';
    const batch = batched ? 512 : 4096;
    let ingest, scored;
    for (let offset = 0; offset < 4096; offset += batch) {
      await insert(offset, batch);
      if (!batched) ingest = await size();
      // scored_at participates in the predicate of idx_events_unscored. A
      // score update can affect all indexes. Record physical growth separately.
      await pg.exec(`UPDATE ${leaf} SET scored_at="timestamp"+interval '1 minute' WHERE scored_at IS NULL`);
      scored = await size();
      // Test page reuse under short snapshots. This is an experiment, not
      // a recommendation to schedule a manual VACUUM after every batch.
      if (leaf === 'trial_paced' && offset+batch < 4096) await pg.exec(`VACUUM ${leaf}`);
    }
    await pg.exec(`VACUUM ANALYZE ${leaf}`);
    const vacuum = await size();
    t.diagnostic(JSON.stringify({ leaf, ingest, scored, vacuum }));

    // Rebuild on BOTH sides so the result isolates leaf occupancy rather
    // than comparing a freshly packed tree to a fragmented one. Only use
    // this setting for read-only, sealed data with no late writes or ACKs.
    const trees = (await pg.query<{name:string}>(`
      SELECT quote_ident(i.relname) name FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
        JOIN pg_am am ON am.oid=i.relam WHERE x.indrelid='${leaf}'::regclass AND am.amname='btree'
    `)).rows;
    for (const { name } of trees) {
      if (leaf === 'trial_compact') await pg.exec(`ALTER INDEX ${name} SET (fillfactor=100)`);
      await pg.exec(`REINDEX INDEX ${name}`);
    }
    const [stored] = (await pg.query<{heap:number; indexes:number; toast:number; total:number; index_count:number}>(`
      SELECT pg_relation_size(oid)::int heap,pg_indexes_size(oid)::int indexes,
        pg_total_relation_size(reltoastrelid)::int toast,pg_total_relation_size(oid)::int total,
        (SELECT count(*)::int FROM pg_index WHERE indrelid=c.oid AND indisvalid) index_count
      FROM pg_class c WHERE c.oid='${leaf}'::regclass
    `)).rows;
    const [plan] = (await pg.query<{'QUERY PLAN': {Plan: {'Actual Rows': number; 'Shared Hit Blocks': number; Plans: {'Node Type': string}[]}}[]}>(`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id,raw FROM events WHERE "timestamp">='${start}'::timestamptz
        AND "timestamp"<'${start} 02:00:00'::timestamptz
        AND system_id=md5('1')::uuid ORDER BY "timestamp" DESC LIMIT 20
    `)).rows;
    const root = plan['QUERY PLAN'][0].Plan;
    const details = JSON.stringify(root);
    assert.equal(root['Actual Rows'], 20);
    assert.ok(details.includes(leaf));
    assert.equal(details.match(/"Relation Name":/g)?.length, 1);
    sizes.push({ leaf,...stored, plan: root.Plans[0]['Node Type'], hits: root['Shared Hit Blocks'] });
    const [check] = (await pg.query<{n:number;matches:number;mismatches:number}>(`
      SELECT count(*)::int n, count(*) FILTER(WHERE to_tsvector('english',e.message)
        @@ plainto_tsquery('english','failure'))::int matches,
        count(*) FILTER(WHERE e.raw IS DISTINCT FROM s.raw OR e.message<>s.message OR e.severity<>s.severity
          OR e.system_id<>s.system_id OR e.log_source_id<>s.log_source_id OR e.normalized_hash<>s.normalized_hash
          OR e."timestamp"<>'${start}'::timestamptz+s.offset_time)::int mismatches
      FROM ${leaf} e JOIN sample s USING(id)
    `)).rows;
    assert.deepEqual(check, { n: 4096, matches: Math.floor(4096 / 13), mismatches: 0 });
    const conflict = await pg.query(`
      INSERT INTO events(id,system_id,log_source_id,"timestamp",message,severity,normalized_hash,raw)
      SELECT gen_random_uuid(),system_id,log_source_id,"timestamp",message,severity,normalized_hash,raw
      FROM ${leaf} LIMIT 1 ON CONFLICT(normalized_hash,"timestamp") DO NOTHING RETURNING id
    `);
    assert.equal(conflict.rows.length, 0);
    // Reset metadata and rebuild with default occupancy, for rollback.
    if (leaf === 'trial_compact') {
      for (const { name } of trees) {
        await pg.exec(`ALTER INDEX ${name} RESET (fillfactor); REINDEX INDEX ${name}`);
      }
      const [after] = (await pg.query<{indexes:number;n:number}>(`
        SELECT pg_indexes_size('trial_compact')::int indexes,
          (SELECT count(*)::int FROM trial_compact) AS n
      `)).rows;
      assert.deepEqual(after, { indexes: sizes[0].indexes, n: 4096 });
    }
  }
  t.diagnostic(JSON.stringify(sizes));
  assert.equal(sizes[1].index_count, sizes[0].index_count);
  assert.ok(sizes[1].total < sizes[0].total);
  assert.equal(sizes[3].index_count, sizes[2].index_count);
  assert.ok(sizes[3].total < sizes[2].total);
});

const retentionFixture = `
  CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
  INSERT INTO app_config VALUES ('default_retention_days','90'),('backup_enabled','false');
  CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,retention_days int,event_source text);
  INSERT INTO monitored_systems SELECT md5(name)::uuid,name,days,'postgresql'
    FROM (VALUES('inherited',NULL),('short',30),('extended',365),('permanent',0)) d(name,days);
  CREATE TABLE events(id uuid,system_id uuid,"timestamp" timestamptz,template_id uuid,PRIMARY KEY(id,"timestamp"))
    PARTITION BY RANGE ("timestamp");
  DO $$
  BEGIN
    EXECUTE format('CREATE TABLE events_old_month PARTITION OF events FOR VALUES FROM (%L) TO (%L)',
      date_trunc('month',now()-interval '180 days'),
      date_trunc('month',now()-interval '180 days')+interval '1 month');
  END $$;
  CREATE TABLE events_default PARTITION OF events DEFAULT;
  CREATE TABLE event_scores(event_id text, score real);
  CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,created_at timestamptz,
    PRIMARY KEY(system_id,es_event_id));
  INSERT INTO events SELECT md5('event'||name)::uuid,id,now()-interval '180 days',NULL FROM monitored_systems;
  INSERT INTO event_scores SELECT id::text,0.9 FROM events;
  CREATE TABLE windows(system_id uuid,from_ts timestamptz,to_ts timestamptz);
  CREATE TABLE message_templates(id uuid,system_id uuid);
  CREATE TABLE sessions(expires_at timestamptz);
  CREATE TABLE findings(id uuid);
  CREATE TABLE meta_results(id uuid);
  CREATE TABLE effective_scores(id uuid);
  CREATE TABLE maintenance_log(id uuid,started_at timestamptz,finished_at timestamptz,duration_ms int,
    events_deleted int,event_scores_deleted int,details jsonb,status text);
`;
const retained = `
  SELECT (SELECT count(*)::int FROM events) events,
         (SELECT count(*)::int FROM event_scores) scores,
         (SELECT count(*)::int FROM event_scores s WHERE NOT EXISTS (
           SELECT FROM events e WHERE e.id::text=s.event_id)) orphan_scores,
         (SELECT count(*)::int FROM events e JOIN monitored_systems m ON m.id=e.system_id
           WHERE m.name IN ('extended','permanent')) protected_events
`;

test('maintenance respects mixed retention and drops only empty expired public leaves', async t => {
  let late = false;
  const { pg, db } = await fixture(t, async (pg, text) => {
    // Inject a late event after the optimistic empty check and before the
    // exclusive locks. PGlite uses one connection, so this is deterministic.
    if (!late && text.includes('SELECT 1 FROM ONLY') && text.includes('events_late')) {
      late = true;
      await pg.exec(`INSERT INTO events VALUES(gen_random_uuid(),md5('permanent')::uuid,'2000-02-11',NULL)`);
    }
  });
  await pg.exec(retentionFixture);
  await pg.exec(`
    CREATE TABLE events_late PARTITION OF events FOR VALUES FROM ('2000-02-01') TO ('2000-03-01');
    CREATE TABLE events_empty PARTITION OF events FOR VALUES FROM ('2000-01-01') TO ('2000-02-01');
    CREATE SCHEMA isolated;
    CREATE TABLE isolated.events(id uuid,"timestamp" timestamptz) PARTITION BY RANGE ("timestamp");
    CREATE TABLE isolated.events_empty PARTITION OF isolated.events
      FOR VALUES FROM ('2000-01-01') TO ('2000-02-01');
    INSERT INTO isolated.events VALUES(gen_random_uuid(),'2000-01-12');
  `);
  const before = { events: 4, scores: 4, orphan_scores: 0, protected_events: 2 };
  const snapshot = async () => (await pg.query<typeof before>(retained)).rows[0];
  assert.deepEqual(await snapshot(), before);
  const result = await runMaintenance(db);
  assert.deepEqual(result.errors, []);
  assert.equal(result.events_deleted, 2);
  assert.equal(result.event_scores_deleted, 2);
  assert.equal(late, true);
  assert.deepEqual(await snapshot(), { events: 3, scores: 2, orphan_scores: 0, protected_events: 3 });
  assert.deepEqual((await pg.query(`
    SELECT to_regclass('public.events_empty') IS NULL AS empty_removed,
      (SELECT count(*)::int FROM events_old_month) AS retained,
      (SELECT count(*)::int FROM events_late) AS late_rows,
      (SELECT count(*)::int FROM isolated.events_empty) AS isolated_rows,
      to_regclass('public.events_default') IS NOT NULL AS kept_default
  `)).rows, [{ empty_removed: true, retained: 2, late_rows: 1, isolated_rows: 1, kept_default: true }]);
  const rerun = await runMaintenance(db);
  assert.deepEqual(rerun.errors, []);
  assert.equal(rerun.events_deleted, 0);
  assert.equal(rerun.event_scores_deleted, 0);
});

test('ambiguous PG or ES ownership blocks a batch, including otherwise eligible peers', async t => {
  const { db, pg } = await fixture(t);
  await pg.exec(retentionFixture);
  await pg.exec(`
    INSERT INTO es_event_metadata VALUES(md5('es')::uuid,md5('eventshort')::uuid::text,now());
    INSERT INTO events SELECT id,md5('permanent')::uuid,now(),NULL FROM events WHERE id=md5('eventinherited')::uuid;
    INSERT INTO events VALUES (gen_random_uuid(),md5('short')::uuid,now()-interval '190 days',NULL);
  `);
  const result = await runMaintenance(db);
  assert.equal(result.errors.length, 2);
  for (const error of result.errors) assert.match(error,/Ambiguous event ID/);
  assert.equal(result.events_deleted,0);
  assert.equal(result.event_scores_deleted,0);
  assert.deepEqual((await pg.query(retained)).rows,
    [{ events: 6, scores: 4, orphan_scores: 0, protected_events: 3 }]);
});

test('a failed score deletion rolls back its batch and preserves counts for earlier commits', async t => {
  const { db, pg } = await fixture(t);
  await pg.exec(retentionFixture);
  await pg.exec(`
    INSERT INTO events SELECT md5(n::text)::uuid, md5('short')::uuid,
      now()-interval '200 days'+n*interval '1 microsecond',NULL FROM generate_series(1,1000) n;
    INSERT INTO event_scores SELECT md5(n::text)::uuid::text,0.8 FROM generate_series(1,1000) n;
    CREATE FUNCTION refuse_score_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.event_id = md5('eventshort')::uuid::text THEN RAISE EXCEPTION 'intentional test failure'; END IF;
      RETURN OLD;
    END $$;
    CREATE TRIGGER score_failure BEFORE DELETE ON event_scores FOR EACH ROW EXECUTE FUNCTION refuse_score_delete();
  `);
  const result = await runMaintenance(db);
  assert.equal(result.errors.length,1);
  assert.match(result.errors[0],/P0001/);
  assert.doesNotMatch(result.errors[0],/intentional test failure|DELETE FROM/);
  assert.equal(result.events_deleted,1001);
  assert.equal(result.event_scores_deleted,1001);
  assert.deepEqual((await pg.query(retained)).rows,
    [{ events: 3, scores: 3, orphan_scores: 0, protected_events: 2 }]);
  await pg.exec('DROP TRIGGER score_failure ON event_scores');
  const rerun = await runMaintenance(db);
  assert.deepEqual(rerun.errors, []);
  assert.equal(rerun.events_deleted,1);
  assert.equal(rerun.event_scores_deleted,1);
});

test('ES metadata expiry rejects PG and cross-system collisions and uses UUID lookups', async t => {
  let expirySql = '';
  const { db, pg } = await fixture(t, async (_pg, text) => {
    if (text.includes('DELETE FROM es_event_metadata x')) expirySql = text;
  });
  await pg.exec(retentionFixture);
  await pg.exec(`
    INSERT INTO monitored_systems VALUES(md5('es')::uuid,'es',30,'elasticsearch');
    INSERT INTO es_event_metadata VALUES
      (md5('es')::uuid,'local-only',now()-interval '90 days'),
      (md5('es')::uuid,upper(md5('eventpermanent')::uuid::text),now()-interval '90 days'),
      (md5('es')::uuid,'overlap',now()-interval '90 days'),
      (md5('other')::uuid,'overlap',now()),
      (md5('es')::uuid,md5('eventpermanent')::uuid::text,now()-interval '90 days');
    INSERT INTO event_scores VALUES('local-only',0.1),('overlap',0.1);
  `);
  const id = (await db('monitored_systems').where({ name: 'es' }).first()).id;
  const es = new EsEventSource(id,'unused',{index_pattern:'unused'},db);
  const now = new Date().toISOString();
  await assert.rejects(es.deleteOldEvents(id,now),/Ambiguous event ID/);
  await pg.exec("DELETE FROM es_event_metadata WHERE es_event_id='overlap' AND system_id=md5('es')::uuid");
  await assert.rejects(es.deleteOldEvents(id,now),/Ambiguous event ID/);
  await pg.exec("DELETE FROM es_event_metadata WHERE es_event_id=md5('eventpermanent')::uuid::text");
  assert.deepEqual(await es.deleteOldEvents(id,now), {deleted_events:0,deleted_scores:1});
  assert.equal((await db('event_scores')).length,5);
  assert.equal((await db('es_event_metadata')).length,1);
  // Verify that the actual query permits index bounds even for a mixed
  // candidate batch. Tiny fixtures normally favor a sequential scan.
  await pg.exec('SET enable_seqscan=off; SET enable_hashjoin=off; SET enable_mergejoin=off');
  const plan = (await pg.query('EXPLAIN (COSTS OFF) ' + expirySql, [id, now])).rows;
  const text = plan.map(row => (row as Record<string,string>)['QUERY PLAN']).join('\n');
  assert.match(text, /Index Cond: .*id = CASE WHEN/);
  assert.doesNotMatch(text, /\(e[_0-9]*\.id\)::text/);
});

test('policy is rechecked on deletion and invalid inherited configuration fails closed', async t => {
  const { db, pg } = await fixture(t);
  await pg.exec(retentionFixture);
  const source = new PgEventSource(db);
  const now = new Date().toISOString();
  const ids = new Map((await db('monitored_systems')).map(row=>[row.name,row.id]));
  for (const name of ['extended','permanent']) {
    assert.deepEqual(await source.deleteOldEvents(ids.get(name), now), {deleted_events:0,deleted_scores:0});
  }
  await pg.exec("UPDATE app_config SET value='null' WHERE key='default_retention_days'");
  await assert.rejects(source.deleteOldEvents(ids.get('inherited'),now),/invalid default retention/);
  assert.equal((await db('events')).length,4);
  assert.equal((await db('event_scores')).length,4);
});

// 017 appended source_ip last, 018 places it next to host. Exercise real DDL.
test('nonempty 017 upgrade and rollback preserve all fields', async t => {
  let failUp = true, failDown = true;
  const { db, pg } = await fixture(t, async (_pg, text) => {
    if (failUp && text.trim() === 'DROP TABLE events_old') {
      failUp = false;
      throw new Error('injected upgrade error');
    }
    if (failDown && text.trim() === 'DROP TABLE events') {
      failDown = false;
      throw new Error('injected rollback error');
    }
  });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE event_scores(event_id uuid);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY);
    CREATE TABLE log_sources(id uuid PRIMARY KEY);
    CREATE TABLE connectors(id uuid PRIMARY KEY);
    CREATE TABLE message_templates(id uuid PRIMARY KEY);
    ${pre018}
    INSERT INTO events VALUES(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),
      now(),now()-interval '1 second','fixture','notice','node01','daemon','kernel','worker','trace','span',
      '{"ok":true}','hash','external',gen_random_uuid(),now(),'192.0.2.1');
    INSERT INTO monitored_systems SELECT system_id FROM events;
    INSERT INTO log_sources SELECT log_source_id FROM events;
    INSERT INTO connectors SELECT connector_id FROM events;
    INSERT INTO message_templates SELECT template_id FROM events;
    INSERT INTO event_scores SELECT id FROM events;
    ALTER TABLE event_scores ADD FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE;
  `);
  const read = async () => (await pg.query('SELECT to_jsonb(events) AS data FROM events')).rows;
  const before = await read();
  const intact = async (kind: string, marked: boolean) => {
    assert.deepEqual(await read(), before);
    assert.equal((await db('event_scores')).length, 1);
    assert.deepEqual((await pg.query(`
      SELECT relkind, to_regclass('public.events_old') IS NULL AS no_old,
        to_regclass('public.events_regular') IS NULL AS no_regular,
        EXISTS(SELECT 1 FROM app_config WHERE key='events_partitioned') AS marked
      FROM pg_class WHERE oid='public.events'::regclass
    `)).rows, [{ relkind: kind, no_old: true, no_regular: true, marked }]);
  };
  await assert.rejects(partition(db), /injected upgrade error/);
  await intact('r', false);
  await db.transaction(partition); // Already inside Knex migration transaction.
  await partition(db); // Direct, idempotent invocation.
  await intact('p', true);
  await assert.rejects(unpartition(db), /injected rollback error/);
  await intact('p', true);
  await db.transaction(unpartition);
  await intact('r', false);
  assert.equal((await pg.query(`SELECT 1 FROM pg_constraint
    WHERE conrelid='events'::regclass AND confrelid='connectors'::regclass`)).rows.length, 1);
});

test('a per-system retention change between committed batches takes effect immediately', async t => {
  let changed = false;
  const { db,pg } = await fixture(t, async (pg, text) => {
    if (!changed && /^COMMIT/i.test(text.trim())) {
      changed = true;
      await pg.exec("UPDATE monitored_systems SET retention_days=0 WHERE name='short'");
    }
  });
  await pg.exec(retentionFixture);
  await pg.exec(`
    INSERT INTO events SELECT md5(n::text)::uuid, md5('short')::uuid,
      now()-interval '200 days'+n*interval '1 microsecond',NULL FROM generate_series(1,1000) n;
  `);
  const id = (await db('monitored_systems').where({name:'short'}).first()).id;
  const result = await new PgEventSource(db).deleteOldEvents(id,new Date().toISOString());
  assert.equal(changed,true);
  assert.deepEqual(result,{deleted_events:1000,deleted_scores:0});
  assert.equal((await db('events').where({system_id:id})).length,1);
  assert.equal((await db('event_scores')).length,4);
});

test('018 refuses unfinished legacy migrations and fences writes before counting', async t => {
  const queries: string[] = [];
  const { db, pg } = await fixture(t, async (_pg, text) => { queries.push(text.trim()); });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE event_scores(event_id uuid);
    ${pre018}
    ALTER TABLE events RENAME TO events_old;
    INSERT INTO events_old(id) VALUES(gen_random_uuid());
    CREATE TABLE events ("timestamp" timestamptz) PARTITION BY RANGE ("timestamp");
  `);
  for (const fn of [partition, unpartition]) {
    await assert.rejects(fn(db), /events_old/);
    assert.equal((await db('events_old')).length, 1);
  }
  await pg.exec('ALTER TABLE events_old RENAME TO events_regular');
  await assert.rejects(partition(db), /events_regular/);
  await pg.exec('ALTER TABLE events_regular RENAME TO legacy_copy');
  await assert.rejects(partition(db), /events_partitioned flag/);
  await pg.exec('DROP TABLE events; CREATE TABLE events (LIKE legacy_copy INCLUDING ALL)');
  queries.length = 0;
  const name = '018_events_partitioning.js';
  await db.migrate.latest({ migrationSource: {
    getMigrations: async () => [name],
    getMigrationName: () => name,
    getMigration: async () => import('../../db/migrations/018_events_partitioning.js'),
  } });
  assert.equal((await db('knex_migrations').where({ name })).length, 1);
  const lock = queries.findIndex(q => q.startsWith('LOCK TABLE public.events IN ACCESS EXCLUSIVE MODE NOWAIT'));
  const count = queries.findIndex(q => q.includes('COUNT(*) AS total_rows'));
  const copy = queries.findIndex(q => q.startsWith('INSERT INTO public."events"'));
  assert.ok(lock >= 0 && lock < count && count < copy, 'lock, count, copy even if empty');
  assert.equal((await db('legacy_copy')).length, 1);
});

test('empty leaf checks finish before locking the parent and defer on cancellation', async t => {
  const statements: string[] = [];
  let checks = 0, parentLock = 0, parentMs = 0;
  const { db, pg } = await fixture(t, async (pg, sql) => {
    const text = sql.trim();
    statements.push(text);
    if (text.startsWith('SELECT 1 FROM ONLY') && text.includes('events_drained')) {
      checks++;
      if (checks === 2) {
        const settings = (await pg.query(`SELECT current_setting('statement_timeout') AS timeout`)).rows;
        assert.deepEqual(settings, [{ timeout: '250ms' }]);
        throw Object.assign(new Error('simulated statement timeout'), { code: '57014' });
      }
    }
    if (text.startsWith('LOCK TABLE ONLY public.events IN')) parentLock = performance.now();
    if (parentLock && text.startsWith('COMMIT')) {
      parentMs = performance.now() - parentLock;
      parentLock = 0;
    }
  });
  await pg.exec(retentionFixture);
  await pg.exec(`
    CREATE TABLE events_drained PARTITION OF events FOR VALUES FROM ('2000-01-01') TO ('2000-02-01');
    INSERT INTO events SELECT md5(n::text)::uuid, md5('short')::uuid, '2000-01-15', NULL
      FROM generate_series(1,8192) AS n;
    DELETE FROM events_drained;
  `);
  const run = async () => {
    statements.length = 0;
    assert.deepEqual((await runMaintenance(db)).errors, []);
    const at = (prefix: string) => statements.findIndex(s => s.startsWith(prefix));
    const vacuum = at('VACUUM ANALYZE events');
    const scan = at('SELECT 1 FROM ONLY public."events_drained"');
    const leaf = at('LOCK TABLE ONLY public."events_drained" IN ACCESS EXCLUSIVE MODE NOWAIT');
    const parent = at('LOCK TABLE ONLY public.events IN ACCESS EXCLUSIVE MODE NOWAIT');
    assert.ok(vacuum >= 0 && vacuum < scan && scan < leaf);
    return parent;
  };
  assert.equal(await run(), -1);
  assert.equal(checks, 2);
  assert.equal((await db('events_drained')).length, 0);
  const parent = await run();
  assert.ok(parent > 0);
  assert.equal(checks, 4);
  assert.equal(statements.slice(parent).some(s => s.startsWith('SELECT 1 FROM ONLY public."events_drained"')), false);
  assert.deepEqual((await pg.query(`SELECT to_regclass('events_drained') AS leaf`)).rows, [{ leaf: null }]);
  t.diagnostic('PGlite elapsed from parent lock to commit: ' + parentMs.toFixed(2) + 'ms');
});
