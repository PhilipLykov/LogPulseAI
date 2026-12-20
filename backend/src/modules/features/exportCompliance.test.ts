import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { closeDb, getDb } from '../../db/index.js';
import { invalidateRoleCache } from '../../middleware/permissions.js';
import { runDueScheduledReports, runScheduledReportNow } from '../alerting/scheduledReports.js';
import { registerScoresRoutes } from '../scores/routes.js';
import { registerFeaturesRoutes } from './routes.js';
import { complianceDigest } from './exportCompliance.js';

test('shared compliance exports never publish requester-only reports', async t => {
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
  const deliveries: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://reports.invalid/test');
    deliveries.push(JSON.parse(String(init.body)).body);
    return new Response(null, { status: 204 });
  });
  const now = Date.now();
  const from = new Date(now - 3600_000).toISOString();
  const to = new Date(now - 60_000).toISOString();
  await pg.exec(`
    CREATE TABLE sessions(token_hash text, user_id text, expires_at timestamptz);
    CREATE TABLE users(id text, username text, role text, is_active boolean);
    CREATE TABLE role_permissions(role_name text, permission text);
    INSERT INTO role_permissions VALUES ('exporter','compliance:export'), ('exporter','dashboard:view');
    CREATE TABLE audit_log(resource_id text, resource_type text, action text, details jsonb, at timestamptz DEFAULT now());
    INSERT INTO audit_log(resource_id,resource_type,action,details) VALUES
      ('PRIVATE_ID','manual_report','manual_report_started','{"system_id":"a","owner":"user:alice"}'),
      ('PRIVATE_ID','manual_report','manual_report_finished','{"event_count":1}');
    CREATE TABLE app_config(key text, value jsonb);
    CREATE TABLE monitored_systems(id text, name text);
    INSERT INTO monitored_systems VALUES ('a','Alpha'), ('b','Beta');
    CREATE TABLE windows(id text PRIMARY KEY, system_id text, trigger text,
      from_ts timestamptz DEFAULT '${from}', to_ts timestamptz DEFAULT '${to}');
    INSERT INTO windows(id,system_id,trigger) VALUES
      ('PRIVATE_ID','a','manual'), ('PRIVATE_PENDING','a','manual'), ('PRIVATE_OTHER','b','manual'),
      ('auto','a','time'), ('count','a','count'), ('pending','a','time'), ('other','b','time');
    INSERT INTO windows VALUES ('outside','a','time',now() - interval '2 days','${to}');
    CREATE TABLE meta_results(id serial, window_id text, created_at timestamptz DEFAULT now(),
      summary text, findings jsonb, recommended_action text, analysis_confidence real);
    INSERT INTO meta_results(window_id,summary,findings,recommended_action,analysis_confidence) VALUES
      ('PRIVATE_ID','PRIVATE_SUMMARY','["PRIVATE_FINDING"]','PRIVATE_ACTION',0.93),
      ('PRIVATE_OTHER','PRIVATE_OTHER','[]',NULL,NULL),
      ('auto','PUBLIC','["shared finding"]','shared action',0.75),
      ('other','OTHER_SYSTEM','[]',NULL,NULL), ('count','COUNT_WINDOW','[]',NULL,NULL);
    CREATE TABLE effective_scores(window_id text, system_id text, criterion_id int,
      effective_value real, meta_score real, max_event_score real);
    INSERT INTO effective_scores VALUES ('PRIVATE_ID','a',1,0.99,0.99,0.99),
      ('auto','a',1,0.5,0.25,0.75), ('auto','b',2,0.99,0.99,0.99);
    CREATE TABLE notification_channels(id text, type text, config jsonb, enabled boolean);
    INSERT INTO notification_channels VALUES ('sink','webhook','{"url":"https://reports.invalid/test"}',true);
    CREATE TABLE scheduled_reports(id text, name text, channel_id text, schedule text, report_type text,
      filters jsonb, last_run_at timestamptz, next_run_at timestamptz, enabled boolean);
    INSERT INTO scheduled_reports SELECT kind, kind, 'sink', '0 * * * *', kind,
      '{"system_ids":["a"]}'::jsonb, NULL, now() - interval '1 hour', true
      FROM unnest(ARRAY['summary','json','csv']) kind;
    CREATE TABLE export_jobs(id uuid, type text, params jsonb, status text, file_path text,
      error_message text, created_at timestamptz, completed_at timestamptz);
  `);
  for (const user of ['alice', 'bob', 'denied']) {
    await db('users').insert({ id: user, username: user, is_active: true, role: user === 'denied' ? 'limited' : 'exporter' });
    await db('sessions').insert({
      user_id: user, token_hash: createHash('sha256').update(user).digest('hex'), expires_at: new Date(now + 3600_000),
    });
  }
  await registerFeaturesRoutes(app);
  await registerScoresRoutes(app);
  const request = (user: string, type: string, system_ids?: string[]) => app.inject({
    method: 'POST', url: '/api/v1/export/compliance', headers: { authorization: 'Bearer ' + user },
    payload: { from, to, type, system_ids },
  });

  await t.test('the owner can still read the private window while another exporter cannot', async () => {
    const read = (user: string) => app.inject({
      method: 'GET', url: '/api/v1/windows/PRIVATE_ID/meta', headers: { authorization: 'Bearer ' + user },
    });
    const res = await read('alice');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().summary, 'PRIVATE_SUMMARY');
    assert.equal((await read('bob')).statusCode, 404);
  });
  await t.test('HTTP role checks and JSON, including unfiltered exports', async () => {
    assert.equal((await request('denied', 'json')).statusCode, 403);
    const res = await request('alice', 'json');
    assert.equal(res.statusCode, 200, res.body);
    assert.doesNotMatch(res.body, /PRIVATE|(?<![\d.])0\.990*(?!\d)/);
    const { records } = res.json();
    assert.deepEqual(records.map((r: {window_id: string}) => r.window_id), ['auto', 'count', 'other', 'pending']);
    assert.deepEqual(records[0].scores, {
      it_security: { effective: 0.5, severity: 'HIGH', meta: 0.25, max_event: 0.75 },
    });
    assert.deepEqual(records[0].findings, ['shared finding']);
    assert.deepEqual(records[3].scores, {});
  });
  await t.test('filtered CSV under a different account preserves public rows and UTC timestamps', async () => {
    const res = await request('bob', 'csv', ['a']);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.body.split('\r\n').length, 4);
    assert.ok(res.body.includes(`Alpha,${from},${to},0.500,`));
    assert.match(res.body, /PUBLIC,shared finding,shared action/);
    assert.doesNotMatch(res.body, /PRIVATE|Beta|(?<![\d.])0\.990*(?!\d)/);
  });
  await t.test('Telegram reports count only the public scope, including pending windows, and use the correct owner', async () => {
    const params = {type:'csv' as const, from, to, system_ids:['a']};
    assert.equal(await complianceDigest(db,params),'1/3 windows scored · peak 50% · IT Security · Alpha');
    assert.equal(await complianceDigest(db,{...params,type:'json',system_ids:['b']}),'0/1 windows scored');
    assert.equal(await complianceDigest(db,{...params,system_ids:['c']}),'No automatic windows');
  });
  await t.test('cron and run-now use the same visibility rules before webhook delivery', async () => {
    await runScheduledReportNow(db, 'summary');
    assert.equal(await runDueScheduledReports(db), 2);
    assert.equal(deliveries.length, 3);
    for (const body of deliveries) {
      assert.match(body, /PUBLIC/);
      assert.match(body, /COUNT_WINDOW/);
      // UTC seconds such as 30.991 must not be interpreted as the score 0.99.
      assert.doesNotMatch(body, /PRIVATE|OTHER_SYSTEM|Beta|(?<![\d.])0\.990*(?!\d)/);
    }
    assert.equal((await db('export_jobs').where({ status: 'done' })).length, 3);
  });
  await t.test('malformed saved scopes do not silently send data for all systems', async () => {
    const before = deliveries.length;
    for (const filters of ['{broken', { system_ids: 'a' }, { system_ids: [''] }]) {
      await db('scheduled_reports').where({ id: 'json' }).update({ filters: JSON.stringify(filters) });
      await assert.rejects(runScheduledReportNow(db, 'json'), /Invalid scheduled report/);
    }
    assert.equal(deliveries.length, before);
  });
});
