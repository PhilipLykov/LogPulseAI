import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { closeDb, getDb } from '../../db/index.js';
import { computeNormalizedHash, normalizeEntry } from './normalize.js';
import { discoveryFields, postgresJson, storageFields } from './postgresText.js';
import { registerIngestRoutes } from './routes.js';
import { invalidateSourceCache } from './sourceMatch.js';

const at = '2026-05-19T03:23:55.108Z';

test('PostgreSQL projection preserves literal escapes, valid pairs and distinct nested keys', () => {
  const stats = { unicode_repaired: 0 };
  const raw = { literal: ['\\u0000', '\\ud800', '\\\\udfff', '🔭', '\n\t'] };
  const event = { message: '🔭\\u0000', timestamp: at, raw };
  const fields = storageFields(event, stats);
  assert.equal(fields.message, event.message);
  assert.equal(fields.raw, JSON.stringify(raw));
  assert.equal(stats.unicode_repaired, 0);
  const mixed = { ...raw, nested: [{ 'a\0': '🦉', 'a⟦U+0000⟧': true, 'a⟦U1+0000⟧': null,
    'a\\u0000': 3, '\udfff': ['\ud800', 'a\\\0', '\\\\\0', '␀'] }] };
  const output = JSON.parse(postgresJson(mixed));
  assert.deepEqual(output.literal, raw.literal);
  assert.deepEqual(output.nested, [{ 'a⟦U2+0000⟧': '🦉', 'a⟦U+0000⟧': true, 'a⟦U1+0000⟧': null,
    'a\\u0000': 3, '⟦U2+DFFF⟧': ['⟦U2+D800⟧', 'a\\⟦U2+0000⟧', '\\\\⟦U2+0000⟧', '␀'] }]);
  assert.equal(postgresJson(mixed), JSON.stringify(output));
  assert.equal(discoveryFields({ ...event, message: 'a'.repeat(511) + '🦉\0' }).message_sample, 'a'.repeat(511));
});

test('embedded PostgreSQL stores clean siblings, malformed messages and nested raw, then deduplicates replay', async t => {
  const pg = new PGlite(), db = getDb();
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text, values).then(res => cb(null, { ...res,
        command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  const cleanup: Array<() => void> = [];
  t.after(async () => {
    for (const fn of cleanup) fn();
    invalidateSourceCache();
    await closeDb();
    await pg.close();
  });
  await pg.exec(
    "CREATE TABLE app_config (key text PRIMARY KEY,value jsonb);" +
    "INSERT INTO app_config VALUES ('pipeline_config','{\"multiline_reassembly\":false}');" +
    "CREATE TABLE monitored_systems (id text,tz_offset_minutes int,tz_name text,event_source text);" +
    "INSERT INTO monitored_systems(id,event_source) VALUES ('s','postgresql');" +
    "CREATE TABLE log_sources (id text,system_id text,priority int,selector jsonb,parse_profile text);" +
    "INSERT INTO log_sources VALUES ('l','s',0,'{\"host\":\".*\"}',NULL);" +
    "CREATE TABLE events(id uuid PRIMARY KEY,system_id text,log_source_id text,connector_id uuid," +
    "received_at timestamptz,timestamp timestamptz,message text,severity varchar(32),host varchar(255)," +
    "source_ip varchar(45),service varchar(255),facility varchar(64),program varchar(255),trace_id varchar(128)," +
    "span_id varchar(128),raw jsonb,normalized_hash text,external_id varchar(255)," +
    "UNIQUE(normalized_hash,timestamp), UNIQUE(connector_id,external_id,timestamp));" +
    "CREATE TABLE discovery_buffer(host varchar(255),source_ip varchar(45),program varchar(255)," +
    "facility varchar(64),severity varchar(32),message_sample text,received_at timestamptz)"
  );
  // Confirm that the unsanitized witness fails on this PostgreSQL engine.
  await assert.rejects(pg.query('SELECT $1::text', ['a\0b']), { code: '22021' });
  let handler: any;
  const errors: string[] = [];
  await registerIngestRoutes({
    post(_path: string, _opts: unknown, fn: unknown) { handler = fn; },
    addHook(_event: string, fn: () => void) { cleanup.push(fn); },
    log: { warn() {}, error(message: string) { errors.push(message); }, debug() {} },
  } as unknown as FastifyInstance);
  const post = async (body: unknown) => {
    let status = 0;
    const res = await handler({ body, ip: '192.0.2.1' }, {
      code(n: number) { status = n; return this; }, send(value: unknown) { return value; },
    });
    assert.deepEqual(errors, []);
    return { status, ...res };
  };
  const sample = { timestamp: at, host: 'router', source_ip: '192.0.2.1' };
  const invalid = { ...sample, message: 'broken\0value' };
  const batch = [
    ...Array.from({ length: 100 }, (_, i) => ({ ...sample, message: 'clean ' + i })),
    invalid, { ...sample, message: 'broken␀value' }, { ...sample, message: 'broken\\u0000value' },
    { ...sample, message: 'uplink 🔭\udfff', program: 'edge\0', service: 's\0', trace_id: 't\0', span_id: 'p\0' },
    { ...sample, message: 'metadata', raw: { nested: [{ 'key\0': ['a\0', '\\u0000', '\ud800'] }] } },
    { ...sample, message: 'connector', connector_id: 'bad\0id', external_id: 'e\0', raw: { logpulse_invalid_ids: 1 } },
    { ...sample, message: 'last' }, invalid,
  ];
  const first = await post(batch);
  assert.deepEqual(first, { status: 200, accepted: 108, inserted: 107, duplicates: 1, rejected: 0, unicode_repaired: 4 });
  const digest = computeNormalizedHash(normalizeEntry(invalid)!, { system_id: 's', log_source_id: 'l' });
  assert.equal((await db('events').where({ normalized_hash: digest }).first()).message, 'broken␀value');
  assert.equal((await db('events').where({ message: 'broken␀value' })).length, 2);
  assert.equal((await db('events').where({ message: 'broken\\u0000value' })).length, 1);
  const damaged = await db('events').where({ message: 'uplink 🔭�' }).first();
  assert.deepEqual([damaged.program, damaged.service, damaged.trace_id, damaged.span_id], ['edge␀', 's␀', 't␀', 'p␀']);
  assert.deepEqual((await db('events').where({ message: 'metadata' }).first()).raw,
    { nested: [{ 'key⟦U+0000⟧': ['a⟦U+0000⟧', '\\u0000', '⟦U+D800⟧'] }] });
  const badId = await db('events').where({ message: 'connector' }).first();
  assert.deepEqual([badId.connector_id, badId.external_id], [null, null]);
  assert.deepEqual(badId.raw, { logpulse_invalid_ids: 1,
    logpulse_invalid_ids_: { connector_id: 'bad⟦U+0000⟧id', external_id: 'e⟦U+0000⟧' } });
  const waitForDiscovery = async (message_sample: string) => {
    for (let i = 0; i < 100; i++) {
      const row = await db('discovery_buffer').where({ message_sample }).first();
      if (row) return row;
      await delay(5);
    }
    assert.fail('Missing discovery sample');
  };
  assert.equal((await waitForDiscovery('uplink 🔭�')).program, 'edge␀');
  assert.deepEqual(await post(batch), { ...first, inserted: 0, duplicates: 108 });
  assert.equal((await db('events').select('id')).length, 107);
  await db('log_sources').delete();
  invalidateSourceCache();
  assert.equal((await post([{ ...sample, message: 'unknown\0', program: 'node\0' }])).status, 400);
  assert.equal((await waitForDiscovery('unknown␀')).program, 'node␀');
});
