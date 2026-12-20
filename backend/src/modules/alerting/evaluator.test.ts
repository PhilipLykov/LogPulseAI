import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { up as createScores } from '../../db/migrations/003_phase3_effective_scores.js';
import { up as createAlerts } from '../../db/migrations/004_phase5_alerting.js';
import { up, down } from '../../db/migrations/035_alert_state.js';
import { decideAlert, drainAlertOutbox, evaluateAlerts, resetTelegramRecipient } from './evaluator.js';
import { calculateEffectiveScore } from '../pipeline/systemScore.js';

const observation = {
  rule_id: 'r', channel_id: 'ch', system_id: 'A', criterion_id: 1, effective_value: 0.75,
  trigger_config: {}, filters: {}, notify_only_on_state_change: true,
  throttle_interval_seconds: 300, send_recovery: true,
  window_end: '2026-01-01T01:00:00Z', last_firing_at: null, state: null,
  silenced: false, pending: false, observed_at: new Date('2026-01-01T01:00:00Z'),
};

test('threshold is inclusive, muted openings do not generate orphan recoveries', () => {
  assert.equal(decideAlert(observation)?.enqueue, true);
  const muted = decideAlert({ ...observation, silenced: true })!;
  assert.equal(muted.enqueue, false);
  const after = { ...observation, state: muted.state, last_firing_at: muted.last_firing_at };
  assert.equal(decideAlert(after)?.enqueue, true);
  assert.equal(decideAlert({ ...after, effective_value: 0 })?.enqueue, false);
  assert.equal(decideAlert({ ...observation, filters: { system_ids: ['B'] } }), undefined);
  assert.equal(decideAlert({ ...observation, trigger_config: { criterion_id: 2 } }), undefined);
});

test('repeats require an elapsed throttle, no pending delivery and repeats enabled', () => {
  const repeat = { ...observation, state: 'firing' as const,
    notify_only_on_state_change: false, last_firing_at: new Date('2026-01-01T00:55:00Z') };
  assert.equal(decideAlert(repeat)?.enqueue, true);
  assert.equal(decideAlert({ ...repeat, pending: true })?.enqueue, false);
  assert.equal(decideAlert({ ...repeat, notify_only_on_state_change: true })?.enqueue, false);
  assert.equal(decideAlert({ ...repeat, throttle_interval_seconds: 301 })?.enqueue, false);
});

test('a small change at the guarded floor cannot signal recovery with the same very high evidence', () => {
  const below = { ...observation, guarded: true, trigger_config:{min_score:0.8}, effective_value:0.55,
    max_event_score:Math.fround(0.9),meta_score:0.4 };
  const open = { ...below,state:'firing' as const,last_firing_at:observation.observed_at };
  assert.equal(decideAlert(below)?.state,'resolved');
  assert.equal(decideAlert(open)?.state,'firing');
  assert.equal(decideAlert({...open,notify_only_on_state_change:false})?.enqueue,false);
  for(const delta of [{guarded:false},{criterion_id:2},{meta_score:0.3},{max_event_score:0.85},
    {trigger_config:{min_score:0.95}}]) {
    assert.equal(decideAlert({...open,...delta})?.state,'resolved');
    assert.equal(decideAlert({...open,...delta})?.enqueue,true);
  }
});

