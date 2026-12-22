import { describe, it, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { up } from '../../db/migrations/036_analysis_queue.js';
import { up as addDeferral } from '../../db/migrations/038_analysis_deferral.js';
import { claimAnalysisJob, completeAnalysisJob } from '../pipeline/analysisQueue.js';
import { classifyLlmHttpError } from './llmErrors.js';
import assert from 'node:assert/strict';
import {
  isLlmPaused,
  getLlmHealth,
  repairPoisonedZeroScores,
  recordLlmFailure,
  recordLlmSuccess,
  resumeLlmProvider,
  ZERO_SCORE_WINDOW_SUMMARY,
  POISON_REPAIR_LOOKBACK_DAYS,
  POISON_REPAIR_BATCH_SIZE,
  type LlmProviderHealth,
} from './llmCircuit.js';

const HEALTH_OK: LlmProviderHealth = {
  state: 'ok',
  reason: null,
  message: '',
  pause_until: null,
  last_error_at: null,
  consecutive_failures: 0,
  recovered_at: null,
};

describe('isLlmPaused', () => {
  it('is not paused when health is ok', () => {
    assert.equal(isLlmPaused(HEALTH_OK, Date.parse('2026-09-17T12:00:00Z')), false);
  });

  it('is paused while pause_until is in the future', () => {
    const health: LlmProviderHealth = {
      ...HEALTH_OK,
      state: 'paused',
      reason: 'quota',
      pause_until: '2026-09-17T12:10:00Z',
    };
    assert.equal(isLlmPaused(health, Date.parse('2026-09-17T12:00:00Z')), true);
  });

  it('is not paused after pause_until', () => {
    const health: LlmProviderHealth = {
      ...HEALTH_OK,
      state: 'paused',
      reason: 'quota',
      pause_until: '2026-09-17T11:00:00Z',
    };
    assert.equal(isLlmPaused(health, Date.parse('2026-09-17T12:00:00Z')), false);
  });
});

describe('quota poison recovery v2 constants', () => {
  it('uses the skip_zero_score_meta routine summary so poisoned windows can be found', () => {
    assert.match(ZERO_SCORE_WINDOW_SUMMARY, /scored as routine/);
  });

  it('repairs a 7-day lookback matching the dashboard score window', () => {
    assert.equal(POISON_REPAIR_LOOKBACK_DAYS, 7);
  });

  it('updates events in small batches so startup can bind HTTP first', () => {
    assert.equal(POISON_REPAIR_BATCH_SIZE, 2000);
    assert.ok(POISON_REPAIR_BATCH_SIZE < 50_000);
  });
});

const healthKey = 'llm_provider_health';
const quota = classifyLlmHttpError(429, '{"error":{"code":"insufficient_quota"}}');
const auth = classifyLlmHttpError(401, '{"error":{"code":"invalid_api_key"}}');

async function circuitDb(t: TestContext) {
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  t.after(async () => { await db.destroy(); await pg.close(); });
  let interleave: LlmProviderHealth | undefined;
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      if (/^\s*CREATE/.test(text) && !values.length) {
        pg.exec(text).then(() => cb(null, { rows: [] }), cb);
        return;
      }
      pg.query(text, values).then(async res => {
        // Deterministically commit a competing failure after the optimistic
        // read, before the success handler can lock the shared health row.
        if (interleave && text.startsWith('select "value" from "app_config"') && !text.includes('for update')) {
          const next = interleave;
          interleave = undefined;
          await pg.query('UPDATE app_config SET value=$1::jsonb WHERE key=$2', [JSON.stringify(next), healthKey]);
        }
        cb(null, { ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows });
      }).catch(cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  await pg.exec([
    'CREATE TABLE app_config(key text PRIMARY KEY, value jsonb NOT NULL)',
    'CREATE TABLE message_templates(last_scored_at timestamptz, cached_scores jsonb)',
    'CREATE TABLE events(id uuid PRIMARY KEY, timestamp timestamptz, scored_at timestamptz, acknowledged_at timestamptz, system_id uuid)',
    'CREATE TABLE event_scores(event_id text, score_type text, score real, criterion_id int, reason_codes jsonb, created_at timestamptz)',
    'CREATE TABLE monitored_systems(id uuid PRIMARY KEY)',
    'CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid REFERENCES monitored_systems, to_ts timestamptz, trigger text)',
    'CREATE TABLE meta_results(window_id uuid PRIMARY KEY REFERENCES windows, summary text NOT NULL)',
    'CREATE TABLE effective_scores(window_id uuid REFERENCES windows, effective_value real)',
  ].join(';'));
  await db.transaction(up);
  await addDeferral(db);
  return { db, failAfterRead: (health: LlmProviderHealth) => { interleave = health; } };
}

describe('concurrent provider recovery', () => {
  it('backs off once per wave of parallel quota failures and once per unsuccessful probe', async t => {
    const { db } = await circuitDb(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const started = now - 500;
    const wave = await Promise.all(Array.from({ length: 5 },
      (_, i) => recordLlmFailure(db, quota, started + i)));
    const first = wave[0];
    for (const result of wave) assert.deepEqual(result, first);
    assert.equal(first.consecutive_failures, 1);
    assert.equal(Date.parse(first.pause_until!), now + 120_000);
    now += 30_000;
    assert.deepEqual(await recordLlmFailure(db, quota, now), first);
    assert.deepEqual(await recordLlmFailure(db, quota), first);
    now = Date.parse(first.pause_until!) + 10;
    assert.deepEqual(await recordLlmFailure(db, quota, started), first);
    const probe = await recordLlmFailure(db, quota, Date.parse(first.pause_until!));
    assert.equal(probe.consecutive_failures, 2);
    assert.equal(Date.parse(probe.pause_until!), now + 240_000);
    assert.deepEqual(await recordLlmFailure(db, quota, now), probe);
    const rejected = await recordLlmFailure(db, auth, now);
    assert.equal(rejected.reason, 'auth');
    assert.equal(rejected.consecutive_failures, 3);
    assert.equal(Date.parse(rejected.pause_until!), now + 900_000);
    assert.deepEqual(await recordLlmFailure(db, auth, now), rejected);
    assert.deepEqual(await recordLlmFailure(db, quota, started), rejected);
  });

  it('ignores failures older than the successful probe but keeps failures started during the probe', async t => {
    const { db } = await circuitDb(t);
    await db('app_config').insert({key:'llm_quota_recovery_v2',value:{done:true}});
    const now = Date.now();
    const older = now - 200_000;
    const probe = now - 2_000;
    await db('app_config').insert({key:healthKey,value:{
      ...HEALTH_OK,state:'paused',reason:'quota',consecutive_failures:2,
      last_error_at:new Date(older+500).toISOString(),pause_until:new Date(probe-10).toISOString(),
    }});
    await recordLlmSuccess(db, probe);
    const recovered = await getLlmHealth(db);
    assert.equal(recovered.state, 'ok');
    assert.deepEqual(await recordLlmFailure(db, quota, older), recovered);
    assert.deepEqual(await recordLlmFailure(db, auth, older), recovered);
    const fresh = await recordLlmFailure(db, quota, probe + 1);
    assert.equal(fresh.state, 'paused');
    assert.equal(fresh.consecutive_failures, 1);
    assert.deepEqual(await recordLlmFailure(db, auth, older), fresh);
  });

  it('quota repair protects exact PG and ES exclusions without treating unrelated zeroes as protected',async t=>{
    const {db}=await circuitDb(t);
    await db.raw(`CREATE TABLE es_event_metadata(
      es_event_id text, system_id uuid, event_timestamp timestamptz, scored_at timestamptz,
      acknowledged_at timestamptz, created_at timestamptz DEFAULT now());`);
    await db.raw(`INSERT INTO events(id,system_id,timestamp,scored_at)
      SELECT gen_random_uuid(),gen_random_uuid(),now(),now() FROM generate_series(1,2)`);
    await db.raw(`INSERT INTO es_event_metadata(es_event_id,system_id,event_timestamp,scored_at)
      SELECT i::text,gen_random_uuid(),now(),now() FROM generate_series(1,2) i`);
    await db.raw(`INSERT INTO event_scores(event_id,criterion_id,score,score_type,reason_codes,created_at)
      (SELECT id::text,1,0,'normal_skip_v1',jsonb_build_array('pg',system_id,extract(epoch FROM timestamp)),scored_at
         FROM events LIMIT 1)
      UNION ALL
      (SELECT es_event_id,1,0,'normal_skip_v1',jsonb_build_array('es',system_id,extract(epoch FROM event_timestamp),repeat('a',64)),scored_at
         FROM es_event_metadata LIMIT 1)`);
    const result=await repairPoisonedZeroScores(db);
    assert.deepEqual([result.eventsReopened,result.esEventsReopened],[1,1]);
    const protectedIds=[...(await db('events').whereNotNull('scored_at').pluck('id')),
      ...(await db('es_event_metadata').whereNotNull('scored_at').pluck('es_event_id'))];
    assert.deepEqual(protectedIds.sort(),(await db('event_scores').pluck('event_id')).sort());
  });

  it('healthy or repeated resume does not purge valid templates or change recovery timestamps', async t => {
    const { db, failAfterRead } = await circuitDb(t);
    const cached = { operational_risk: 0.6 };
    await db('message_templates').insert({last_scored_at:new Date(), cached_scores:cached});
    const healthy = await resumeLlmProvider(db);
    assert.equal(healthy.cleared,0);
    assert.equal(healthy.health.manual_resume_at,undefined);
    assert.equal(healthy.repair.skipped,true);
    await db('app_config').insert({key:'llm_quota_recovery_v2',value:{done:true}});
    const paused = await recordLlmFailure(db,quota);
    const later = {...paused,reason:auth.kind,consecutive_failures:2};
    failAfterRead(later);
    assert.deepEqual((await resumeLlmProvider(db)).health,later);
    const first = await resumeLlmProvider(db);
    assert.equal(first.health.state,'ok');
    assert.ok(first.health.manual_resume_at);
    assert.equal(first.cleared,0);
    assert.deepEqual(await resumeLlmProvider(db), first);
    assert.deepEqual((await db('message_templates').first()).cached_scores, cached);
  });
  it('keeps newer pauses, accepts only a post-cooldown probe and preserves manual resume', async t => {
    const { db, failAfterRead } = await circuitDb(t);
    const oldStart = Date.now() - 60_000;
    await db('message_templates').insert({ last_scored_at: new Date(), cached_scores: '{}' });
    const paused = await recordLlmFailure(db, quota, oldStart);
    assert.equal(paused.reason, 'quota');
    await recordLlmSuccess(db, oldStart);
    await recordLlmSuccess(db);
    assert.deepEqual(await getLlmHealth(db), paused);
    const authPause = await recordLlmFailure(db, auth, oldStart);
    assert.equal(authPause.reason, 'auth');
    assert.equal(authPause.consecutive_failures, 2);
    await recordLlmSuccess(db, oldStart);
    assert.deepEqual(await getLlmHealth(db), authPause);
    assert.ok((await db('message_templates').first()).last_scored_at);

    const expired = { ...paused, last_error_at: new Date(Date.now() - 180_000).toISOString(),
      pause_until: new Date(Date.now() - 30_000).toISOString() };
    const setExpired = () => db('app_config').where({ key: healthKey }).update({ value: JSON.stringify(expired) });
    await setExpired();
    await recordLlmSuccess(db, oldStart); // Started during cooldown, completed after it.
    assert.deepEqual(await getLlmHealth(db), expired);
    failAfterRead(authPause);
    await recordLlmSuccess(db, Date.now());
    assert.deepEqual(await getLlmHealth(db), authPause);
    await setExpired();
    await recordLlmSuccess(db, Date.now());
    const recovered = await getLlmHealth(db);
    assert.equal(recovered.state, 'ok');
    assert.equal(recovered.consecutive_failures, 0);
    assert.equal((await db('message_templates').first()).last_scored_at, null);

    await recordLlmFailure(db, auth, Date.now());
    const { health } = await resumeLlmProvider(db);
    assert.equal(health.state, 'ok');
    assert.ok(health.manual_resume_at);
    await recordLlmFailure(db, quota, oldStart);
    await recordLlmSuccess(db, oldStart);
    assert.deepEqual(await getLlmHealth(db), health);
    const next = await recordLlmFailure(db, quota, Date.parse(health.manual_resume_at) + 1);
    assert.equal(next.state, 'paused');
    assert.equal(next.consecutive_failures, 1);
  });

  it('atomically requeues deleted routine windows, including deferred retries, and protects active work', async t => {
    const { db } = await circuitDb(t);
    const today = new Date(Date.now() - 60_000);
    async function seed(trigger = 'time', summary = ZERO_SCORE_WINDOW_SUMMARY, score = 0, to = today) {
      const id = randomUUID(), system_id = randomUUID();
      await db('monitored_systems').insert({ id: system_id });
      await db('windows').insert({ id, system_id, to_ts: to, trigger });
      await db('meta_results').insert({ window_id: id, summary });
      await db('effective_scores').insert({ window_id: id, effective_value: score });
      return id;
    }
    const completed = await seed();
    await db('analysis_jobs').where({ window_id: completed }).del();
    const deferred = await seed();
    const active = await seed();
    const held = await seed();
    const untouched = [
      await seed('manual'), await seed('time', 'No eligible events in this window.'),
      await seed('time', ZERO_SCORE_WINDOW_SUMMARY, 0.9),
      await seed('time', ZERO_SCORE_WINDOW_SUMMARY, 0, new Date(Date.now() - 9 * 86_400_000)),
      await seed('time', ZERO_SCORE_WINDOW_SUMMARY, 0, new Date(Date.now() + 86_400_000)),
    ];
    await db('analysis_jobs').whereIn('window_id', untouched).del();
    const future = new Date(Date.now() + 600_000), activeLease = randomUUID();
    await db('analysis_jobs').where({ window_id: active }).update({ lease_id: activeLease, available_at: future });
    await db('analysis_jobs').where({ window_id: deferred }).update({ problem: 'provider_pause', available_at: future });
    await db('analysis_jobs').where({ window_id: held }).update({ held: true });
    await recordLlmFailure(db, quota);
    const { repair, health } = await resumeLlmProvider(db);
    assert.equal(health.state, 'ok');
    assert.equal(repair.windowsReopened, 2);
    const expected = new Set<string>([completed, deferred]);
    for (const id of expected) {
      assert.equal(await db('meta_results').where({ window_id: id }).first(), undefined);
      assert.equal(await db('effective_scores').where({ window_id: id }).first(), undefined);
    }
    assert.equal(await claimAnalysisJob(db, true), undefined);
    for (let i = 0; i < 2; i++) {
      const job = await claimAnalysisJob(db, false);
      assert.ok(job && expected.delete(job.window_id));
      assert.equal(job.historical, true);
      assert.equal(job.has_meta, false);
      assert.equal(await completeAnalysisJob(db, job), true);
    }
    assert.equal(expected.size, 0);
    assert.equal(await claimAnalysisJob(db, false), undefined);
    for (const id of [...untouched, held, active]) {
      assert.ok(await db('meta_results').where({ window_id: id }).first());
      assert.ok(await db('effective_scores').where({ window_id: id }).first());
    }
    assert.equal((await db('analysis_jobs').where({ window_id: active }).first()).lease_id, activeLease);
    assert.equal((await resumeLlmProvider(db)).repair.skipped, true);
  });
});
