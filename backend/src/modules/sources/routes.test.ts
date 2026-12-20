import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { closeDb, getDb } from '../../db/index.js';
import { up, down } from '../../db/migrations/041_source_description.js';
import { invalidateRoleCache } from '../../middleware/permissions.js';
import { invalidateSourceCache, matchSource } from '../ingest/sourceMatch.js';
import { registerSourceRoutes } from './routes.js';

test('source retries and version checks through authenticated HTTP handlers', async t => {
  const pg = new PGlite();
  const db = getDb();
  const app = Fastify();
  // PGlite has one physical session. Let the Knex pool serialize transactions
  // even when multiple HTTP requests are waiting to acquire a connection.
  db.client.pool.min = 0;
  db.client.pool.max = 1;
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (error: unknown, result?: unknown) => void) {
      pg.query(text, values).then(r => cb(null, {
        ...r, rowCount: r.affectedRows, command: text.trim().split(/\s/)[0].toUpperCase(),
      }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => {
    invalidateRoleCache();
    invalidateSourceCache();
    await app.close();
    await closeDb();
    await pg.close();
  });
  const a = randomUUID(), b = randomUUID(), external = randomUUID(), owner = randomUUID();
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  await pg.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY, username text, role text, is_active boolean DEFAULT true);
    CREATE TABLE sessions(id uuid DEFAULT gen_random_uuid(), user_id uuid, token_hash text, expires_at timestamptz);
    CREATE TABLE api_keys(id uuid, name text, scope text, key_hash text, last_used_at timestamptz);
    CREATE TABLE role_permissions(role_name text, permission text);
    INSERT INTO role_permissions VALUES ('manager','systems:view'), ('manager','systems:manage'), ('reader','systems:view');
    INSERT INTO users(id,username,role) VALUES ('${owner}','alice','manager'),
      (gen_random_uuid(),'bob','manager'), (gen_random_uuid(),'reader','reader');
    INSERT INTO api_keys(id,name,scope,key_hash) VALUES ('${owner}','test-key','admin','${hash('local-key')}');
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, event_source text);
    INSERT INTO monitored_systems VALUES ('${a}','postgresql'), ('${b}','postgresql'), ('${external}','elasticsearch');
    CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems,
      label text,selector jsonb,priority int,parse_profile text,created_at timestamptz,updated_at timestamptz);
    CREATE TABLE audit_log(id uuid PRIMARY KEY,actor text,action text,resource_type text,resource_id text,
      details jsonb,ip text,user_id uuid,session_id uuid);
  `);
  for (const { username, id } of await db('users')) {
    for (const token of [username, username + '-renewed']) {
      await db('sessions').insert({ user_id: id, token_hash: hash(token), expires_at: new Date(Date.now() + 3600_000) });
    }
  }
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.headers['x-drop-response'] && reply.statusCode === 201) {
      reply.code(503);
      return JSON.stringify({ error: 'Gateway lost the response' });
    }
    return payload;
  });
  await registerSourceRoutes(app);
  const api = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', suffix = '', payload?: object, actor = 'alice', drop = false) =>
    app.inject({ method, url: '/api/v1/sources' + suffix, payload, headers: {
      ...(actor === 'key' ? { 'x-api-key': 'local-key' } : { authorization: 'Bearer ' + actor }),
      ...(drop ? { 'x-drop-response': '1' } : {}),
    } });
  const audit = (resource_id: string, action: string) => db('audit_log').where({ resource_id, action });
  const post = { system_id: a, label: 'Gateway', selector: { host: '^lab$', source_ip: '192.0.2.11' },
    priority: 17, parse_profile: 'nginx_access', request_id: randomUUID() };
  const match = (source_ip: string) => matchSource(db, { host: 'lab', source_ip } as any);

  await t.test('invalid keys, profiles, priorities, owners and unauthorized writes create no receipts', async () => {
    for (const patch of [{ request_id: null }, { request_id: 2 }, { request_id: 'not-a-uuid' },
      { request_id: '00000000-0000-5000-8000-000000000001' }, { parse_profile: 'unknown' },
      { selector: { pid: '999' } }, { priority: -1 }, { system_id: external },
      { selector: {program:'sshd[1234]'} }, { selector: {host:'web|'} },
      ...['|web','a||b','a|$','^|b','(?:a|)','(?:(?:|b)c)','a'.repeat(511)+'|','a'.repeat(513)]
        .map(host => ({selector: {host}}))]) {
      assert.equal((await api('POST', '', { ...post, ...patch })).statusCode, 400);
    }
    assert.equal((await api('POST', '', post, 'reader')).statusCode, 403);
    assert.equal((await db('log_sources')).length, 0);
    assert.equal((await db('audit_log')).length, 0);
  });

  await t.test('preserves explicit alternatives, escaped pipes, character classes and anchored regexes', async () => {
    const selector = [{host:'^(?:Сервер|test)$'}, {host:'[|]'}, {host:'a\\|'}, {program:'^test[1234]$'}];
    const result = await api('POST', '', {...post,selector,request_id:randomUUID()});
    assert.equal(result.statusCode,201);
    const source = result.json();
    assert.deepEqual(source.selector,selector);
    assert.equal((await api('PUT','/'+source.id,{selector:{host:'foo|'}})).statusCode,400);
    assert.deepEqual((await api('GET','/'+source.id)).json().selector,selector);
    await api('DELETE','/'+source.id);
    await db('audit_log').where({resource_id:source.id}).del();
  });

  await t.test('503 after commit and a refreshed session replay only the original operation', async () => {
    assert.equal(await match('192.0.2.11'), null);
    const supplied = randomUUID();
    const lost = await api('POST', '', { ...post, id: supplied }, 'alice', true);
    assert.equal(lost.statusCode, 503, lost.body);
    const first = await db('log_sources').first();
    assert.notEqual(first.id, supplied);
    assert.notEqual(first.id, post.request_id);
    assert.equal((await match('192.0.2.11'))?.log_source_id, first.id);
    const replay = await api('POST', '', { ...post, label: ' Gateway ', request_id: post.request_id.toUpperCase(),
      selector: { source_ip: '192.0.2.11', host: '^lab$' } }, 'alice-renewed');
    assert.equal(replay.statusCode, 201, replay.body);
    assert.equal(replay.json().id, first.id);
    assert.match(replay.json().version, /^[a-f0-9]{64}$/);
    assert.deepEqual((await api('GET', '/' + first.id)).json(), replay.json());
    assert.deepEqual((await api('GET', '?system_id=' + a)).json(), [replay.json()]);
    assert.deepEqual(await db('log_sources'), [first]);
    const log = await audit(first.id, 'source_create');
    assert.equal(log.length, 1);
    assert.equal(log[0].user_id, owner);
    assert.equal(log[0].actor, 'alice');
    assert.equal(log[0].details.label, post.label);
    assert.equal(JSON.stringify(log).includes(post.request_id), false);
    assert.equal(JSON.stringify(log).includes('192.0.2.11'), false);
    for (const patch of [{ system_id: b }, { label: 'changed' }, { priority: 0 }, { parse_profile: null },
      { selector: [{ host: '^other$' }] }]) {
      const clash = await api('POST', '', { ...post, ...patch });
      assert.equal(clash.statusCode, 409, clash.body);
    }
    assert.equal((await db('audit_log')).length, 1);
  });

  await t.test('owners have separate request namespaces, including user and API key with the same UUID', async () => {
    const body = { ...post, system_id: b, selector: { host: '^other$' } };
    const [r1, r2] = await Promise.all([api('POST', '', body, 'bob'), api('POST', '', body, 'bob')]);
    assert.equal(r1.statusCode, 201, r1.body);
    assert.deepEqual(r1.json(), r2.json());
    assert.equal((await audit(r1.json().id, 'source_create')).length, 1);
    const key = await api('POST', '', body, 'key');
    assert.equal(key.statusCode, 201, key.body);
    assert.notEqual(key.json().id, r1.json().id);
    assert.deepEqual((await api('POST', '', body, 'key')).json(), key.json());
    assert.equal((await audit(key.json().id, 'source_create')).length, 1);
    assert.equal((await db('log_sources')).length, 3);
  });

  await t.test('a stale form cannot overwrite another edit or invalidate the winning route', async () => {
    const [initial] = (await api('GET', '?system_id=' + a)).json();
    const path = '/' + initial.id;
    const updated = await api('PUT', path, { selector: { source_ip: '192.0.2.12' } }, 'bob');
    assert.equal(updated.statusCode, 200, updated.body);
    assert.notEqual(updated.json().version, initial.version);
    assert.equal((await match('192.0.2.12'))?.log_source_id, initial.id);
    const stale = await api('PUT', path, { ...post, expected_version: initial.version, label: 'Old form' });
    assert.equal(stale.statusCode, 409);
    assert.equal((await api('POST', '', post)).statusCode, 409);
    assert.equal((await api('POST', '', { ...post, selector: updated.json().selector })).statusCode, 409);
    assert.equal(await match('192.0.2.11'), null);
    assert.equal((await match('192.0.2.12'))?.log_source_id, initial.id);
    assert.deepEqual((await api('GET', path)).json(), updated.json());
    const expected_version = updated.json().version;
    for (const patch of [{ parse_profile: 'not-real' }, { priority: -3 }, { expected_version: null }]) {
      assert.equal((await api('PUT', path, { expected_version, ...patch })).statusCode, 400);
    }
    assert.equal((await audit(initial.id, 'source_update')).length, 1);
    const writes = await Promise.all(['Change A', 'Change B'].map(label =>
      api('PUT', path, { expected_version, label })));
    assert.deepEqual(writes.map(r => r.statusCode).sort(), [200, 409]);
    const winner = writes.find(r => r.statusCode === 200)!.json();
    assert.notEqual(winner.version, expected_version);
    assert.deepEqual((await api('GET', path)).json(), winner);
    assert.equal((await audit(initial.id, 'source_update')).length, 2);
    const remove = (version:string) => api('DELETE', path + '?expected_version=' + version);
    assert.equal((await remove('')).statusCode, 400);
    assert.equal((await remove(winner.version + '&expected_version=' + winner.version)).statusCode, 400);
    assert.equal((await remove(expected_version)).statusCode, 409);
    assert.equal((await remove(initial.version)).statusCode, 409);
    assert.equal((await match('192.0.2.12'))?.log_source_id, initial.id);
    assert.equal((await audit(initial.id, 'source_delete')).length, 0);
    assert.deepEqual((await api('GET', path)).json(), winner);
    assert.equal((await remove(winner.version)).statusCode, 204);
    assert.equal((await remove(winner.version)).statusCode, 404);
    assert.equal((await audit(initial.id, 'source_delete')).length, 1);
    assert.equal(await match('192.0.2.12'), null);
    assert.equal((await api('POST', '', post)).statusCode, 409);
    assert.equal((await api('GET', path)).statusCode, 404);
  });

  await t.test('a receipt failure rolls back creation and an unkeyed legacy request still works', async () => {
    const body = { ...post, label: 'Receipt check', request_id: randomUUID() };
    await pg.exec("ALTER TABLE audit_log ADD CONSTRAINT test_failure CHECK (details->>'label' <> 'Receipt check')");
    assert.equal((await api('POST', '', body)).statusCode, 500);
    assert.equal((await db('log_sources').where({ label: body.label })).length, 0);
    await pg.exec('ALTER TABLE audit_log DROP CONSTRAINT test_failure');
    assert.equal((await api('POST', '', body)).statusCode, 201);
    const legacy = await api('POST', '', { system_id: a, label: 'Legacy', selector: { host: 'legacy' } });
    assert.equal(legacy.statusCode, 201, legacy.body);
    assert.equal((await audit(legacy.json().id, 'source_create')).length, 1);
  });

  await t.test('nullable descriptions preserve old versions and request receipts across migration', async () => {
    const body = { ...post, label: 'Pre-migration', request_id: randomUUID() };
    const old = (await api('POST', '', body)).json();
    assert.equal(old.description, null);
    // Legacy six-field version, computed independently of the new handler.
    assert.equal(old.version, hash(JSON.stringify([
      old.id, body.system_id, body.label, body.priority, body.parse_profile, body.selector,
    ])));
    await up(db);
    assert.deepEqual((await api('GET', '/' + old.id)).json(), old);
    assert.deepEqual((await api('POST', '', { ...body, description: null })).json(), old);
    assert.equal((await api('POST', '', { ...body, description: 'Different' })).statusCode, 409);
  });

  await t.test('source context is trimmed, versioned, replay-safe, and excluded from audit', async () => {
    const note = 'Shared database for production. Backups run overnight.';
    const body = { ...post, label: 'Shared store', description: '  ' + note + '\n', request_id: randomUUID() };
    const created = await api('POST', '', body);
    assert.equal(created.statusCode, 201, created.body);
    const source = created.json();
    const path = '/' + source.id;
    assert.equal(source.description, note);
    assert.deepEqual((await api('POST', '', { ...body, description: note })).json(), source);
    assert.equal((await api('POST', '', { ...body, description: null })).statusCode, 409);
    assert.equal((await api('GET', '?system_id=' + a)).json().find((s: { id: string }) => s.id === source.id).description, note);
    const edit = { description: 'Private note about incident dependencies', expected_version: source.version };
    assert.equal((await api('PUT', path, edit, 'reader')).statusCode, 403);
    const updated = await api('PUT', path, edit);
    assert.equal(updated.statusCode, 200, updated.body);
    assert.notEqual(updated.json().version, source.version);
    assert.equal((await api('PUT', path, { expected_version: source.version, label: 'Stale' })).statusCode, 409);
    assert.equal((await api('DELETE', path + '?expected_version=' + source.version)).statusCode, 409);
    assert.equal((await api('POST', '', body)).statusCode, 409);
    const legacy = await api('PUT', path, { label: 'New name', selector: { host: '^private-host$' } });
    assert.equal(legacy.json().description, edit.description);
    assert.equal((await api('GET', path)).json().description, edit.description);
    for (const description of ['  \n', null]) {
      assert.equal((await api('PUT', path, { description: edit.description })).statusCode, 200);
      assert.equal((await api('PUT', path, { description })).json().description, null);
    }
    assert.equal((await api('DELETE', path)).statusCode, 204);
    const entries = await db('audit_log').where({ resource_id: source.id });
    assert.ok(entries.some(entry => entry.details.description_changed));
    assert.ok(entries.some(entry => entry.details.selector_changed));
    assert.equal(JSON.stringify(entries).includes('private-host'), false);
    assert.equal(JSON.stringify(entries).includes(note), false);
    assert.equal(JSON.stringify(entries).includes(edit.description), false);
  });

  await t.test('description length is measured in Unicode characters and rejected input cannot change a source', async () => {
    const description = '\u{1F4BE}'.repeat(2000);
    const body = { ...post, label: 'Boundary', description, request_id: randomUUID() };
    const created = await api('POST', '', body);
    assert.equal(created.statusCode, 201, created.body);
    const path = '/' + created.json().id;
    assert.equal(created.json().description, description);
    for (const bad of [false, 1, [], {}, 'x'.repeat(2001), description + 'x', 'a\0b', '\uD800']) {
      const result = await api('POST', '', { ...body, description: bad, request_id: randomUUID() });
      assert.equal(result.statusCode, 400);
      assert.equal((await api('PUT', path, { description: bad })).statusCode, 400);
    }
    assert.deepEqual((await api('GET', path)).json(), created.json());
    assert.equal((await audit(created.json().id, 'source_update')).length, 0);
    await down(db);
    assert.equal((await api('GET', path)).json().description, null);
  });
});