// Optional local PostgreSQL harness. Keep the production image free of WASM dependencies.
// Install @electric-sql/pglite@0.3.14 in an ancestor directory and run this file with tsx --test.
test('PostgreSQL migration, watermarks, ordered outbox, rollback and retries', async (t) => {
  const pkg = '@electric-sql/pglite';
  const driver = await import(pkg).catch((err) => {
    if (err.code !== 'ERR_MODULE_NOT_FOUND' || !err.message.includes(pkg)) throw err;
    return null;
  });
  if (!driver) return t.skip('Install @electric-sql/pglite to run the in-memory PostgreSQL test');
  const pg = new driver.PGlite();
  // Knex retains its real PG compiler, transactions and pool. WASM is single-connection.
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
  let policyReads = 0;
  db.client.acquireRawConnection = async () => ({
    query({ text, values }: {text: string; values: unknown[]}, cb: (err: unknown, value?: unknown) => void) {
      if (text.includes('from "app_config"')) policyReads++;
      pg.query(text, values).then((res: any) => cb(null, { ...res,
        command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows }), cb);
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async () => { await db.destroy(); await pg.close(); });
  const received: string[] = [];
  const bodies: string[] = [];
  const keys: string[] = [];
  const chats: string[] = [];
  let flood = false;
  let fail = false;
  let beforeResponse: (() => Promise<void>) | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (_url === 'https://api.telegram.org/bot1:mock/sendMessage') {
      const message = JSON.parse(String(init.body));
      chats.push(message.chat_id);
      if (flood) return Response.json({ok:false, parameters:{retry_after:138}}, {status:429});
      if (fail) return Response.json({ok:false}, {status:503});
      bodies.push(message.text);
      received.push(message.text.split(' · ')[0]);
      return Response.json({ok:true,result:{message_id:received.length}});
    }
    const key = new Headers(init.headers).get('Idempotency-Key');
    assert.ok(key);
    keys.push(key);
    await beforeResponse?.();
    if (fail) return new Response('', { status: 503 });
    const msg = JSON.parse(String(init.body));
    bodies.push(msg.body);
    received.push(msg.variant + '-' + msg.system_name);
    return new Response('ok');
  });
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE app_config(key text PRIMARY KEY, value jsonb);
    CREATE TABLE criteria(id integer PRIMARY KEY);
    CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid REFERENCES monitored_systems,
      from_ts timestamptz, to_ts timestamptz NOT NULL, trigger text NOT NULL DEFAULT 'time');
    INSERT INTO criteria VALUES (1),(2);
  `);
  await createScores(db);
  await createAlerts(db);
  const [a, b, channel, rule] = Array.from({ length: 4 }, () => randomUUID());
  await db('monitored_systems').insert([{id: a, name: 'A'}, {id: b, name: 'B'}]);
  await db('notification_channels').insert({ id: channel, name: 'mock', type: 'webhook',
    config: { url: 'https://example.invalid/alerts' } });
  await db('notification_rules').insert({ id: rule, channel_id: channel,
    trigger_type: 'threshold', trigger_config: {}, notify_only_on_state_change: true });
  const window = async (step: number, value: number | null, owner = a, system = owner, criterion = 1) => {
    const id = randomUUID();
    await db('windows').insert({ id, system_id: owner, to_ts: new Date(1700000000000 + step * 1000) });
    if (value !== null) await db('effective_scores').insert({
      window_id: id, system_id: system, criterion_id: criterion, effective_value: value,
    });
    return id;
  };

  const legacy = await window(1, 1);
  const wrong = await window(2, 0, b, a);
  const history = { rule_id: rule, channel_id: channel, system_id: a, criterion_id: 1 };
  await db('alert_history').insert([
    { ...history, id: randomUUID(), window_id: legacy, state: 'firing' },
    { ...history, id: randomUUID(), window_id: wrong, state: 'resolved' },
  ]);
  await db.transaction(up);
  assert.equal((await db('alert_state').first()).state, 'firing');
  await db('alert_history').del();
  await db('windows').where({ id: legacy }).del();
  for (const id of [wrong, await window(0, 0), await window(1, 0), await window(2, null),
    await window(2, 0, b), await window(2, 0, a, a, 2), await window(4, 1), await window(3, 0)]) {
    assert.equal(await evaluateAlerts(db, id), 0);
  }
  assert.deepEqual(received, []);
  assert.equal(await evaluateAlerts(db, await window(5, 0)), 1);
  assert.equal(await evaluateAlerts(db, await window(6, 0)), 0);
  assert.equal(await evaluateAlerts(db, await window(5, 1)), 0);
  assert.deepEqual(received, ['resolved-A']);

  await db('notification_rules').update({ send_recovery: false });
  const high = await window(7, 0.75);
  await Promise.all([evaluateAlerts(db, high), evaluateAlerts(db, high)]);
  await evaluateAlerts(db, await window(8, 0));
  await evaluateAlerts(db, await window(9, 1));
  assert.deepEqual(received, ['resolved-A', 'firing-A', 'firing-A']);
  await db('notification_rules').update({ send_recovery: true });

  fail = true;
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  assert.equal(await evaluateAlerts(db, await window(10, 0)), 0);
  const failedId = keys.at(-1);
  assert.equal((await db('alert_outbox').first()).attempts, 1);
  fail = false;
  assert.equal(await evaluateAlerts(db, await window(11, 1)), 0);
  assert.equal(await evaluateAlerts(db, await window(12, 1, b)), 1);
  assert.equal((await db('alert_outbox')).length, 2);
  await db('alert_outbox').update({ due_at: db.fn.now() });
  await db('silences').insert({ id: randomUUID(), scope: {system_ids: [a]},
    starts_at: new Date(0), ends_at: new Date(Date.now() + 60_000) });
  assert.equal(await drainAlertOutbox(db), 0);
  await db('silences').del();
  await Promise.all([drainAlertOutbox(db), drainAlertOutbox(db)]);
  assert.equal(keys.at(-2), failedId);
  assert.deepEqual(received.slice(-3), ['firing-B', 'resolved-A', 'firing-A']);
  assert.equal((await db('alert_outbox')).length, 0);
  assert.equal((await db('alert_history')).length, received.length);

  // A transaction interrupted before the outbox write must also roll back the watermark.
  const low = await window(13, 0);
  await db.raw("ALTER TABLE alert_outbox ADD CONSTRAINT prevent_enqueue CHECK (false)");
  await assert.rejects(evaluateAlerts(db, low), /prevent_enqueue/);
  await db.raw("ALTER TABLE alert_outbox DROP CONSTRAINT prevent_enqueue");
  assert.equal(await evaluateAlerts(db, low), 1);
  await db.transaction(down);
  assert.equal(await db.schema.hasTable('alert_outbox'), false);
  assert.equal(await db.schema.hasTable('alert_state'), false);
  assert.equal((await db('alert_history')).length, received.length);
  await db.transaction(up);
  assert.equal(await evaluateAlerts(db, low), 0);

  await pg.exec(`
    INSERT INTO criteria VALUES (6);
    CREATE TABLE events(id serial, log_source_id text, host text, source_ip text, system_id uuid, timestamp timestamptz,
      scored_at timestamptz, acknowledged_at timestamptz, message text, program text);
    CREATE TABLE normal_behavior_templates(enabled bool, system_id uuid, pattern_regex text, program_pattern text, host_pattern text);
  `);
  const opening = await window(300, 1, a, a, 6);
  await db('windows').where({ id: opening }).update({ from_ts: new Date(1700000000000) });
  await db('events').insert([20, 60, 100].map(seconds => ({
    timestamp: new Date(1700000000000 + seconds * 1000), system_id: a, log_source_id: 'source-test',
    source_ip: '192.0.2.123', host: 'worker-private', scored_at: new Date(),
    message: JSON.stringify({ event: 'archive_fault', error_errno: 28, summary: 'Archive working storage is full. PRIVATE_TEXT' }),
  })));
  assert.equal(await evaluateAlerts(db, opening), 1);
  assert.match(bodies.at(-1)!, /errno 28/);
  assert.doesNotMatch(bodies.at(-1)!, /PRIVATE_TEXT|worker-private|192\.0\.2\.123|source-test/);
  assert.equal(await evaluateAlerts(db, opening), 0);
  assert.equal(await evaluateAlerts(db, await window(600, 0, a, a, 6)), 1);
  assert.doesNotMatch(bodies.at(-1)!, /errno 28/);
  await pg.exec('DROP TABLE normal_behavior_templates');
  assert.equal(await evaluateAlerts(db, await window(900, 1, a, a, 6)), 1);
  assert.doesNotMatch(bodies.at(-1)!, /errno 28/);

  // Each scenario has its own observations, queue and confirmed deliveries.
  const scenario = (name: string, run: () => Promise<void>) => t.test(name, async () => {
    await pg.exec('TRUNCATE alert_history, alert_outbox, alert_state, silences');
    await db('notification_rules').update({ trigger_config: {}, send_recovery: true, notify_only_on_state_change: true,
      filters:null, enabled:true, throttle_interval_seconds:null });
    fail = false;
    flood = false;
    chats.length = 0;
    beforeResponse = undefined;
    received.length = keys.length = 0;
    await run();
    assert.equal((await db('alert_outbox')).length, 0);
    assert.equal((await db('app_config').where('key','like','alert-followup:%')).length,0);
    assert.equal((await db('alert_history')).length, received.length);
  });
  const mute = () => db('silences').insert({ id: randomUUID(), scope: { system_ids: [a] },
    starts_at: new Date(0), ends_at: new Date(Date.now() + 60_000) });
  const unmute = () => db('silences').del();
  const due = () => db('alert_outbox').update({ due_at: new Date(0) });
  const observe = async (step: number, value: number | null, system = a) =>
    evaluateAlerts(db, await window(step, value, system));

  await scenario('a confirmed opening gets one recovery after a silence, with no additional input', async () => {
    await observe(1, 1);
    await mute();
    await observe(2, null);
    assert.equal((await db('alert_state').first()).state, 'firing');
    assert.equal((await db('alert_outbox')).length, 0);
    await observe(3, 0);
    await observe(4, 0);
    assert.equal((await db('alert_state').first()).state, 'resolved');
    assert.equal(await drainAlertOutbox(db), 0);
    assert.deepEqual(received, ['firing-A']);
    await unmute();
    await Promise.all([drainAlertOutbox(db), drainAlertOutbox(db)]);
    assert.deepEqual(received, ['firing-A', 'resolved-A']);
  });

  await scenario('an entirely muted episode cannot generate an opening or orphan recovery', async () => {
    await mute();
    await observe(1, 1);
    await observe(2, 0);
    await unmute();
    await drainAlertOutbox(db);
    assert.deepEqual(keys, []);
  });

  await scenario('expiration of silence alone never announces a muted high', async () => {
    await mute();
    await observe(1, 1);
    await unmute();
    await observe(2, null);
    assert.equal(await drainAlertOutbox(db), 0);
    assert.deepEqual(keys, []);
    assert.equal(await observe(3, 1), 1);
    assert.deepEqual(received, ['firing-A']);
  });

  await scenario('a muted low superseded by a muted high is not reported as current recovery', async () => {
    await observe(1, 1);
    await mute();
    await observe(2, 0);
    await observe(3, 1);
    await unmute();
    assert.equal(await drainAlertOutbox(db), 0);
    assert.deepEqual(received, ['firing-A']);
    assert.equal((await db('alert_state').first()).state, 'firing');
    assert.equal(await observe(4, 1), 0);
    assert.equal(await observe(5, 0), 1);
    assert.deepEqual(received, ['firing-A', 'resolved-A']);
  });

  await scenario('a fresh high beating the timer after a muted low and high does not duplicate the episode',async()=>{
    await observe(1,1);
    await mute();
    await observe(2,0);
    await observe(3,1);
    await unmute();
    await observe(4,1);
    await drainAlertOutbox(db);
    assert.deepEqual(received,['firing-A']);
    await observe(5,0);
    assert.deepEqual(received,['firing-A','resolved-A']);
  });

  await scenario('a late delivery begins its reminder interval at confirmation, not enqueue', async()=>{
    await db('notification_rules').update({notify_only_on_state_change:false,throttle_interval_seconds:1800});
    fail=true;
    await observe(1,1);
    fail=false;
    await db('alert_state').update({last_firing_at:db.raw("now()-interval '35 minutes'")});
    await due();
    await drainAlertOutbox(db);
    await observe(2,1);
    assert.deepEqual(received,['firing-A']);
    await db('alert_state').update({last_firing_at:db.raw("now()-interval '31 minutes'")});
    await observe(3,1);
    assert.deepEqual(received,['firing-A','firing-A']);
  });

  await scenario('the latest score of the opening must still justify retry after ACK',async()=>{
    const id=await window(1,.8);
    fail=true;
    await evaluateAlerts(db,id);
    await db('effective_scores').where({window_id:id}).update({effective_value:.35,max_event_score:0});
    fail=false;
    await due();
    await drainAlertOutbox(db);
    assert.deepEqual(received,[]);
    await observe(2,1);
    await observe(3,0);
    assert.deepEqual(received,['firing-A','resolved-A']);
  });

  for (const change of ['confirmed','revoked','muted','later low','both revoked','manual','deleted','threshold'] as const) {
    await scenario('a webhook retry uses the correct opening and receipt after '+change,async()=>{
      fail=true;
      const first=await window(6100,0.95);
      await evaluateAlerts(db,first);
      const rejected=keys[0];
      fail=false;
      if (change==='muted') await mute();
      const second=await window(6400,0.86);
      await evaluateAlerts(db,second);
      if (change==='muted') await unmute();
      if (change==='later low') await observe(6700,0.01);
      if (change==='manual') await db('windows').where({id:second}).update({trigger:'manual'});
      if (change==='deleted') await db('windows').where({id:second}).del();
      if (change==='threshold') await db('notification_rules').update({trigger_config:{min_score:0.9}});
      if (change==='both revoked') await db('effective_scores').where({window_id:second}).update({effective_value:0.2});
      if (change!=='confirmed') await db('effective_scores').where({window_id:first}).update({effective_value:0.2});
      await due();
      await drainAlertOutbox(db);
      if (change==='confirmed' || change==='revoked') {
        assert.deepEqual(received,['firing-A']);
        assert.equal(keys.length,2);
        assert.equal(keys[1]===rejected,change==='confirmed');
        assert.equal((await db('alert_history').first()).window_id,change==='confirmed'?first:second);
      } else {
        assert.deepEqual(received,[]);
        assert.deepEqual(keys,[rejected]);
      }
    });
  }

  await scenario('a high cannot be retried for an excluded system or after a low during disable',async()=>{
    fail=true;
    await observe(1,1);
    await observe(1,1,b);
    await db('notification_rules').update({enabled:false});
    await observe(2,0,b);
    await db('notification_rules').update({enabled:true,filters:{system_ids:[b]}});
    fail=false;
    await due();
    await drainAlertOutbox(db);
    assert.deepEqual(received,[]);
    await observe(3,1,b);
    assert.deepEqual(received,['firing-B']);
  });

  await scenario('a rejected opening superseded by a muted low is retired without blocking the next episode', async () => {
    fail = true;
    await observe(1, 1);
    const rejected = keys[0];
    fail = false;
    await mute();
    await observe(2, 0);
    await observe(3, 1, b);
    assert.deepEqual(received, ['firing-B']);
    await unmute();
    await observe(4, 1);
    await due();
    await Promise.all([drainAlertOutbox(db), drainAlertOutbox(db)]);
    assert.deepEqual(received, ['firing-B', 'firing-A']);
    assert.equal(keys.filter(k => k === rejected).length, 1);
  });

  await scenario('an active timeout retries the same key after silence and a missing observation', async () => {
    beforeResponse = async () => { throw new DOMException('timeout', 'TimeoutError'); };
    await observe(1, 1);
    beforeResponse = undefined;
    await mute();
    await observe(2, null);
    await due();
    await drainAlertOutbox(db);
    assert.equal(keys.length, 1);
    await unmute();
    await observe(3, 1);
    assert.equal(await drainAlertOutbox(db), 1);
    assert.deepEqual(keys, [keys[0], keys[0]]);
    assert.deepEqual(received, ['firing-A']);
  });

  await scenario('a timed-out opening is never replayed after a low, even with recovery messages disabled', async () => {
    await db('notification_rules').update({ send_recovery: false });
    beforeResponse = async () => { throw new DOMException('timeout', 'TimeoutError'); };
    await observe(1, 1);
    beforeResponse = undefined;
    await mute();
    await observe(2, 0);
    await unmute();
    await due();
    assert.equal(await drainAlertOutbox(db), 0);
    assert.equal(keys.length, 1);
    assert.deepEqual(received, []);
  });

  await scenario('an opening already in flight can finish before its deferred recovery', async () => {
    let release!: () => void;
    let entered!: () => void;
    const sending = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    beforeResponse = async () => { entered(); await gate; };
    const opening = observe(1, 1);
    await Promise.race([sending, opening.then(() => assert.fail('expected an in-flight request'))]);
    try {
      await mute();
      await observe(2, 0);
      await unmute();
      assert.equal(await drainAlertOutbox(db), 0);
      assert.deepEqual(received, []);
    } finally {
      beforeResponse = undefined;
      release();
    }
    await opening;
    await drainAlertOutbox(db);
    assert.deepEqual(received, ['firing-A', 'resolved-A']);
  });

  await scenario('a timeout with no receipt cannot trigger a stale retry or an orphan recovery', async () => {
    beforeResponse = async () => { throw new DOMException('timeout', 'TimeoutError'); };
    await observe(1, 1);
    beforeResponse = undefined;
    await mute();
    await observe(2, 0);
    await due();
    assert.equal(await drainAlertOutbox(db), 0);
    await unmute();
    assert.equal(await drainAlertOutbox(db), 0);
    assert.equal(keys.length, 1);
    assert.deepEqual(received, []);
  });

  await scenario('a failed reminder cannot erase the recovery owed to a confirmed opening', async () => {
    await db('notification_rules').update({ notify_only_on_state_change: false });
    await observe(1, 1);
    fail = true;
    await observe(2, 1);
    fail = false;
    await mute();
    await observe(3, 0);
    await unmute();
    await due();
    await drainAlertOutbox(db);
    assert.deepEqual(received, ['firing-A', 'resolved-A']);
    assert.equal(keys.length, 3);
  });

  const savedMode = process.env.LOGPULSE_SCORE_MODE;
  try {
    for (const [configured, forced, expectedMode] of [
      ['guarded',undefined,'guarded'], ['guarded','blend','blend'], ['blend','guarded','guarded'],
    ] as const) {
      await scenario(`saved ${configured} with override ${forced ?? 'unset'} evaluates as ${expectedMode}`, async () => {
        if (forced === undefined) delete process.env.LOGPULSE_SCORE_MODE;
        else process.env.LOGPULSE_SCORE_MODE = forced;
        await db('app_config').insert({key:'pipeline_config',value:{effective_score_mode:configured}})
          .onConflict('key').merge();
        await db('notification_rules').update({trigger_config:{min_score:0.8}});
        const measure = async (step:number, meta:number) => {
          const score = calculateEffectiveScore(meta,0.9,{mode:expectedMode,criterion:'it_security',wMeta:0.7});
          const id = await window(step,score);
          await db('effective_scores').where({window_id:id}).update({max_event_score:0.9,meta_score:meta});
          return evaluateAlerts(db,id);
        };
        const guarded = expectedMode === 'guarded';
        assert.equal(await measure(1,guarded ? 0.5 : 0.9),1);
        assert.equal(await measure(2,0.4),guarded ? 0 : 1);
        assert.equal((await db('alert_state').first()).state,guarded ? 'firing' : 'resolved');
        assert.equal(await measure(3,0.3),guarded ? 1 : 0);
        assert.deepEqual(received,['firing-A','resolved-A']);
      });
    }
  } finally {
    if (savedMode === undefined) delete process.env.LOGPULSE_SCORE_MODE;
    else process.env.LOGPULSE_SCORE_MODE = savedMode;
  }
  await scenario('read one policy for all decisions and none on duplicate or empty windows', async () => {
    const id = await window(1,0.1);
    await db('effective_scores').insert({window_id:id,system_id:a,criterion_id:2,effective_value:0.1});
    policyReads = 0;
    await evaluateAlerts(db,id);
    await evaluateAlerts(db,id);
    await observe(2,null);
    assert.equal(policyReads,1);
  });
  await scenario('the delivered body distinguishes a score just below the threshold', async () => {
    await db('notification_rules').update({trigger_config:{min_score:0.8}});
    const score = calculateEffectiveScore(0.7,0.9,{wMeta:0.5001,criterion:'performance_degradation'});
    assert.equal(await evaluateAlerts(db,await window(1,0.9,a,a,2)),1);
    assert.match(bodies.at(-1)!,/90\.0% reached or exceeded the 80\.0% threshold/);
    assert.equal(await evaluateAlerts(db,await window(2,score,a,a,2)),1);
    assert.match(bodies.at(-1)!,/79\.998% fell below the 80\.0% threshold/);
    await db('notification_rules').update({trigger_config:{min_score:0.500000001}});
    assert.equal(await observe(3,0.9),1);
    assert.equal(await observe(4,0.5),1);
    assert.match(bodies.at(-1)!,/IT Security score fell below the 50\.0% threshold/);
  });

  const telegram = (chat_id:string) => db('notification_channels').where({id:channel})
    .update({type:'telegram',config:{token_ref:'1:mock',chat_id}});
  await telegram('-11');
  await scenario('an unconfirmed high cannot follow a Telegram recipient reset',async()=>{
    fail=true;
    await observe(7200,0.99);
    fail=false;
    await observe(7500,0.87);
    await telegram('-12');
    await observe(7800,0.1);
    await due();
    await drainAlertOutbox(db);
    assert.deepEqual(received,[]);
    await telegram('-11');
  });
  await scenario('a second high survives exclusion of the undelivered first opening',async()=>{
    const first=await window(5100,0.95);
    const latest=await window(5400,0.85);
    const start=new Date(1700000000000+4800000);
    await db('windows').where({id:first}).update({from_ts:start});
    await db('windows').where({id:latest}).update({from_ts:new Date(1700000000000+5100000)});
    fail=true;
    assert.equal(await evaluateAlerts(db,first),0);
    fail=false;
    const key='ack-recalc:'+a;
    await db('app_config').insert({key,value:{lo:start,hi:start,generation:'test'}});
    try {
      await due();
      assert.equal(await evaluateAlerts(db,latest),0);
      assert.equal(await drainAlertOutbox(db),0);
      await db('effective_scores').where({window_id:first}).update({effective_value:0.1});
    } finally {
      await db('app_config').where({key}).del();
    }
    // A separate refresh beginning exactly at the first window's end
    // blocks only its replacement. No attempt is spent during this wait.
    const boundary=new Date(1700000000000+5100000);
    await db('app_config').insert({key,value:{lo:boundary,hi:boundary,generation:'next'}});
    try {
      assert.equal(await drainAlertOutbox(db),0);
      const waiting=await db('alert_outbox').first();
      assert.equal(waiting?.window_id,latest);
      assert.equal(waiting.attempts,0);
    } finally {
      await db('app_config').where({key}).del();
    }
    await drainAlertOutbox(db);
    const sent=await db('alert_history').first();
    assert.equal(sent?.window_id,latest,JSON.stringify({received,pending:(await db('alert_outbox')).length,
      state:(await db('alert_state').first()).state,announced:!!(await db('alert_state').first()).last_firing_at}));
    assert.deepEqual(received,['CRITICAL']);
    assert.equal(await evaluateAlerts(db,latest),0);
    assert.equal(await observe(5700,0.1),1);
    assert.deepEqual(received,['CRITICAL','BELOW THRESHOLD']);
  });
  for (const recovery of [false,true]) await scenario('defer a queued Telegram transition until its ACK range is rescored, recovery='+recovery,async()=>{
    if (recovery) await observe(1,0.95);
    const id=await window(3,recovery?0.2:0.95);
    const from=new Date(1700000000000);
    await db('windows').where({id}).update({from_ts:from});
    fail=true;
    await evaluateAlerts(db,id);
    fail=false;
    await due();
    const key='ack-recalc:'+a;
    await db('app_config').insert({key,value:{lo:from,hi:from,generation:'test'}});
    try {
      assert.equal(await drainAlertOutbox(db),0);
      assert.equal((await db('alert_outbox').first()).attempts,1);
      // Even if the score changes during the refresh, do not delete the
      // delayed head until the worker has retired this generation.
      await db('effective_scores').where({window_id:id}).update({effective_value:recovery?0.95:0.2});
      assert.equal(await drainAlertOutbox(db),0);
      assert.equal((await db('alert_outbox').first()).attempts,1);
    } finally {
      await db('app_config').where({key}).del();
    }
    assert.equal(await drainAlertOutbox(db),0);
    assert.deepEqual(received,recovery?['CRITICAL']:[]);
  });

  await scenario('a pending rescore cannot pause another owner or a disjoint notification',async()=>{
    const id=await window(3,0.95);
    const from=new Date(1700000000000);
    await db('windows').where({id}).update({from_ts:from});
    fail=true;
    await evaluateAlerts(db,id);
    fail=false;
    await due();
    const key='ack-recalc:'+a;
    await db('app_config').insert({key,value:{lo:from,hi:from}});
    try {
      assert.equal(await observe(5,0.95,b),1);
      assert.equal((await db('alert_outbox').first()).system_id,a);
      // The selector is half-open. A later event right at to_ts cannot
      // contribute to this window, even for the same system.
      const next=new Date(from.getTime()+3000);
      await db('app_config').where({key}).update({value:{lo:next,hi:next}});
      assert.equal(await drainAlertOutbox(db),1);
      assert.deepEqual(received,['CRITICAL','CRITICAL']);
    } finally {
      await db('app_config').where({key}).del();
    }
  });

  await scenario('a delayed Telegram drop still below both limits quotes the recalculated score',async()=>{
    await observe(1,0.9);
    const low = await window(2,0.35);
    fail=true;
    await evaluateAlerts(db,low);
    await db('effective_scores').where({window_id:low}).update({effective_value:0.41});
    await db('notification_rules').update({trigger_config:{min_score:null}});
    fail=false;
    await due();
    assert.equal(await drainAlertOutbox(db),1);
    assert.match(bodies.at(-1)!,/IT Security 41% · threshold 75%/);
    assert.deepEqual(received,['CRITICAL','BELOW THRESHOLD']);
  });
  await scenario('an invalid active threshold cannot justify a delayed drop',async()=>{
    await observe(1,0.9);
    await mute();
    await observe(2,0.3);
    await db('notification_rules').update({trigger_config:{min_score:2}});
    await unmute();
    assert.equal(await drainAlertOutbox(db),0);
    assert.deepEqual(received,['CRITICAL']);
  });
  for (const change of ['reopen', 'high before retry', 'delete window', 'missing score', 'lower threshold',
    'new criterion', 'invalid score', 'above original only', 'guarded hold'] as const) {
    await scenario(`Telegram rechecks a delayed drop after ${change} and retains the delivered episode`, async () => {
      const saved = process.env.LOGPULSE_SCORE_MODE;
      process.env.LOGPULSE_SCORE_MODE = 'guarded';
      try {
        await db('notification_rules').update({trigger_config:{min_score:0.8}});
        await observe(1,0.8);
        const opened = (await db('alert_state').first()).last_firing_at;
        const low = await window(2,0.345);
        if (change==='high before retry') fail=true;
        else await mute();
        await evaluateAlerts(db,low);
        const scores = () => db('effective_scores').where({window_id:low});
        const threshold = (min_score:number) => db('notification_rules').update({trigger_config:{min_score}});
        switch (change) {
          case 'delete window': await db('windows').where({id:low}).del(); break;
          case 'missing score': await scores().del(); break;
          case 'lower threshold': await threshold(0.345); break;
          case 'new criterion': await scores().update({criterion_id:2}); break;
          case 'invalid score': await scores().update({effective_value:-1}); break;
          case 'above original only': await threshold(0.9); await scores().update({effective_value:0.8}); break;
          case 'guarded hold': await scores().update({effective_value:0.55,max_event_score:0.9,meta_score:0.4}); break;
          default: await scores().update({effective_value:0.8});
        }
        fail=false;
        await unmute();
        if (change==='high before retry') {
          await observe(3,1);
          assert.equal((await db('alert_outbox')).length,2);
        }
        const until = (await db('alert_state').first()).observed_until;
        await due();
        assert.equal(await drainAlertOutbox(db),0);
        const state = await db('alert_state').first();
        assert.equal(state.state,'firing');
        assert.deepEqual(state.last_firing_at,opened);
        assert.deepEqual(state.observed_until,until);
        assert.equal(await observe(4,1),0);
        assert.equal(await observe(5,0),1);
        assert.deepEqual(received,['CRITICAL','BELOW THRESHOLD']);
      } finally {
        if (saved===undefined) delete process.env.LOGPULSE_SCORE_MODE;
        else process.env.LOGPULSE_SCORE_MODE=saved;
      }
    });
  }
  for (const [step,kind] of [[3000,'unique'],[4000,'ambiguous'],[5000,'manual']] as const) {
    await scenario(`a revoked low can only be replaced by a unique automatic later low (${kind})`,async()=>{
      await observe(step,0.9);
      await mute();
      const first = await window(step+1,0.35);
      await evaluateAlerts(db,first);
      await db('effective_scores').where({window_id:first}).update({effective_value:0.9});
      const latest = await window(step+2,0.2);
      await evaluateAlerts(db,latest);
      if (kind==='ambiguous') await window(step+2,0.3);
      if (kind==='manual') {
        await db('windows').where({id:latest}).del();
        await db('windows').where({id:await window(step+2,0.1)}).update({trigger:'manual'});
      }
      await unmute();
      if (kind==='unique') {
        assert.equal(await drainAlertOutbox(db),1);
        assert.equal((await db('alert_history').where({state:'resolved'}).first()).window_id,latest);
        await observe(step+3,1);
        assert.deepEqual(received,['CRITICAL','BELOW THRESHOLD','CRITICAL']);
      } else {
        assert.equal(await drainAlertOutbox(db),0);
        assert.equal(await observe(step+3,1),0);
        assert.equal(await observe(step+4,0),1);
        assert.deepEqual(received,['CRITICAL','BELOW THRESHOLD']);
      }
    });
  }
  await scenario('cancelling one stale drop and its high leaves the following real drop intact',async()=>{
    await observe(1,0.9);
    fail=true;
    const first = await window(2,0.35);
    await evaluateAlerts(db,first);
    await db('effective_scores').where({window_id:first}).update({effective_value:0.9});
    await observe(3,1);
    const latest=await window(4,0.2);
    await evaluateAlerts(db,latest);
    fail=false;
    await due();
    assert.equal(await drainAlertOutbox(db),1);
    assert.equal((await db('alert_history').where({state:'resolved'}).first()).window_id,latest);
    assert.deepEqual(received,['CRITICAL','BELOW THRESHOLD']);
  });
  await scenario('a provider rejection has no opening receipt to protect at the guarded floor',async()=>{
    const saved=process.env.LOGPULSE_SCORE_MODE;
    process.env.LOGPULSE_SCORE_MODE='guarded';
    try {
      fail=true;
      await observe(1,.8);
      const low=await window(2,.55);
      await db('effective_scores').where({window_id:low}).update({max_event_score:.9,meta_score:.4});
      await evaluateAlerts(db,low);
      fail=false;
      await due();
      await drainAlertOutbox(db);
      assert.deepEqual(received,[]);
    } finally {
      if (saved===undefined) delete process.env.LOGPULSE_SCORE_MODE;
      else process.env.LOGPULSE_SCORE_MODE=saved;
    }
  });
  await scenario('Telegram cooldown covers the same batch and future criteria, but not another channel',async()=>{
    flood=true;
    const id=await window(1,.9);
    await db('effective_scores').insert({window_id:id,system_id:a,criterion_id:2,effective_value:1});
    await evaluateAlerts(db,id);
    await observe(2,.9,b);
    assert.deepEqual(chats,['-11']);
    assert.equal((await db('alert_outbox')).length,3);
    const second=randomUUID(),secondRule=randomUUID();
    await db('notification_channels').insert({id:second,type:'telegram',name:'second',
      config:{token_ref:'1:mock',chat_id:'-22'}});
    await db('notification_rules').insert({id:secondRule,channel_id:second,trigger_type:'threshold',
      trigger_config:{},notify_only_on_state_change:true});
    flood=false;
    await observe(3,1);
    assert.deepEqual(chats,['-11','-22']);
    await db('app_config').where({key:'alert_retry:'+channel}).del();
    await due();
    assert.equal(await drainAlertOutbox(db),3);
    assert.deepEqual(chats,['-11','-22','-11','-11','-11']);
  });
  await db('notification_channels').whereNot({id:channel}).del();
  await scenario('a new chat inherits neither an undelivered high nor a recovery',async()=>{
    await observe(1,.9);
    fail=true;
    await observe(1,.9,b);
    fail=false;
    await telegram('-22');
    await due();
    await drainAlertOutbox(db);
    await observe(2,.1);
    assert.deepEqual(chats,['-11','-11']);
    await observe(3,.9);
    await observe(4,.1);
    assert.deepEqual(chats,['-11','-11','-22','-22']);
    assert.deepEqual(received,['CRITICAL','CRITICAL','BELOW THRESHOLD']);
  });
  await scenario('recipient reset keeps existing watermark, excludes prior receipts and rolls back with the edit',async()=>{
    await observe(1,1);
    await db('app_config').where({key:'alert_recipient:'+channel}).del(); // pre-upgrade
    const change=async(rollback:boolean)=>db.transaction(async trx=>{
      await trx('notification_channels').where({id:channel}).update({config:{token_ref:'1:mock',chat_id:'-33'}});
      await resetTelegramRecipient(trx,channel);
      if (rollback) throw new Error('rollback');
    });
    await assert.rejects(change(true),/rollback/);
    assert.equal((await db('alert_state').first()).state,'firing');
    await change(false);
    await observe(1,1);
    await observe(2,0);
    assert.deepEqual(chats,['-22']);
    fail=true;
    await observe(3,1);
    await observe(4,0);
    fail=false;
    await due();
    await drainAlertOutbox(db);
    assert.deepEqual(chats,['-22','-33']);
    assert.deepEqual(received,['CRITICAL']);
  });
  await scenario('a changed env: recipient cannot inherit a receipt or pending delivery',async()=>{
    const key='TELEGRAM_CHAT_ID_ISOLATED_TEST';
    const saved=process.env[key];
    try {
      await telegram('env:'+key);
      process.env[key]='-1111111111';
      await observe(1,1);
      const binding=await db('app_config').where({key:'alert_recipient:'+channel}).first();
      assert.doesNotMatch(JSON.stringify(binding),/1111111111|1:mock/);
      process.env[key]='-2222222222';
      await observe(2,0);
      fail=true;
      await observe(3,1);
      fail=false;
      process.env[key]='-3333333333';
      await due();
      await drainAlertOutbox(db);
      await observe(4,1);
      await observe(5,0);
      assert.deepEqual(chats,['-1111111111','-2222222222','-3333333333','-3333333333']);
      assert.deepEqual(received,['CRITICAL','CRITICAL','BELOW THRESHOLD']);
    } finally {
      if (saved===undefined) delete process.env[key];
      else process.env[key]=saved;
    }
  });
  await scenario('a new channel flood pause survives replacement of an expired delivery marker',async()=>{
    await telegram('-55');
    for(const step of [1,3]) {
      flood=true;
      await observe(step,1);
      const marker=await db('app_config').where({key:'alert_retry:'+channel}).first('value');
      assert.ok(marker.value.until > Date.now()/1000+130);
      await db('app_config').where({key:'alert_retry:'+channel}).update({value:{...marker.value,until:0}});
      flood=false;
      await due();
      await drainAlertOutbox(db);
      await observe(step+1,0);
    }
    assert.deepEqual(received,['CRITICAL','BELOW THRESHOLD','CRITICAL','BELOW THRESHOLD']);
  });
  await scenario('removing all pending deliveries does not cancel the provider pause',async()=>{
    flood=true;
    await observe(1,1);
    await db('alert_outbox').del();
    flood=false;
    await observe(2,1,b);
    assert.deepEqual(chats,['-55']);
    assert.deepEqual(received,[]);
    await db('app_config').where({key:'alert_retry:'+channel}).del();
    await drainAlertOutbox(db);
    assert.deepEqual(received,['CRITICAL']);
  });
});
