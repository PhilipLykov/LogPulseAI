import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import { registerDashboardRoutes } from '../dashboard/routes.js';
import { registerEventRoutes } from './routes.js';

test('event details and proof references identify both system and event', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text, values).then((res: any) => cb(null, {
        ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  const uuid = 'a0222222-2222-4222-a222-222222222222';
  const timestamp = '2026-01-01T00:00:00.123Z';
  await pg.exec(`
    CREATE TABLE monitored_systems(id text PRIMARY KEY,event_source text,es_connection_id text,es_config jsonb);
    INSERT INTO monitored_systems VALUES
      ('a','elasticsearch','a','{"index_pattern":"a"}'),('b','elasticsearch','b','{"index_pattern":"b"}'),
      ('broken','elasticsearch',NULL,NULL),('pg','postgresql',NULL,NULL),('pg2','postgresql',NULL,NULL);
    CREATE TABLE es_event_metadata(system_id text,es_event_id text,acknowledged_at timestamptz,event_timestamp timestamptz,
      PRIMARY KEY(system_id,es_event_id));
    INSERT INTO es_event_metadata VALUES
      ('a','shared',NULL,'${timestamp}'),('b','shared',now(),NULL),('a','${uuid}',NULL,'${timestamp}'),
      ('a','reused',now(),'2020-01-01');
    CREATE TABLE events(id uuid,system_id text,timestamp timestamptz,host text,source_ip text,severity text,
      program text,message text,acknowledged_at timestamptz,PRIMARY KEY(id,timestamp));
    INSERT INTO events(id,system_id,timestamp,message) VALUES
      ('${uuid}','pg',now(),'postgres'),('${uuid}','pg2',now()-interval '1 hour','other'),
      ('${uuid}','a',now()-interval '2 hours','old PG event');
  `);
  const fetched: string[] = [];
  t.mock.method(EsEventSource.prototype, 'getSystemEvents',
    async (systemId: string, opts: { event_ids?: string[]; limit: number }) => {
      fetched.push(systemId);
      const result = (opts.event_ids ?? ['shared']).flatMap(id => {
        const row = { id, system_id: systemId, timestamp, message: 'external', acknowledged_at: 'stale' };
        if (id === 'foreign') return [{ ...row, system_id: 'b' }];
        if (id === 'unexpected') return [{ ...row, id: 'shared' }];
        if (id === 'duplicate') return [row, row];
        if (id === 'missing') return [];
        return [row];
      });
      return result.slice(0, opts.limit);
    });
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const register = (path: string, _: unknown, handler: any) => handlers.set(path, handler);
  const app = { get: register, post: register, put: register, log: { warn() {}, error() {} } };
  await registerEventRoutes(app as any);
  await registerDashboardRoutes(app as any);
  const call = async (path: string, request: object, expected: number) => {
    let status = 200;
    const result = await handlers.get('/api/v1/' + path)!(request, {
      code(n: number) { status = n; return this; }, send(body: unknown) { return body; },
    });
    assert.equal(status, expected, JSON.stringify(result));
    return result;
  };
  const byIds = (body: object, status = 200) => call('events/by-ids', { body }, status);
  const proof = (id: string, event_ids?: unknown, status = 200) => call('systems/:id/events',
    { params: { id }, query: { event_ids, limit: '1' } }, status);

  await t.test('legacy lookup keeps each ACK with its own system, including ES UUIDs', async () => {
    const { events } = await byIds({ ids: ['shared', uuid] });
    assert.equal(events.length, 5);
    assert.deepEqual(events.filter((e: any) => e.acknowledged_at).map((e: any) => e.system_id), ['b']);
    assert.equal(events.find((e: any) => e.id === uuid && e.system_id === 'a').message, 'external');
  });
  await t.test('scoping excludes other owners and never infers the backend from an ID', async () => {
    fetched.length = 0;
    const { events } = await byIds({ ids: ['shared', uuid, uuid], system_id: 'a' });
    assert.equal(events.length, 2);
    assert.ok(events.every((e: any) => e.system_id === 'a' && !e.acknowledged_at && e.message === 'external'));
    const pgRows = await byIds({ ids: [uuid], system_id: 'pg' });
    assert.deepEqual(pgRows.events.map((e: any) => e.message), ['postgres']);
    assert.equal((await proof('pg', uuid))[0].message, 'postgres');
    assert.deepEqual(fetched, ['a']);
    assert.equal((await proof('a', 'shared'))[0].acknowledged_at, null);
    assert.ok((await proof('b', 'shared'))[0].acknowledged_at);
    assert.equal((await proof('a'))[0].id, 'shared');
    assert.deepEqual(await proof('a', 'missing'), []);
  });
  await t.test('malformed or unknown selectors never become unfiltered reads', async () => {
    fetched.length = 0;
    for (const value of [null, '', ' ', 'bad:id', 'shared,bad:id', 'shared,,ok', ['shared']]) {
      await proof('a', value, 400);
    }
    await proof('pg', 'shared', 400);
    await proof('missing', uuid, 404);
    await proof('broken', uuid, 503);
    await byIds({ ids: ['shared'], systemId: 'a' }, 400);
    await byIds({ ids: ['shared', 'bad:id'], system_id: 'a' }, 400);
    await byIds({ ids: ['shared'], system_id: null }, 400);
    await byIds({ ids: ['shared'], system_id: 'missing' }, 404);
    await byIds({ ids: [uuid], system_id: 'broken' }, 503);
    assert.deepEqual(fetched, []);
  });
  await t.test('wrong owner, ID, stale timestamp and duplicate references fail closed', async () => {
    for (const id of ['foreign', 'unexpected', 'reused', 'duplicate']) {
      await byIds({ ids: [id], system_id: 'a' }, 409);
      await proof('a', id, 409);
    }
    await db('events').insert({ system_id: 'pg', id: uuid, timestamp });
    await byIds({ ids: [uuid], system_id: 'pg' }, 409);
    await proof('pg', uuid, 409);
  });
});
