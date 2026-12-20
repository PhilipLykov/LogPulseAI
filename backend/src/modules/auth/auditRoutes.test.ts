import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { closeDb, getDb } from '../../db/index.js';
import { invalidateRoleCache } from '../../middleware/permissions.js';
import { reportStatus } from '../dashboard/manualReport.js';
import { registerAuditRoutes } from './auditRoutes.js';

test('audit keeps manual report activity visible without exposing private results', async t => {
  const pg = new PGlite();
  const app = Fastify();
  const db = getDb();
  db.client.acquireConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (error: unknown, result?: unknown) => void) {
      pg.query(text, values).then(r => cb(null, {
        ...r, rowCount: r.affectedRows, command: text.trim().split(/\s/)[0].toUpperCase(),
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  t.after(async () => {
    invalidateRoleCache();
    await app.close();
    await closeDb();
    await pg.close();
  });
  const system = '00000000-1111-2222-3333-444444444444';
  await pg.exec(`
    CREATE TABLE sessions(token_hash text, user_id text, expires_at timestamptz);
    CREATE TABLE users(id text, username text, display_name text, role text, is_active boolean);
    CREATE TABLE role_permissions(role_name text, permission text);
    INSERT INTO role_permissions VALUES ('auditor','audit:view'),('auditor','audit:export');
    INSERT INTO users VALUES ('bob','bob','Bob','auditor',true),('alice','alice','Alice','operator',true);
    CREATE TABLE audit_log(id serial, at timestamptz DEFAULT now(), actor text DEFAULT 'alice',
      user_id text DEFAULT 'alice', session_id text, action text, resource_type text,
      resource_id text, details jsonb, ip text);
    CREATE INDEX ON audit_log(resource_type,resource_id);
    INSERT INTO audit_log(resource_id,resource_type,action,details) VALUES
      ('one','manual_report','manual_report_started','{"system_id":"${system}","owner":"user:alice"}'),
      ('one','manual_report','manual_report_joined','{"system_id":"${system}","owner":"user:alice","nested":{"PRIVATE":1}}'),
      ('one','manual_report','manual_report_finished',
       '{"event_count":83127,"scores":{"it_security":{"effective":0.903}},"unknown":"PRIVATE"}'),
      ('two','manual_report','manual_report_finished','{"failure":"PRIVATE_ERROR"}'),
      ('three','manual_report','manual_report_future','{"system_id":{"owner":"PRIVATE"},"secret":"PRIVATE"}'),
      ('four','manual_report','manual_report_finished','"PRIVATE_LEGACY"'),
      ('five','system','system_created','{"name":"Public_100%"}');
    CREATE TABLE windows(id text, trigger text, system_id text, from_ts timestamptz, to_ts timestamptz);
    INSERT INTO windows VALUES ('one','manual','${system}',now() - interval '1 day',now());
    CREATE TABLE meta_results(window_id text, summary text);
    INSERT INTO meta_results VALUES ('one','PRIVATE_SUMMARY');
  `);
  for (const user of ['bob', 'alice']) {
    await db('sessions').insert({
      user_id: user, token_hash: createHash('sha256').update(user).digest('hex'),
      expires_at: new Date(Date.now() + 3600_000),
    });
  }
  const rawBefore = await db('audit_log').orderBy('id');
  await registerAuditRoutes(app);
  const request = (suffix: string, user = 'bob') => app.inject({
    method: 'GET', url: '/api/v1/audit-log' + suffix, headers: { authorization: 'Bearer ' + user },
  });
  const visible = async (suffix: string) => {
    const res = await request(suffix);
    assert.equal(res.statusCode, 200, res.body);
    assert.doesNotMatch(res.body, /owner|user:alice|event_count|83127|scores|it_security|0\.903|PRIVATE/);
    return res;
  };

  await t.test('only authorized readers see the actor, resource, timestamp, system and status', async () => {
    assert.equal((await request('', 'alice')).statusCode, 403);
    assert.equal((await request('/export', 'alice')).statusCode, 403);
    const list = (await visible('?resource_type=manual_report&actor=alice')).json();
    assert.equal(list.total, 6);
    const row = list.items.find((r: {id: number}) => r.id === 3);
    assert.equal(row.actor, 'alice');
    assert.equal(row.display_name, 'Alice');
    assert.equal(row.resource_id, 'one');
    assert.equal(row.action, 'manual_report_finished');
    assert.ok(row.at);
    assert.deepEqual(row.details, { status: 'done', system_id: system });
    const sorted = list.items.sort((a: {id: number}, b: {id: number}) => a.id - b.id);
    assert.deepEqual(sorted.map((r: {details: object}) => r.details), [
      { status: 'started', system_id: system }, { status: 'joined', system_id: system },
      { status: 'done', system_id: system }, { status: 'failed' }, { status: 'recorded' }, { status: 'finished' },
    ]);
  });
  await t.test('search, total and pages cannot probe hidden details', async () => {
    for (const term of ['it_security', '0.903', '83127', 'owner', 'user:alice', 'PRIVATE']) {
      const result = (await visible('?limit=1&search=' + encodeURIComponent(term))).json();
      assert.deepEqual(result, { items: [], page: 1, limit: 1, total: 0, total_pages: 0 });
    }
    const bySystem = (await visible('?limit=1&search=' + system)).json();
    assert.equal(bySystem.total, 3);
    assert.equal(bySystem.total_pages, 3);
    assert.equal(bySystem.items.length, 1);
    const normal = (await visible('?search=Public_100%25')).json();
    assert.equal(normal.total, 1);
    assert.deepEqual(normal.items[0].details, { name: 'Public_100%' });
  });
  await t.test('CSV and JSON exports use the same projection and filters', async () => {
    const csv = await visible('/export?format=csv&action=manual_report_finished');
    assert.equal(csv.body.split('\n').length, 4);
    assert.match(csv.body, /manual_report_finished,manual_report,one,/);
    assert.ok(csv.body.includes(system));
    assert.match(csv.body, /failed/);
    const json = (await visible('/export?format=json')).json();
    assert.equal(json.length, 7);
    assert.deepEqual(json.find((r: {id: number}) => r.id === 3).details, { status: 'done', system_id: system });
    assert.deepEqual(json.find((r: {id: number}) => r.id === 7).details, { name: 'Public_100%' });
    assert.deepEqual((await visible('/export?search=it_security')).json(), []);
    assert.equal((await visible('/export?format=csv&search=PRIVATE')).body.trimEnd().split('\n').length, 1);
  });
  await t.test('immutable receipts, owner results and principal checks are unchanged', async () => {
    assert.deepEqual(await db('audit_log').orderBy('id'), rawBefore);
    const report = await reportStatus(db, 'user:alice', system, 'one');
    assert.ok(report && 'scores' in report);
    assert.equal(report.status, 'done');
    assert.equal(report.event_count, 83127);
    assert.equal(report.scores.it_security.effective, 0.903);
    assert.equal(report.summary, 'PRIVATE_SUMMARY');
    assert.equal(await reportStatus(db, 'user:bob', system, 'one'), null);
  });
});
