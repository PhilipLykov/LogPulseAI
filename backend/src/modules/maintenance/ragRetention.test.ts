import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { up as installHistory } from '../../db/migrations/013_rag_history.js';
import { invalidateBackupConfigCache } from './backupJob.js';
import { runMaintenance } from './maintenanceJob.js';

async function fixture(t: TestContext) {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  const statements: string[] = [];
  const hooks: { beforeDelete?: () => Promise<void> } = {};
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      statements.push(text.trim());
      const before = /DELETE FROM rag_history/i.test(text) ? hooks.beforeDelete?.() : undefined;
      Promise.resolve(before).then(() => pg.query(text, values)).then(result => cb(null, {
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
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb NOT NULL);
    INSERT INTO app_config VALUES ('backup_config','{"backup_enabled":false}');
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, event_source text);
    CREATE TABLE events(id uuid,system_id uuid,"timestamp" timestamptz,template_id uuid);
    CREATE TABLE es_event_metadata(system_id uuid);
    CREATE TABLE windows(system_id uuid,from_ts timestamptz,to_ts timestamptz);
    CREATE TABLE message_templates(id uuid,system_id uuid);
    CREATE TABLE sessions(expires_at timestamptz);
    CREATE TABLE findings(id uuid);
    CREATE TABLE event_scores(id uuid);
    CREATE TABLE meta_results(id uuid);
    CREATE TABLE effective_scores(id uuid);
    CREATE TABLE maintenance_log(id serial PRIMARY KEY,started_at timestamptz,finished_at timestamptz,duration_ms int,
      events_deleted int,event_scores_deleted int,details jsonb,status text);
  `);
  await installHistory(db);
  const set = (json: string) => pg.query(`
    INSERT INTO app_config VALUES ('privacy_config',$1::jsonb)
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [json]);
  const policy = (literal: string) => set(`{"rag_history_retention_days":${literal}}`);
  const run = async (failure = false) => {
    statements.length = 0;
    const result = await runMaintenance(db);
    const { details, status } = await db('maintenance_log').orderBy('id','desc').first();
    assert.equal(status, failure ? 'completed_with_errors' : 'success', JSON.stringify(result.errors));
    assert.deepEqual(result.errors, failure ? ['Ask AI history cleanup failed.'] : []);
    assert.doesNotMatch(JSON.stringify(details), /private-(question|answer)/);
    const { rag_history_deleted, ...rest } = details;
    assert.deepEqual(rest, result);
    return rag_history_deleted;
  };
  return { pg, db, hooks, statements, set, policy, run };
}

test('Ask AI retention requires an explicit, exact numeric integer and does not touch the history table otherwise', async t => {
  const { pg, db, statements, set, policy, run } = await fixture(t);
  await pg.exec("INSERT INTO rag_history(question,answer,created_at) VALUES ('private-question','private-answer','2000-01-01')");
  assert.equal(await run(), undefined);
  for (const json of ['{}', 'null', '[]', JSON.stringify('{"rag_history_retention_days":1}')]) {
    await set(json);
    assert.equal(await run(), 0);
  }
  for (const literal of ['0', '-1', '3651', '1.5', '1.000000000000000001', '1e60', 'null', 'true', '"1"', '[1]', '{}']) {
    await policy(literal);
    assert.equal(await run(), 0, literal);
    assert.equal(statements.some(sql => /\b(?:from|join)\s+"?rag_history\b/i.test(sql)), false);
  }
  assert.equal((await db('rag_history')).length, 1);
});

test('Ask AI cutoff uses the transaction clock, keeps equality and accepts both day limits', async t => {
  const { pg, db, hooks, statements, policy, run } = await fixture(t);
  for (const days of [1, 3650]) {
    await policy(days + '.0');
    // Insert in the same transaction so the exact cutoff is deterministic.
    hooks.beforeDelete = async () => {
      await pg.query(`INSERT INTO rag_history(question,answer,created_at)
        SELECT 'private-question',n::text,CURRENT_TIMESTAMP - $1::integer * interval '24 hours' + n * interval '1 microsecond'
        FROM generate_series(-1,1) n`, [days]);
    };
    assert.equal(await run(), 1);
    const lock = statements.findIndex(sql => /privacy_config.*FOR SHARE/i.test(sql));
    const remove = statements.findIndex(sql => /DELETE FROM rag_history/i.test(sql));
    assert.ok(lock >= 3 && remove === lock + 1);
    assert.match(statements[lock - 3], /^BEGIN/i);
    assert.match(statements[lock - 2], /SET LOCAL lock_timeout/i);
    assert.match(statements[lock - 1], /SET LOCAL statement_timeout/i);
    assert.match(statements[remove + 1], /^COMMIT/i);
    assert.deepEqual(await db('rag_history').orderBy('created_at').pluck('answer'), ['0', '1']);
    await pg.exec('TRUNCATE rag_history');
  }
});

test('one oldest-first batch per run, fresh policy read and no cleanup after disabling', async t => {
  const { pg, db, policy, run } = await fixture(t);
  await pg.exec(`INSERT INTO rag_history(question,answer,created_at)
    SELECT 'private-question',n::text,now()-interval '2 days'+ n * interval '1 second' FROM generate_series(1,1002) n`);
  await policy('1');
  assert.equal(await run(), 1000);
  await policy('0');
  assert.equal(await run(), 0);
  assert.deepEqual(await db('rag_history').orderBy('created_at').pluck('answer'), ['1001','1002']);
  await policy('1');
  assert.equal(await run(), 2);
  assert.equal(await run(), 0);
});

test('failed history deletion rolls back without copying private database errors into run details', async t => {
  const { pg, db, policy, run } = await fixture(t);
  await policy('1');
  await pg.exec(`
    INSERT INTO rag_history(question,answer,created_at) VALUES ('private-question','private-answer',now()-interval '2 days');
    CREATE FUNCTION reject_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION '% %', OLD.question, OLD.answer; END $$;
    CREATE TRIGGER block_remove AFTER DELETE ON rag_history FOR EACH ROW EXECUTE FUNCTION reject_delete();
  `);
  assert.equal(await run(true), undefined);
  assert.equal((await db('rag_history')).length, 1);
  await pg.exec('DROP TRIGGER block_remove ON rag_history');
  assert.equal(await run(), 1);
});
