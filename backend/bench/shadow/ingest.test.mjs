// node --test bench/shadow/ingest.test.mjs (Node 24), or node --import tsx --test ...
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import * as current from '../../src/modules/ingest/normalize.ts';
import { ingest } from './ingest.mjs';

// Compile normal Knex PG queries, but run them in a single in-memory session.
// These are the relevant constraints from migrations 001, 006, 014, 018, 021 and 029.
async function database(t) {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  db.client.acquireRawConnection = async () => ({
    query({ text, values }, callback) {
      pg.query(text, values).then(result => callback(null, {
        ...result, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: result.affectedRows,
      }), callback);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { await db.destroy(); await pg.close(); });
  await pg.exec('CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name varchar(255) NOT NULL, ' +
    "description text NOT NULL, event_source text DEFAULT 'postgresql');" +
    'CREATE TABLE log_sources(id uuid PRIMARY KEY, system_id uuid NOT NULL REFERENCES monitored_systems,' +
    ' label varchar(255) NOT NULL, selector jsonb NOT NULL);' +
    'CREATE TABLE app_config(key varchar(128) PRIMARY KEY, value jsonb NOT NULL);' +
    "INSERT INTO app_config VALUES ('token_optimization','{}'),('w_meta','0.7');" +
    'CREATE TABLE events(id uuid NOT NULL, system_id uuid NOT NULL, log_source_id uuid NOT NULL,' +
    ' "timestamp" timestamptz NOT NULL, received_at timestamptz NOT NULL, message text NOT NULL,' +
    ' severity varchar(32), host varchar(255), source_ip varchar(45), service varchar(255), facility varchar(64),' +
    ' program varchar(255), trace_id varchar(128), span_id varchar(128), external_id varchar(255),' +
    ' connector_id uuid, raw jsonb, scored_at timestamptz, normalized_hash varchar(128) NOT NULL,' +
    ' PRIMARY KEY(id, "timestamp"), UNIQUE(normalized_hash, "timestamp")) PARTITION BY RANGE ("timestamp");' +
    'CREATE TABLE events_default PARTITION OF events DEFAULT;');
  return db;
}

const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const system_id = uuid(1), log_source_id = uuid(2);
const timestamp = '2026-12-19T08:30:00.123456Z', received_at = '2026-12-19T08:30:10.123Z';
const saved = {
  id: uuid(3), system_id, log_source_id, received_at, timestamp,
  message: 'ERROR: stored text', severity: 'notice', normalized_hash: 'old', host: 'node01',
  source_ip: '192.0.2.5', service: 'agent', program: 'app', facility: 'user',
  connector_id: uuid(7), scored_at: timestamp, raw: { extra: 'not an original event' },
};

test('isolated paired import', async t => {
  const db = await database(t);
  await t.test('metadata, JSONB overrides, filter secrets, ignore production integrations', async () => {
    const system = { id: system_id, name: 'new', event_source: 'elasticsearch' };
    const frame = {
      systems: [{ ...system, name: 'old' }, system],
      sources: [{ id: log_source_id, system_id, label: 'source', selector: { password: 'drop' } }],
      settings: [
        { key: 'api_key', value: 'drop' }, { key: 'criterion_guide_password', value: 'drop' },
        { key: 'w_meta', value: 1 }, { key: 'token_optimization', value: { scoring_batch_size: 12 } },
        { key: 'pipeline_config', value: '{"window_minutes":5,"api_key":"drop"}' },
        { key: 'privacy_config', value: { filter_api_keys: true, custom_patterns: [
          { pattern: 'abc', replacement: '***', password: 'drop' }] } },
        { key: 'scoring_system_prompt', value: 'score "input"' },
        { key: 'criterion_guideline_anomaly', value: 'alias' },
        { key: 'criterion_guide_it_security', value: 'guide' },
      ],
    };
    assert.equal((await ingest(db, frame, current)).inserted, 0);
    assert.deepEqual(await db('monitored_systems').first(), {
      id: system_id, name: 'new', description: '', event_source: 'postgresql',
    });
    assert.deepEqual((await db('log_sources').first()).selector, {});
    const config = Object.fromEntries((await db('app_config')).map(({ key, value }) => [key, value]));
    assert.deepEqual(config, {
      w_meta: 0.7, token_optimization: { scoring_batch_size: 12 }, pipeline_config: { window_minutes: 5 },
      privacy_config: { filter_api_keys: true, custom_patterns: [{ pattern: 'abc', replacement: '***' }] },
      scoring_system_prompt: 'score "input"', criterion_guide_anomaly: 'alias', criterion_guide_it_security: 'guide',
    });
  });

  await t.test('raw ECS, stored fallback and both dedup constraints', async () => {
    const raw = { event: { original: 'service state' }, log: { level: 'info' }, level: 50,
      timestamp: '2020-01-01', system_id: uuid(9), connector_id: uuid(10), api_key: 'drop' };
    const frame = { events: [saved, { ...saved, id: uuid(4), raw }, { ...saved, id: uuid(5) }] };
    const copy = structuredClone(frame);
    const result = await ingest(db, frame, current);
    assert.ok(result.ms >= 0);
    assert.deepEqual({ ...result, ms: 0 }, { inserted: 2, raw: 1, fallback: 1, skipped: 1, ms: 0 });
    assert.deepEqual(frame, copy);
    const [first, second] = await db('events').orderBy('id').select('*',
      db.raw('to_char("timestamp", \'US\') as us'));
    assert.equal(first.message, saved.message);
    assert.equal(first.severity, 'notice');
    assert.equal(first.normalized_hash, current.computeNormalizedHash({ ...saved, connector_id: null }, saved));
    assert.equal(second.system_id, system_id);
    assert.equal(second.log_source_id, log_source_id);
    assert.equal(second.id, uuid(4));
    assert.equal(second.us, '123456');
    assert.equal(second.received_at.toISOString(), received_at);
    assert.equal(second.message, 'service state');
    assert.equal(second.severity, 'error');
    assert.equal(second.connector_id, null);
    assert.equal(second.scored_at, null);
    assert.equal(second.raw, null);
    await db('events').where({ id: saved.id }).update({ scored_at: received_at });
    const overlap = await ingest(db, { events: [...frame.events, { ...saved, message: 'changed' }] }, current);
    assert.equal(overlap.inserted, 0);
    assert.equal(overlap.raw + overlap.fallback, 0);
    assert.equal((await db('events').where({ id: saved.id }).first()).scored_at.toISOString(), received_at);
  });

  await t.test('partial, oversized, malformed or redacted originals preserve saved fields', async () => {
    const originals = ['{', { message: 'x', program: 'x'.repeat(256) }, { msg: 'unmasked' }, { msg: ' ' }];
    const events = originals.map((raw, i) =>
      ({ ...saved, id: uuid(50 + i), raw, message: 'log ***REDACTED*** ' + i }));
    events[1].message = 'too long';
    events.push({ ...saved, id: uuid(60), raw: '{"body":"health","severity":"debug"}' });
    const result = await ingest(db, { events }, current);
    assert.equal(result.fallback, 4);
    assert.equal(result.raw, 1);
  });

  await t.test('a late PG failure rolls back earlier batches, then retry succeeds', async () => {
    const events = Array.from({ length: 402 }, (_, i) =>
      ({ ...saved, id: uuid(i + 100), message: 'health ' + i, raw: null }));
    await assert.rejects(ingest(db, { events: [...events, { ...saved, id: 'invalid' }] }, current),
      error => error.code === '22P02' && !error.message.includes(saved.message) && !error.detail);
    assert.equal(await db('events').where({ id: uuid(100) }).first(), undefined);
    assert.equal((await ingest(db, { events }, current)).fallback, 402);
  });
});
