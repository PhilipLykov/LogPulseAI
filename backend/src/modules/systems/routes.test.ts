import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { getDb, closeDb } from '../../db/index.js';
import { registerSystemRoutes } from './routes.js';

test('versioned system edits and deletes compare settings before any cascade', async t => {
  const pg = new PGlite();
  const db = getDb();
  const app = Fastify();
  t.after(async () => { await app.close(); await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text, values).then(result => cb(null, {
        ...result, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: result.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text, description text, retention_days int,
      event_source text, es_connection_id uuid, es_config jsonb, tz_name text, tz_offset_minutes int,
      created_at timestamptz, updated_at timestamptz);
    CREATE TABLE elasticsearch_connections(id uuid PRIMARY KEY);
    INSERT INTO elasticsearch_connections VALUES ('10000000-0000-4000-8000-000000000001');
    CREATE TABLE audit_log(id uuid, actor text, action text, resource_type text, resource_id text,
      details jsonb, ip text, user_id text, session_id text);
    CREATE TABLE log_sources(id uuid, system_id uuid);
    CREATE TABLE effective_scores(system_id uuid);
    CREATE TABLE windows(id uuid, system_id uuid);
    CREATE TABLE alert_history(system_id uuid);
    CREATE TABLE events(id uuid, system_id uuid);
    CREATE TABLE event_scores(event_id text);
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text);
    CREATE TABLE window_scan_cursors(system_id uuid PRIMARY KEY);
    CREATE TABLE meta_results(window_id uuid);
    CREATE TABLE findings(system_id uuid);
    CREATE TABLE normal_behavior_templates(system_id uuid);
    CREATE TABLE message_templates(system_id uuid);
    CREATE TABLE discovery_suggestions(merge_target_id uuid);
  `);
  // In-process HTTP only. Exercise the handlers as an authorized test client.
  app.addHook('onRoute', route => { route.preHandler = []; });
  await registerSystemRoutes(app);
  const base = '/api/v1/systems';
  const create = await app.inject({ method: 'POST', url: base, payload: {name: 'Router', retention_days: 30} });
  assert.equal(create.statusCode, 201);
  const {id, version} = create.json();
  assert.match(version, /^[a-f0-9]{64}$/);
  const url = base + '/' + id;
  const get = async () => (await app.inject({ method: 'GET', url })).json();
  const put = (payload: object) => app.inject({ method: 'PUT', url, payload });
  const remove = (expected: string) => app.inject({ method: 'DELETE', url: url + '?expected_version=' + expected });
  assert.equal((await get()).version, version);
  assert.equal((await app.inject({method: 'GET', url:base})).json()[0].version, version);
  for (const bad of [null, '', ' ', 4, ['v1']]) {
    assert.equal((await put({expected_version: bad, name: 'bad'})).statusCode, 400);
  }
  assert.equal((await remove('')).statusCode, 400);
  assert.equal((await remove('a&expected_version=b')).statusCode, 400);

  await db('window_scan_cursors').insert({system_id:id});
  const change = await put({expected_version: version, event_source: 'elasticsearch',
    es_connection_id: '10000000-0000-4000-8000-000000000001', es_config: {index_pattern:'unit-*'},
    tz_name: 'UTC', retention_days: 0});
  assert.equal(change.statusCode, 200);
  assert.equal((await db('window_scan_cursors')).length,0);
  const next = change.json().version;
  assert.notEqual(next, version);
  assert.equal((await get()).version, next);
  assert.equal((await put({expected_version: version, event_source:'postgresql',retention_days:30})).statusCode, 409);
  assert.equal((await remove(version)).statusCode, 409);
  assert.equal((await get()).event_source, 'elasticsearch');
  assert.equal((await get()).retention_days, 0);

  // A concurrent change can share the same stored timestamp.
  await db('monitored_systems').where({id}).update({es_config:JSON.stringify({index_pattern:'unit-*',query_filter:{term:{env:'other'}}})});
  assert.equal((await put({expected_version:next,description:'old draft'})).statusCode, 409);
  assert.equal((await remove(next)).statusCode, 409);
  assert.equal((await db('audit_log').where({action:'system_update'})).length, 1);
  // Older clients can still make partial edits.
  const legacy = await put({event_source:'postgresql',es_config:null,es_connection_id:null});
  assert.equal(legacy.statusCode, 200);
  const current = legacy.json().version;
  const edit = await put({expected_version:current, description:'reviewed'});
  assert.equal(edit.statusCode, 200);
  assert.equal(edit.json().tz_name, 'UTC');
  await db('events').insert({id, system_id:id});
  await db('log_sources').insert({id, system_id:id});
  assert.equal((await remove(current)).statusCode, 409);
  for (const table of ['events','log_sources']) assert.equal((await db(table)).length,1);
  assert.equal((await db('audit_log').where({action:'system_delete'})).length,0);
  assert.equal((await remove(edit.json().version)).statusCode,204);
  for (const table of ['events','log_sources','monitored_systems']) assert.equal((await db(table)).length,0);
});
