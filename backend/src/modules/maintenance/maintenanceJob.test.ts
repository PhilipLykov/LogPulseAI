import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { invalidateBackupConfigCache, type BackupConfig } from './backupJob.js';
import { runMaintenance, runScheduledBackup } from './maintenanceJob.js';
import { expireEvents } from './retention.js';

async function fixture(t: TestContext) {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  const statements: string[] = [];
  const faults = { timestampRead: false };
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      statements.push(text.trim());
      if (faults.timestampRead && values.includes('last_backup_at')) return cb(new Error('simulated read failure'));
      pg.query(text, values).then(result => cb(null, {
        ...result, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: result.affectedRows,
      }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  invalidateBackupConfigCache();
  t.after(async () => {
    invalidateBackupConfigCache();
    await db.destroy();
    await pg.close();
  });
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('default_retention_days','90'),('backup_config','{"backup_enabled":false}');
  `);
  return { pg, db, statements, faults };
}

async function maintenanceFixture(t: TestContext) {
  const { pg, db, statements } = await fixture(t);
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,retention_days int,event_source text);
    INSERT INTO monitored_systems VALUES (md5('local')::uuid,'local',NULL,'postgresql');
    CREATE TABLE events(id uuid,system_id uuid,"timestamp" timestamptz,template_id uuid,PRIMARY KEY(id,"timestamp"))
      PARTITION BY RANGE ("timestamp");
    CREATE TABLE events_default PARTITION OF events DEFAULT;
    CREATE INDEX ON events(system_id,"timestamp");
    INSERT INTO events SELECT md5(days::text)::uuid,md5('local')::uuid,now()-days*interval '1 day',NULL
      FROM (VALUES (120),(45)) d(days);
    CREATE TABLE event_scores(event_id text,score real);
    CREATE INDEX score_lookup ON event_scores(event_id);
    INSERT INTO event_scores SELECT id::text,0.6 FROM events;
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,created_at timestamptz);
    CREATE TABLE windows(system_id uuid,from_ts timestamptz,to_ts timestamptz);
    CREATE TABLE message_templates(id uuid,system_id uuid);
    CREATE TABLE sessions(expires_at timestamptz);
    CREATE TABLE findings(id uuid);
    CREATE TABLE meta_results(id uuid);
    CREATE TABLE effective_scores(id uuid);
    CREATE TABLE maintenance_log(id serial PRIMARY KEY,started_at timestamptz,finished_at timestamptz,duration_ms int,
      events_deleted int,event_scores_deleted int,details jsonb,status text);
    INSERT INTO maintenance_log(started_at,details) VALUES(now()-interval '1 day','{"reindex_ran":true}');
  `);
  return { pg, db, statements };
}

test('maintenance keeps retention, VACUUM and log compatibility without rebuilding indexes', async t => {
  const { pg, db, statements } = await maintenanceFixture(t);
  const indexFile = async () => (await pg.query<{ file: number }>(
    "SELECT pg_relation_filenode('score_lookup') AS file",
  )).rows[0].file;
  const before = await indexFile();
  const pending = runMaintenance(db);
  assert.equal(runMaintenance(db), pending);
  const first = await pending;
  const second = await runMaintenance(db);
  assert.deepEqual([first.events_deleted, first.event_scores_deleted], [1, 1]);
  assert.deepEqual([second.events_deleted, second.event_scores_deleted], [0, 0]);
  assert.equal((await db('events')).length, 1);
  assert.equal((await db('event_scores')).length, 1);
  for (const result of [first, second]) {
    assert.deepEqual(result.errors, []);
    assert.equal(result.vacuum_ran, true);
    assert.equal(result.reindex_ran, false);
  }
  assert.equal(await indexFile(), before);
  assert.deepEqual(statements.filter(sql => /\b(?:REINDEX|pg_indexes)\b/i.test(sql)), []);
  for (const table of ['events', 'event_scores', 'effective_scores', 'message_templates', 'findings', 'meta_results', 'windows']) {
    assert.equal(statements.filter(sql => sql === 'VACUUM ANALYZE ' + table).length, 2);
  }
  const history = await db('maintenance_log').orderBy('id').pluck('details');
  assert.deepEqual(history, [{ reindex_ran: true }, first, second]);
});

test('mixed storage protects windows and templates while PG-only orphans still expire', async t => {
  const { pg, db } = await maintenanceFixture(t);
  await pg.exec(`
    INSERT INTO monitored_systems VALUES
      (md5('mixed')::uuid,'mixed',1,'postgresql'),
      (md5('remote')::uuid,'remote',0,'elasticsearch');
    -- An old local copy of ES metadata need not have an event timestamp or
    -- a template link. PG retention cannot infer ownership from created_at.
    INSERT INTO es_event_metadata VALUES (md5('mixed')::uuid,'es-only',now()-interval '10 days');
    INSERT INTO event_scores VALUES ('es-only',0.8);
    INSERT INTO events VALUES (md5('legacy')::uuid,md5('remote')::uuid,now()-interval '120 days',NULL);
    INSERT INTO windows SELECT id,now()-interval '125 minutes',now()-interval '120 minutes' FROM monitored_systems;
    INSERT INTO message_templates SELECT gen_random_uuid(),id FROM monitored_systems;
    -- A recent PG-only window is still protected by the grace period.
    INSERT INTO windows VALUES (md5('local')::uuid,now()-interval '15 minutes',now()-interval '10 minutes');
    -- The PG event at the shared endpoint belongs only to the second window.
    INSERT INTO windows SELECT system_id, "timestamp"-interval '5 minutes', "timestamp"
      FROM events WHERE id=md5('45')::uuid;
    INSERT INTO windows SELECT system_id, "timestamp", "timestamp"+interval '5 minutes'
      FROM events WHERE id=md5('45')::uuid;
  `);
  const report = await runMaintenance(db);
  assert.deepEqual(report.errors, []);
  assert.deepEqual([report.events_deleted, report.event_scores_deleted], [1, 1]);
  const owners = (table: string) => db(table + ' as t').join('monitored_systems as s', 's.id', 't.system_id')
    .orderBy('s.name').pluck('s.name');
  assert.deepEqual(await owners('events'), ['local', 'remote']);
  assert.deepEqual(await owners('es_event_metadata'), ['mixed']);
  assert.equal((await db('event_scores').where({ event_id: 'es-only' })).length, 1);
  assert.deepEqual(await owners('windows'), ['local', 'local', 'mixed', 'remote']);
  assert.deepEqual(await owners('message_templates'), ['mixed', 'remote']);
  assert.equal((await db('windows as w').join('events as e','e.timestamp','w.from_ts')).length, 1);
});

test('an owner one microsecond later at the cutoff blocks a full retention batch', async t => {
  const { pg, db } = await maintenanceFixture(t);
  await pg.exec(`
    INSERT INTO events SELECT md5('batch'||n)::uuid,md5('local')::uuid,
      timestamptz '2001-01-01 00:00:00.000999 UTC',NULL FROM generate_series(1,1000) n;
    INSERT INTO events VALUES (md5('batch1')::uuid,md5('local')::uuid,
      timestamptz '2001-01-01 00:00:00.001 UTC',NULL);
    INSERT INTO event_scores VALUES
      (md5('batch1')::uuid::text,0.8),(md5('batch1')::uuid::text,0.6),(md5('batch2')::uuid::text,0.7);
  `);
  const { id } = await db('monitored_systems').first('id');
  const expire = () => expireEvents(db, 'postgresql', id, '2001-01-01T00:00:00.001Z');
  await assert.rejects(expire(), /Ambiguous event ID/);
  assert.equal((await db('events')).length, 1003);
  assert.equal((await db('event_scores')).length, 5);
  // Resolve the collision in the fixture, retaining the newer event under its own ID.
  await pg.exec(`UPDATE events SET id=gen_random_uuid() WHERE "timestamp"='2001-01-01 00:00:00.001 UTC'`);
  assert.deepEqual(await expire(), { deleted_events: 1000, deleted_scores: 3 });
  assert.equal((await db('events')).length, 3);
  assert.equal((await db('event_scores')).length, 2);
  assert.deepEqual(await expire(), { deleted_events: 0, deleted_scores: 0 });
});

test('scheduled backups respect the successful JSONB timestamp and interval without invoking pg_dump', async t => {
  const { db, pg, faults } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let attempts = 0;
  let success = true;
  const pruned: number[] = [];
  const tasks = {
    async runBackup() {
      attempts++;
      now += 20_000;
      return { success, filename: null, size_bytes: null, duration_ms: 20_000, error: success ? null : 'failed' };
    },
    cleanupOldBackups(n: number) { pruned.push(n); return 0; },
  };
  const run = () => runScheduledBackup(db, tasks);
  const marker = async () => (await db('app_config').where({ key: 'last_backup_at' }).first('value'))?.value;
  const day = 24 * 3_600_000;
  assert.equal(await run(), undefined);
  assert.equal(attempts, 0);
  assert.equal(await marker(), undefined);

  const config: BackupConfig = {
    backup_enabled: true, backup_interval_hours: 24, backup_retention_count: 3, backup_format: 'custom',
  };
  await db('app_config').where({ key: 'backup_config' }).update({ value: JSON.stringify(config) });
  invalidateBackupConfigCache();
  assert.equal((await run())?.success, true);
  const completed = new Date(now).toISOString();
  assert.equal(await marker(), completed);
  assert.equal(await run(), undefined);
  now += day - 1;
  assert.equal(await run(), undefined);
  assert.equal(attempts, 1);
  assert.deepEqual(pruned, [3]);

  // Legacy writers can have stored a JSON string containing the quoted ISO stamp.
  await pg.exec("UPDATE app_config SET value=to_jsonb(value::text) WHERE key='last_backup_at'");
  assert.equal(await marker(), JSON.stringify(completed));
  assert.equal(await run(), undefined);
  now++;
  success = false;
  assert.equal((await run())?.success, false);
  assert.equal(attempts, 2);
  assert.equal(await marker(), JSON.stringify(completed));
  assert.deepEqual(pruned, [3]);

  // A failed backup didn't consume the next interval.
  success = true;
  assert.equal((await run())?.success, true);
  assert.equal(attempts, 3);
  assert.deepEqual(pruned, [3, 3]);
  assert.equal(await marker(), new Date(now).toISOString());
  assert.deepEqual((await db('app_config').where({ key: 'backup_config' }).first('value')).value, config);

  // Changing the interval also applies to the previous successful dump.
  await db('app_config').where({ key: 'backup_config' }).update({
    value: JSON.stringify({ ...config, backup_interval_hours: 48 }),
  });
  invalidateBackupConfigCache();
  now += day;
  assert.equal(await run(), undefined);
  assert.equal(attempts, 3);

  faults.timestampRead = true;
  await assert.rejects(run(), /simulated read failure/);
  assert.equal(attempts, 3);
});
