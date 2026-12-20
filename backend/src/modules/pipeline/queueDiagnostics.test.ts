import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { closeDb, getDb } from '../../db/index.js';
import { hashApiKey } from '../../middleware/apiKeys.js';
import { registerFeaturesRoutes } from '../features/routes.js';
import { scoringRetries } from './scoringRetries.js';
import { observeVectorWorker } from '../features/vectorHealth.js';
import { readQueueDiagnostics } from './queueDiagnostics.js';

test('pipeline queue diagnostics', async t => {
  // Replace the Knex transport before any query. Fastify inject uses no socket.
  const pg = new PGlite();
  const db = getDb();
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      pg.query(text, values).then(res => cb(null, {
        ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows,
      }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  const app = Fastify();
  t.after(async () => { await app.close(); await closeDb(); await pg.close(); });

  // Keep database now() fixed across the statements testing hour boundaries.
  await pg.exec(`
    BEGIN;
    CREATE TABLE api_keys(id text PRIMARY KEY, key_hash text, scope text, last_used_at timestamptz);
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb);
    CREATE TABLE monitored_systems(id text PRIMARY KEY, event_source text);
    CREATE TABLE windows(id text PRIMARY KEY, to_ts timestamptz);
    CREATE TABLE events(system_id text, "timestamp" timestamptz, received_at timestamptz,
                        scored_at timestamptz, acknowledged_at timestamptz);
    CREATE INDEX idx_events_system_ts ON events(system_id,"timestamp");
    CREATE INDEX idx_events_unscored ON events(system_id,"timestamp")
      WHERE scored_at IS NULL AND acknowledged_at IS NULL;
    CREATE TABLE analysis_jobs(window_id text PRIMARY KEY, system_id text, to_ts timestamptz,
      historical boolean DEFAULT false, held boolean DEFAULT false, available_at timestamptz DEFAULT now(),
      lease_id text, problem text);
    CREATE INDEX analysis_jobs_system_time ON analysis_jobs(system_id,to_ts,window_id) WHERE NOT held;
    CREATE TABLE analysis_turns(system_id text PRIMARY KEY, last_claim timestamptz);
    CREATE TABLE window_scan_cursors(system_id text PRIMARY KEY, scanned_until timestamptz);
    CREATE TABLE meta_results(window_id text, created_at timestamptz);
    CREATE INDEX idx_meta_results_created_at ON meta_results(created_at DESC);
    CREATE TABLE message_templates(last_scored_at timestamptz);
    CREATE INDEX idx_templates_last_scored ON message_templates(last_scored_at) WHERE last_scored_at IS NOT NULL;
  `);
  const read = () => readQueueDiagnostics(db);
  const check = (name: string, run: () => Promise<void>) => t.test(name, async () => {
    await pg.exec('SAVEPOINT example');
    try { await run(); } finally { await pg.exec('ROLLBACK TO SAVEPOINT example; RELEASE SAVEPOINT example'); }
  });

  await check('empty and ES-only installations do not report a quiet PostgreSQL stream', async () => {
    assert.equal((await read()).postgres.input, 'not_applicable');
    await pg.exec(`
      INSERT INTO monitored_systems VALUES ('es','elasticsearch');
      INSERT INTO events VALUES ('es',now(),now(),NULL,NULL);
      INSERT INTO analysis_jobs(window_id,system_id,to_ts) VALUES ('es-work','es',now()-interval '3 minutes');
    `);
    const d = await read();
    assert.equal(d.postgres.input, 'not_applicable');
    assert.equal(d.postgres.oldest_pending_event_at, null);
    assert.equal(d.postgres.sample.latest_score_age_seconds, null);
    assert.equal(d.oldest_active_window_age_seconds, 180);
  });

  await check('no input in the last hour is separate from a recorded pause and an expired pause', async () => {
    await pg.exec(`
      INSERT INTO monitored_systems VALUES ('pg',NULL);
      INSERT INTO events VALUES
        ('pg',now()-interval '61 minutes',now(),NULL,NULL), ('pg',now()+interval '1 second',now(),NULL,NULL);
      INSERT INTO app_config VALUES ('llm_provider_health', jsonb_build_object(
        'state','paused','pause_until',now()+interval '5 minutes','reason','quota','message','private error'));
    `);
    const d = await read();
    assert.equal(d.postgres.input, 'no_events_in_period');
    assert.equal(d.postgres.latest_event_at, null);
    assert.equal(d.postgres.oldest_pending_event_age_seconds, null);
    assert.equal(d.provider_pause?.reason, 'quota');
    assert.doesNotMatch(JSON.stringify(d), /private error/);
    await pg.exec("UPDATE app_config SET value = value || jsonb_build_object('pause_until',now())");
    assert.equal((await read()).provider_pause, null);
  });

  await check('sampling stays bounded per system while the oldest pending event uses the whole hour', async () => {
    await pg.exec(`
      INSERT INTO monitored_systems VALUES ('a','postgresql'), ('b',NULL), ('es','elasticsearch');
      INSERT INTO events SELECT 'a',now()-n*interval '1 second',now(),NULL,NULL FROM generate_series(1,250) n;
      INSERT INTO events VALUES
        ('a',now()-interval '1 hour',now(),NULL,NULL),
        ('a',now()-interval '15 minutes',now(),now(),NULL),
        ('a',now()-interval '58 minutes',now(),NULL,now()),
        ('b',now(),now(),now()-interval '8 seconds',NULL),
        ('es',now(),now(),now(),NULL);
    `);
    const d = await read();
    assert.equal(d.postgres.systems, 2);
    assert.equal(d.postgres.input, 'events_in_period');
    assert.equal(d.postgres.sample.events, d.postgres.sample.newest_per_system_limit + 1);
    assert.equal(d.postgres.sample.latest_score_age_seconds, 8);
    assert.equal(d.postgres.oldest_pending_event_age_seconds, 3600);
    assert.deepEqual(d.postgres.oldest_pending_event_at, d.period_start);
    await pg.exec(`
      UPDATE events SET scored_at=now() WHERE system_id='a' AND "timestamp"=now()-interval '1 hour';
      UPDATE events SET scored_at=now() WHERE system_id='a' AND "timestamp"=now()-interval '1 second';
    `);
    const next = await read();
    assert.equal(next.postgres.oldest_pending_event_age_seconds, 250);
    assert.equal(next.postgres.sample.latest_score_age_seconds, 0);
  });

  await check('historical, held, old and future jobs do not mask current leased or deferred work', async () => {
    await pg.exec(`
      INSERT INTO monitored_systems VALUES ('a','postgresql');
      INSERT INTO analysis_jobs(window_id,system_id,to_ts,historical,held) VALUES
        ('history','a',now()-interval '55 minutes',true,false),
        ('hold','a',now()-interval '54 minutes',false,true),
        ('old','a',now()-interval '2 days',false,false),
        ('future','a',now()+interval '1 second',false,false);
      INSERT INTO analysis_jobs(window_id,system_id,to_ts,lease_id,available_at) VALUES
        ('lease','a',now()-interval '15 minutes','busy',now()+interval '5 minutes'),
        ('defer','a',now()-interval '10 minutes',NULL,now()+interval '1 minute');
      INSERT INTO analysis_turns VALUES ('a',now()-interval '3 seconds');
      INSERT INTO window_scan_cursors VALUES ('a',now()-interval '20 seconds');
      INSERT INTO message_templates VALUES (now()-interval '2 seconds'), (now()+interval '1 day');
      INSERT INTO windows VALUES ('old',now()-interval '2 days');
      INSERT INTO meta_results VALUES ('old',now());
    `);
    const d = await read();
    assert.equal(d.oldest_active_window_age_seconds, 900);
    const age = (v: Date) => (Number(d.observed_at) - Number(v)) / 1000;
    assert.equal(age(d.progress.last_claim_at), 3);
    assert.equal(age(d.progress.scanned_until), 20);
    assert.equal(age(d.progress.last_template_score_at), 2);
    assert.equal(age(d.progress.last_meta_at), 0);
    assert.equal(age(d.progress.last_meta_window_end), 172800);
    await pg.exec("DELETE FROM analysis_jobs WHERE window_id='lease'");
    assert.equal((await read()).oldest_active_window_age_seconds, 600);
    await pg.exec("DELETE FROM analysis_jobs WHERE window_id='defer'");
    assert.equal((await read()).oldest_active_window_age_seconds, null);
  });

  await check('only AI config readers see diagnostics and a failed probe leaves the existing queue available', async () => {
    await registerFeaturesRoutes(app);
    const url = '/api/v1/pipeline-config';
    const admin = randomUUID(), ingest = randomUUID();
    await db('api_keys').insert([
      { id: 'one', key_hash: hashApiKey(admin), scope: 'admin' },
      { id: 'two', key_hash: hashApiKey(ingest), scope: 'ingest' },
    ]);
    const get = (key: string) => app.inject({ method: 'GET', url, headers: { 'x-api-key': key } });
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
    assert.equal((await get(ingest)).statusCode, 403);
    await pg.exec(`
      INSERT INTO monitored_systems VALUES ('pg','postgresql');
      INSERT INTO analysis_jobs(window_id,system_id,to_ts) VALUES ('ready','pg',now());
    `);
    scoringRetries(db).defer('pg','policy',[{ templateId:'private-id' }]);
    const monitor = observeVectorWorker(db);
    const now=Date.now();
    for(const ms of [120_000,60_000,0]) {
      monitor.health.failed({code:'22021',message:'private-sql'},'template',now-ms);
    }
    const denied=await get(ingest);
    assert.equal(denied.statusCode,403);
    assert.doesNotMatch(denied.body,/vector_index|stalled|private-sql/);
    const response = await get(admin);
    assert.equal(response.statusCode, 200);
    const { queue, config } = response.json();
    assert.equal(queue.ready, 1);
    assert.equal(queue.diagnostics.vector_index.state,'stalled');
    assert.equal(queue.diagnostics.vector_index.reason,'encoding');
    assert.equal(queue.diagnostics.vector_index.failures,3);
    assert.doesNotMatch(response.body,/private-sql|22021/);
    assert.equal(queue.diagnostics.provider_pause,null);
    monitor.stop();
    assert.equal((await get(admin)).json().queue.diagnostics.vector_index,undefined);
    assert.equal(queue.diagnostics.scoring_retries.templates,1);
    assert.equal(queue.diagnostics.scoring_retries.systems,1);
    assert.ok(Date.parse(queue.diagnostics.scoring_retries.next_at)>Date.now());
    assert.ok(!response.body.includes('private-id'));
    assert.equal(queue.diagnostics.oldest_active_window_age_seconds, 0);
    assert.equal(queue.diagnostics.postgres.input, 'no_events_in_period');
    assert.ok(config.window_minutes);
    await pg.exec('DROP TABLE message_templates');
    const fallback = await get(admin);
    assert.equal(fallback.statusCode, 200);
    assert.deepEqual(fallback.json().queue, { ...queue, diagnostics: null });
  });
});
