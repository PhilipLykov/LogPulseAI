// Run after building the backend. Uses only a private disposable loopback PG16.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { temporaryDatabase } from './pg16.mjs';
import { getDb, closeDb } from '../dist/db/index.js';
import { hashApiKey } from '../dist/middleware/apiKeys.js';
import { registerFeaturesRoutes } from '../dist/modules/features/routes.js';
const { db, close, version } = await temporaryDatabase();
const app = Fastify();
try {
  Object.assign(getDb().client, {
    acquireConnection: () => db.client.acquireConnection(),
    releaseConnection: c => db.client.releaseConnection(c),
  });
  await db.raw(`
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb NOT NULL);
    CREATE FUNCTION widen_race() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.12); RETURN NEW; END $$;
    CREATE TRIGGER widen BEFORE INSERT OR UPDATE ON app_config
      FOR EACH ROW EXECUTE FUNCTION widen_race();
    CREATE TABLE audit_log(id uuid, actor text, action text, resource_type text, resource_id text,
      details jsonb, ip text, user_id text, session_id text);
    CREATE TABLE api_keys(id text PRIMARY KEY, key_hash text, scope text, last_used_at timestamptz);
    CREATE TABLE analysis_jobs(window_id text, system_id text, to_ts timestamptz, held bool DEFAULT false,
      historical bool DEFAULT false, available_at timestamptz DEFAULT now(), lease_id text, problem text);
    CREATE TABLE monitored_systems(id text, event_source text);
    CREATE TABLE analysis_turns(system_id text, last_claim timestamptz);
    CREATE TABLE window_scan_cursors(system_id text, scanned_until timestamptz);
    CREATE TABLE message_templates(last_scored_at timestamptz);
    CREATE TABLE meta_results(window_id text, created_at timestamptz);
    CREATE TABLE windows(id text, system_id text, from_ts timestamptz, to_ts timestamptz, trigger text);
    CREATE TABLE effective_scores(window_id text, system_id text, criterion_id int, meta_score real,
      max_event_score real, effective_value real, updated_at timestamptz);
    CREATE TABLE events(id text, system_id text, "timestamp" timestamptz, received_at timestamptz,
      scored_at timestamptz, acknowledged_at timestamptz, host text, program text, message text,
      source_ip text, log_source_id text);
    CREATE TABLE es_event_metadata(es_event_id text, system_id text, event_timestamp timestamptz,
      scored_at timestamptz, acknowledged_at timestamptz);
    CREATE TABLE event_scores(event_id text, criterion_id int, score_type text, score real,reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE normal_behavior_templates(system_id text, enabled bool, host_pattern text,
      program_pattern text, pattern_regex text);
  `);
  const token = randomUUID();
  await db('api_keys').insert({ id: 'admin', key_hash: hashApiKey(token), scope: 'admin' });
  await registerFeaturesRoutes(app);
  const req = { url: '/api/v1/pipeline-config', headers: { 'x-api-key': token } };
  const get = async () => {
    const res = await app.inject({ ...req, method: 'GET' });
    assert.equal(res.statusCode, 200);
    return res.json();
  };
  const put = payload => app.inject({ ...req, method: 'PUT', payload });
  const trials = [];
  for (let i = 0; i < 2; i++) {
    const { config_version } = await get();
    assert.match(config_version, /^[a-f0-9]{64}$/);
    const replies = await Promise.all([1,2,3,4].map(x =>
      put({config_version, window_minutes: 10 + 10*i + x})));
    const status = replies.map(r => r.statusCode);
    assert.deepEqual(status.slice().sort(), [200,409,409,409]);
    assert.equal((await get()).config.window_minutes, 11 + 10*i + status.indexOf(200));
    trials.push(status);
  }
  const merged = await Promise.all([put({ pipeline_min_interval_minutes: 8 }),
    put({ pipeline_max_interval_minutes: 90 })]);
  assert.deepEqual(merged.map(r => r.statusCode),[200,200]);
  const { config } = await get();
  assert.equal(config.pipeline_min_interval_minutes,8);
  assert.equal(config.pipeline_max_interval_minutes,90);
  assert.equal((await db('audit_log').select('*')).length,4);
  console.log('MEASUREMENTS',JSON.stringify({version,trials,merged:true,audits:4}));
} finally {
  await app.close();
  await closeDb();
  await close();
}
