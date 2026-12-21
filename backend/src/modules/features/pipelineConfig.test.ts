import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { closeDb, getDb } from '../../db/index.js';
import { hashApiKey } from '../../middleware/apiKeys.js';
import { registerFeaturesRoutes } from './routes.js';

test('pipeline settings through the authenticated API', async t => {
  const pg = new PGlite();
  const db = getDb();
  const app = Fastify();
  const original = process.env.LOGPULSE_SCORE_MODE;
  delete process.env.LOGPULSE_SCORE_MODE;
  t.after(async () => {
    if (original === undefined) delete process.env.LOGPULSE_SCORE_MODE;
    else process.env.LOGPULSE_SCORE_MODE = original;
    await app.close();
    await closeDb();
    await pg.close();
  });
  let competingInsert: Record<string, unknown> | undefined;
  const sql: string[] = [];
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      const execute = async () => {
        sql.push(text.trim());
        // PGlite has one session. Reproduce the visibility of a rival's
        // first commit after SELECT found no row and before our INSERT.
        if (competingInsert && /insert into "app_config"/i.test(text)) {
          await pg.query("INSERT INTO app_config VALUES ('pipeline_config', $1::jsonb)", [JSON.stringify(competingInsert)]);
          competingInsert = undefined;
        }
        const result = await pg.query(text, values);
        return { ...result, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: result.affectedRows };
      };
      execute().then(result => cb(null, result), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb);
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
      source_ip text, log_source_id text, connector_id uuid);
    CREATE TABLE es_event_metadata(es_event_id text, system_id text, event_timestamp timestamptz,
      scored_at timestamptz, acknowledged_at timestamptz);
    CREATE TABLE event_scores(event_id text, criterion_id int, score_type text, score real, created_at timestamptz, reason_codes jsonb);
    CREATE TABLE normal_behavior_templates(system_id text, enabled bool, host_pattern text,
      program_pattern text, pattern_regex text);
  `);
  const token = randomUUID();
  await db('api_keys').insert({ id: 'admin', key_hash: hashApiKey(token), scope: 'admin' });
  await registerFeaturesRoutes(app);
  const req = { url: '/api/v1/pipeline-config', headers: { 'x-api-key': token } };
  const get = async () => {
    const res = await app.inject({ ...req, method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const put = async (payload: object, expected = 200) => {
    const res = await app.inject({ ...req, method: 'PUT', payload });
    assert.equal(res.statusCode, expected, res.body);
    return res.json();
  };
  const saved = async () => (await db('app_config').where({ key: 'pipeline_config' }).first())?.value;
  const audits = async () => (await db('audit_log')).length;
  const recalcs = () => sql.filter(s => /UPDATE effective_scores/i.test(s)).length;
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  const settle = async () => {
    await turn(); // let the setImmediate worker acquire its connection
    const pool = db.client.pool;
    for (let i = 0; i < 1000 && (pool.numUsed() || pool.numPendingAcquires()); i++) await turn();
    assert.equal(pool.numUsed() + pool.numPendingAcquires(), 0);
  };
  const initial = await get();
  const config_version = initial.config_version;

  await t.test('general settings omit the provider key and reject direct changes to managed fields', async () => {
    await db('app_config').insert({key:'openai_api_key',value:JSON.stringify('synthetic-test-value')});
    const internal = ['topology:revision','topology:role:a:b','topology:history:a:b','analysis_modules:example','custom_modules:example','ack-recalc:example','ack-refresh:*','ack-revision:example','alert-followup:example','normal_skip_format'];
    for (const key of internal) await db('app_config').insert({key, value:1});
    const url = '/api/v1/config';
    const res = await app.inject({...req, url, method:'GET'});
    assert.equal(res.statusCode,200);
    assert.ok(!Object.hasOwn(res.json(),'openai_api_key'));
    assert.doesNotMatch(res.body,/synthetic-test-value/);
    for (const key of internal) assert.ok(!Object.hasOwn(res.json(),key));
    for (const key of ['pipeline_config','openai_api_key','llm_provider_health',...internal]) {
      const write = await app.inject({...req,url,method:'PUT',payload:{key,value:'unmanaged'}});
      assert.equal(write.statusCode,400);
    }
    assert.equal((await db('app_config').where({key:'openai_api_key'}).first()).value, 'synthetic-test-value');
    for (const key of internal) {
      assert.equal((await db('app_config').where({key}).first()).value,1);
      await db('app_config').where({key}).del();
    }
    await db('app_config').where({key:'openai_api_key'}).del();
  });

  await t.test('defaults, key order and queue activity do not invalidate a revision', async () => {
    assert.equal(config_version, createHash('sha256').update(JSON.stringify(initial.defaults)).digest('hex'));
    await pg.exec("INSERT INTO analysis_jobs(window_id,system_id,to_ts) VALUES ('w','s',now())");
    const busy = await get();
    assert.equal(busy.queue.ready, 1);
    assert.equal(busy.config_version, config_version);
    await db('app_config').insert({ key: 'pipeline_config',
      value: { effective_score_meta_weight: '0.70', pipeline_min_interval_minutes: '15', window_minutes: '5' } });
    assert.equal((await get()).config_version, config_version);
    await db('app_config').update({ value: { scoring_limit_per_run: 2100 } });
    const legacy = await get();
    assert.equal(legacy.config.scoring_chunk_size, 2100);
    assert.notEqual(legacy.config_version, config_version);
    await db('app_config').update({ value: { scoring_chunk_size: 2100 } });
    assert.equal((await get()).config_version, legacy.config_version);
    await db('app_config').del();
  });

  await t.test('empty store stays empty for stale, invalid and unchanged submissions', async () => {
    await put({ config_version: null, window_minutes: 15 }, 409);
    await put({ config_version, pipeline_max_interval_minutes: 10 }, 400);
    await put({ config_version, effective_score_meta_weight: '0.70', queue: {}, unknown: true });
    assert.equal(await saved(), undefined);
    assert.equal(await audits(), 0);
  });

  await t.test('first writer wins even if two clients both observed an empty row', async () => {
    competingInsert = { window_minutes: 7, future_setting: true };
    await put({ config_version, effective_score_meta_weight: 0.8 }, 409);
    assert.equal(competingInsert, undefined);
    assert.deepEqual(await saved(), { window_minutes: 7, future_setting: true });
    assert.equal(await audits(), 0);
    await db('app_config').del();
    competingInsert = { pipeline_min_interval_minutes: 50 };
    await put({ pipeline_max_interval_minutes: 30 }, 400);
    assert.deepEqual(await saved(), { pipeline_min_interval_minutes: 50 });
    await db('app_config').del();
    competingInsert = { window_minutes: 9 };
    await put({ normalize_sql_statements: true });
    assert.deepEqual(await saved(), { window_minutes: 9, normalize_sql_statements: true });
    await db('app_config').del();
  });

  await t.test('locked partial writes preserve other options and reject stale tokens', async () => {
    await put({ config_version, scoring_limit_per_run: 2500, unexpected: 42 });
    const next = await get();
    assert.notEqual(next.config_version, config_version);
    assert.deepEqual(await saved(), { scoring_chunk_size: 2500 });
    const start = sql.length;
    await put({ config_version: next.config_version, pipeline_min_interval_minutes: '30' });
    const statements = sql.slice(start).join(' ');
    assert.match(statements, /BEGIN.*FOR UPDATE.*UPDATE "app_config".*COMMIT/i);
    const count = await audits();
    await put({ config_version: next.config_version, effective_score_meta_weight: 0.8 }, 409);
    await put({ pipeline_max_interval_minutes: 20 }, 400);
    await put({ pipeline_min_interval_minutes: 30, effective_score_mode: 'blend' });
    assert.equal(await audits(), count);
    assert.deepEqual(await saved(), { scoring_chunk_size: 2500, pipeline_min_interval_minutes: 30 });
    await settle();
    assert.equal(recalcs(), 0);
  });

  await t.test('only effective policy changes recalculate scores, after commit', async () => {
    await pg.exec(`
      INSERT INTO monitored_systems VALUES ('s','postgresql');
      INSERT INTO windows VALUES ('w','s',now()-interval '5 minutes',now(),'time');
      INSERT INTO events(id,system_id,"timestamp",scored_at,message)
        VALUES ('e','s',now()-interval '1 minute',now(),'Observed');
      INSERT INTO event_scores(event_id,criterion_id,score_type,score) VALUES ('e',6,'event',1);
      INSERT INTO effective_scores VALUES ('w','s',6,0.5,1,0.65,now());
    `);
    const effective = async () => (await db('effective_scores').first()).effective_value;
    process.env.LOGPULSE_SCORE_MODE = 'blend';
    await put({ effective_score_mode: 'guarded' });
    await settle();
    assert.equal(recalcs(), 0);
    const start = sql.length;
    await put({ effective_score_meta_weight: 0.8 });
    await settle();
    assert.equal(recalcs(), 1);
    assert.equal(await effective(), 0.6);
    // The lateral evidence scan must precede the expansion to six criteria.
    assert.match(sql.slice(start).join(' '), /per_window AS MATERIALIZED\s*\(/i);
    assert.match(sql.slice(start).join(' '), /COMMIT[\s\S]*UPDATE effective_scores[\s\S]*COMMIT/i);
    await put({ effective_score_meta_weight: '0.80' });
    await settle();
    assert.equal(recalcs(), 1);
    delete process.env.LOGPULSE_SCORE_MODE;
    await put({ effective_score_mode: 'blend' });
    await settle();
    assert.equal(recalcs(), 2);
    await put({ effective_score_mode: 'guarded' });
    await settle();
    assert.equal(recalcs(), 3);
    assert.equal(await effective(), 0.8);
  });

  await t.test('dashboard edits use the current version, reject invalid input and preserve unrelated settings', async () => {
    const dash = { ...req, url: '/api/v1/dashboard-config' };
    const load = async () => (await app.inject({ ...dash, method:'GET' })).json();
    const save = async (payload:object, status=200) => {
      const response = await app.inject({ ...dash, method:'PUT', payload });
      assert.equal(response.statusCode, status, response.body);
      return response.json();
    };
    const first=await load();
    const auditCount=await audits();
    assert.match(first.version,/^[0-9a-f]{64}$/);
    for (const invalid of [true, [50], 70.5, '50.5', null, -1, 10001]) {
      await save({reeval_max_events:invalid},400);
    }
    await save({reeval_window_days:true},400);
    await save({reeval_window_days:0.5},400);
    await save({reeval_window_days:1,expected_version:[]},400);
    await save({unknown:1},400);
    const write=await save({expected_version:first.version,reeval_window_days:'12'});
    assert.notEqual(first.version,write.version);
    assert.equal(write.config.reeval_window_days,12);
    await save({expected_version:first.version,reeval_window_days:7},409);
    assert.deepEqual(await load(),write);
    assert.equal((await app.inject({...req,url:'/api/v1/config',method:'PUT',
      payload:{key:'dashboard_config',value:first.defaults}})).statusCode,400);
    const partial=await save({reeval_max_events:100});
    assert.equal(partial.config.reeval_window_days,12);
    await save({expected_version:partial.version,reeval_max_events:100});
    assert.equal(await audits(),auditCount+2);
    assert.deepEqual((await save({...first.defaults,expected_version:partial.version})).config,first.defaults);
  });
});
