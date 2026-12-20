import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { registerEventRoutes } from './routes.js';

test('event ACK never acknowledges a finding by word overlap, even across systems', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  const sql: string[] = [];
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      sql.push(text);
      // The independent score worker is outside this route test.
      if (/WITH scoped AS/.test(text)) return cb(null, { rows: [{updated:0,waiting:false}], rowCount: 1, command: 'SELECT' });
      pg.query(text, values).then((res: any) => cb(null, {
        ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(
    "CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);" +
    "CREATE TABLE monitored_systems(id text,event_source text);" +
    "INSERT INTO monitored_systems VALUES ('a','postgres'),('b','postgres');" +
    "CREATE TABLE events(id text,system_id text,template_id text,message text,timestamp timestamptz,acknowledged_at timestamptz);" +
    "INSERT INTO events VALUES ('1','a','g','failed','2026-01-01',NULL),('2','a','h','failed','2026-01-03',NULL);" +
    "CREATE TABLE event_scores(event_id text);" +
    "INSERT INTO event_scores VALUES ('1'),('2');" +
    "CREATE TABLE audit_log(id text,actor text,action text,resource_type text,resource_id text,details jsonb,ip text,user_id text,session_id text);" +
    "CREATE TABLE findings(id text,system_id text,status text,text text,acknowledged_at timestamptz,acknowledged_by text);" +
    "INSERT INTO findings(id,system_id,status,text) VALUES ('f1','a','open','Backup failed'),('f2','b','open','Login failed');"
  );
  const posts = new Map<string, (...args: any[]) => Promise<unknown>>();
  await registerEventRoutes({
    get() {}, put() {}, log: { error: assert.fail },
    post(url: string, _: unknown, handler: any) { posts.set(url, handler); },
  } as any);
  for (const [route, body] of [
    ['acknowledge', { to: '2026-01-02T00:00:00Z' }],
    ['acknowledge-group', { system_id: 'a', group_key: 'h' }],
  ] as const) {
    let count = 0;
    await posts.get('/api/v1/events/' + route)!({ body, ip: '127.0.0.1' }, {
      send(response: any) { count = response.acknowledged; },
    });
    assert.equal(count, 1);
    await tick();
    await tick();
  }
  assert.equal(sql.filter(s => /findings/i.test(s)).length, 0);
  const revisions = await pg.query<{key:string}>("SELECT key FROM app_config WHERE key LIKE 'ack-revision:%' ORDER BY key");
  assert.deepEqual(revisions.rows.map(row => row.key), ['ack-revision:*', 'ack-revision:a']);
  assert.equal((await pg.query("SELECT 1 FROM app_config WHERE key LIKE 'ack-refresh:%'")).rows.length, 0);
  assert.equal((await pg.query("SELECT 1 FROM findings WHERE status='open'")).rows.length, 2);
  assert.equal((await pg.query('SELECT 1 FROM events WHERE acknowledged_at IS NOT NULL')).rows.length, 2);
  assert.equal((await pg.query('SELECT 1 FROM audit_log')).rows.length, 2);
});
