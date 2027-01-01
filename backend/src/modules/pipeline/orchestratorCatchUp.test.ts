import {startRapid,observeCommitted,rapidStatus} from '../attention/rapid.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import type { OpenAiAdapter } from '../llm/adapter.js';
import { startPipelineScheduler } from './orchestrator.js';
import { liveBatchDeadline } from './scoringJob.js';
import { localPageStats } from './localPageStats.js';

test('live batch deadline follows the oldest member, including non-representatives', () => {
  const now = Date.now();
  const event = (age: number, severity = 'info') => ({
    timestamp: new Date(now - age).toISOString(), received_at: new Date(now - age), severity,
  });
  const items = [{eventIds:['a','b']}, {eventIds:['c']}];
  const rows = new Map([['a', event(1000)],['b',event(31_000)],['c',event(500,'notice')]]);
  const due = (width = 40, at = now) => liveBatchDeadline(items, rows, width, at);
  const first = due();
  assert.ok(first > now + 30_000 && first <= now + 55_000);
  assert.equal(due(40,now + 15_000), first);
  assert.equal(due(40,first + 1), first + 1);
  assert.equal(due(2),now);
  for (const level of ['warning','error','critical','alert','emergency','unknown','']) {
    rows.set('b', event(10,level));
    assert.equal(due(),now);
  }
  rows.set('b',event(-1));
  assert.equal(due(),now);
  rows.set('b',{...event(100),received_at:new Date(now - 120_000)});
  assert.equal(due(),now);
  rows.delete('b');
  assert.equal(due(),now);
});

test('scheduled scoring, idle scans and local catch-up share one leader', async t => {
  // The slow-page case needs a third connection for the minute scanner
  // while the leader and a local event read are both in flight.
  const pg = new PGlite();
  const db = knex({ client: 'pg', connection: {}, pool: { min: 0, max: 3 } });
  t.after(async () => { await db.destroy(); await pg.close(); });
  let clock = Date.now();
  let scanSqlMs = 0;
  let localReads = 0;
  let failLocalRead = false;
  let locks = 0;
  let unlocks = 0;
  let denyLeader = false;
  let afterLock: (() => Promise<void>) | undefined;
  let holdRead: (() => Promise<void>) | undefined;
  db.client.acquireRawConnection = async () => ({
    query(q: string | { text: string; values: unknown[] }, cb: (err: unknown, res?: unknown) => void) {
      if (typeof q === 'string') {
        if (q.includes('try_advisory_lock')) {
          locks++;
          // PGlite shares a single session: repeated real locks would be
          // reentrant. Simulate a second replica only at the lock boundary.
          if (denyLeader) return Promise.resolve({ rows: [{ acquired: false }] });
          const hook = afterLock;
          afterLock = undefined;
          if (hook) return pg.query(q).then(async result => {
            await hook();
            return result;
          });
        }
        if (q.includes('pg_advisory_unlock')) unlocks++;
        return pg.query(q);
      }
      const { text, values } = q;
      const execute = () => pg.query(text, values).then(r => cb(null, {
        ...r, rowCount: r.affectedRows, command: text.trim().split(/\s/)[0].toUpperCase(),
      }), cb);
      if (text.includes('window_scan_cursors')) {
        clock += scanSqlMs;
        scanSqlMs = 0;
      }
      if (text.includes('from "events"') && (text.includes('"template_id" is null') ||
          (text.includes('"events"."id" in') && text.includes('access_on_time')))) {
        localReads++;
        clock += 3000; // local work must not shift the next paid timer
        if (failLocalRead) return cb(new Error('synthetic local query failure'));
        const hold = holdRead;
        holdRead = undefined;
        if (hold) return void hold().then(execute, cb);
      }
      void execute();
    },
  });
  db.client.destroyRawConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text primary key,value jsonb);
    INSERT INTO app_config VALUES ('discovery_config','{"enabled":false}');
    CREATE TABLE monitored_systems(id uuid primary key,event_source text);
    CREATE TABLE log_sources(id uuid,system_id uuid,label text);
    CREATE TABLE normal_behavior_templates(id uuid default gen_random_uuid(),enabled boolean default true,system_id uuid,
      pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE events(id uuid,system_id uuid,"timestamp" timestamptz,message text,severity text,
      host text,program text,service text,source_ip text,log_source_id uuid,scored_at timestamptz,facility text,connector_id uuid,
      received_at timestamptz,acknowledged_at timestamptz,template_id uuid,kind text,PRIMARY KEY(id,"timestamp"));
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id text,event_timestamp timestamptz,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE event_scores(id uuid PRIMARY KEY,event_id text,criterion_id int,score real,score_type text,
      UNIQUE(event_id,criterion_id,score_type));
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz,last_scored_at timestamptz,cached_scores jsonb,
      score_count int,avg_max_score numeric);
    CREATE TABLE llm_usage(id uuid PRIMARY KEY,run_type text,model text,system_id uuid REFERENCES monitored_systems,
      event_count int,token_input int,token_output int,request_count int,cost_estimate numeric);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,trigger text,from_ts timestamptz,to_ts timestamptz);
    CREATE TABLE analysis_jobs(system_id uuid,window_id uuid,to_ts timestamptz,historical boolean,held boolean,
      lease_id uuid,available_at timestamptz,attempts integer,problem text,first_deferred_at timestamptz);
    CREATE TABLE analysis_turns(system_id uuid PRIMARY KEY,last_claim timestamptz);
    CREATE TABLE meta_results(window_id uuid);
    CREATE TABLE window_scan_cursors(system_id uuid PRIMARY KEY,scanned_until timestamptz);
  `);
  const a = randomUUID(), b = randomUUID(), base = Date.now();
  await db('monitored_systems').insert([a, b].map(id => ({ id, event_source: 'postgresql' })));
  await db('window_scan_cursors').insert([a, b].map(system_id => ({ system_id, scanned_until: new Date(base) })));
  const direct = "worker.service: Failed with result 'exit-code'.";
  const event = (kind: string, system_id: string, message: string, offset: number) => ({
    id: randomUUID(), kind, system_id, message, severity: message === direct ? 'error' : 'info',
    host: 'synthetic', program: 'worker', timestamp: new Date(base - 30_000 + offset),
    received_at: new Date(base - 30_000 + offset), acknowledged_at: kind === 'ack' ? new Date(base) : null,
  });
  const pending = () => db('events').whereNull('scored_at').orderBy('kind').pluck('kind');
  const original = { setInterval, setTimeout, clearTimeout };
  type Tick = () => Promise<void>;
  type Timer = { run: Tick; due: number; cancelled: boolean; unref(): void };
  let scan!: Tick;
  let midpoint: Timer | undefined;
  const ticks: Timer[] = [];
  const virtualTimers = new Set<Timer>();
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(performance, 'now', () => clock - base);
  t.mock.method(globalThis, 'setInterval', (fn: Tick, ms: number, ...args: unknown[]) => {
    if (fn.name === 'scan' && ms === 60_000) {
      scan = fn;
      return { unref() {} };
    }
    return original.setInterval(fn, ms, ...args);
  });
  t.mock.method(globalThis, 'setTimeout', (fn: Tick, ms: number, ...args: unknown[]) => {
    if (fn.name !== 'tick' && fn.name !== 'midpoint') return original.setTimeout(fn, ms, ...args);
    const timer = { run: fn, due: clock + ms, cancelled: false, unref() {} };
    virtualTimers.add(timer);
    if (fn.name === 'midpoint') midpoint = timer;
    else ticks.push(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: ReturnType<typeof setTimeout> | Timer) => {
    if (!virtualTimers.has(handle as Timer)) return original.clearTimeout(handle as ReturnType<typeof setTimeout>);
    const timer = handle as Timer;
    timer.cancelled = true;
    const index = ticks.indexOf(timer);
    if (index >= 0) ticks.splice(index, 1);
  });
  async function nextTick() {
    for (let i = 0; !ticks.length && i < 500; i++) await wait(5);
    assert.equal(ticks.length, 1);
    return ticks.shift()!;
  }

  async function drive(options: {
    priority?:boolean;
    scans: number[]; finish: number; catchUp: boolean; sqlMs?: number; localHitsOnly?: boolean; fireMidpoint?: boolean;
    guard?: 'stop' | 'pause' | 'retry' | 'ready' | 'error' | 'localError';
  }) {
    const { scans, finish, catchUp, guard } = options;
    const before = { ...localPageStats };
    clock = base;
    locks = localReads = 0;
    failLocalRead = guard === 'localError';
    await pg.exec(`TRUNCATE events, event_scores, message_templates, llm_usage, analysis_jobs;
      DELETE FROM app_config WHERE key='llm_provider_health';`);
    await db('events').insert(event('trigger', a, 'warm during request', 0));
    const calls: string[][] = [];
    const adapter = {
      updateConfig() {},
      isConfigured: () => true,
      async scoreEvents(batch: { message: string }[]) {
        calls.push(batch.map(item => item.message));
        if (calls.length === 1) {
          await db('events').insert([
            event('cache', a, 'warm during request', 1000), event('direct', b, direct, 2000),
            ...(options.localHitsOnly ? [] : [event('unknown', a, 'different next template', 3000)]),
            event('ack', a, direct, 4000),
          ]);
          for (const at of scans) {
            clock = base + at;
            scanSqlMs = options.sqlMs ?? 0;
            await scan();
          }
          if (options.fireMidpoint) {
            assert.ok(midpoint && !midpoint.cancelled);
            assert.equal(midpoint.due, base + 30_000);
            clock = midpoint.due;
            await midpoint.run();
            assert.equal(localReads, 0);
            assert.equal(locks, 1);
          }
          clock = base + finish;
          if(options.priority){
            const rows=await db('events').whereNot('kind','trigger');
            observeCommitted(rows.map(row=>({...row,severity:'error'})),new Set(rows.map(row=>row.id)));
          }
          if (guard === 'retry' || guard === 'ready') {
            await db('analysis_jobs').insert({
              held: false, system_id: a, window_id: randomUUID(),
              available_at: new Date(guard === 'retry' ? clock + 40_000 : base - 1000),
            });
          }
          if (guard === 'pause') await db('app_config').insert({ key: 'llm_provider_health', value: {
            state: 'paused', reason: 'quota', pause_until: new Date(clock + 120_000).toISOString(),
          } });
          if (guard === 'stop') scheduler.stop();
          if (guard === 'error') throw new Error('fake provider failure');
        }
        const score = { it_security: 0.25, performance_degradation: 0, failure_prediction: 0,
          anomaly: 0, compliance_audit: 0, operational_risk: 0 };
        return { scores: batch.map(() => score), usage: { model: 'gpt-6-luna',
          request_count: 1, token_input: 500, token_output: 20, token_cached: 0 } };
      },
    } as unknown as OpenAiAdapter;
    const scheduler = startPipelineScheduler(db, adapter);
    try {
      const first = await nextTick();
      clock = first.due;
      await first.run();
      if (options.priority && !options.localHitsOnly) {
        assert.deepEqual(calls, [['warm during request'], ['different next template']]);
        assert.equal(locks, 1);
        assert.equal(localReads, 1);
        assert.deepEqual(await pending(), ['ack']);
        assert.equal((await db('llm_usage')).length, 2);
        assert.equal(rapidStatus().priority_buffer, 0);
        return;
      }
      assert.deepEqual(calls, [['warm during request']]);
      assert.equal(locks, 1);
      assert.equal(localReads, Number(catchUp || failLocalRead));
      const busy = options.fireMidpoint && catchUp;
      assert.equal(localPageStats.busy_midpoint_passes - before.busy_midpoint_passes, busy ? 1 : 0);
      assert.equal(localPageStats.busy_midpoint_scored - before.busy_midpoint_scored, busy ? 2 : 0);
      assert.equal(scanSqlMs, 0);
      const left = options.localHitsOnly ? ['ack'] : ['ack', 'unknown'];
      assert.deepEqual(await pending(), catchUp ? left : guard === 'error'
        ? ['ack', 'cache', 'direct', 'trigger', 'unknown'] : options.localHitsOnly ? ['ack', 'cache', 'direct'] : ['ack', 'cache', 'direct', 'unknown']);
      if (guard === 'stop') return assert.equal(ticks.length, 0);
      const next = await nextTick();
      if (guard && !failLocalRead) {
        const delay = next.due - clock;
        if (guard === 'pause') assert.equal(delay, 121_000);
        else if (guard === 'retry') assert.equal(delay, 40_000);
        else if (guard === 'ready') assert.equal(delay, 5_000);
        else assert.ok(delay <= 60_000);
        return;
      }
      if (catchUp && !options.localHitsOnly) {
        // The low-priority miss arrived 27 s before base. An earlier
        // local page must preserve its 80 s deadline, even if the regular
        // worker is already free. Overdue work retains the 2 s minimum.
        assert.equal(next.due, Math.max(clock + 2_000, base + 53_000));
        clock = next.due;
        await next.run();
        await nextTick();
        assert.deepEqual(calls, [['warm during request'], ['different next template']]);
        assert.deepEqual(await pending(), ['ack']);
        assert.equal((await db('llm_usage')).length, 2);
        return;
      }
      assert.equal(next.due, base + finish + 900_000);
      if (!catchUp) return;
      assert.equal((await db('llm_usage')).length, 1);
      clock = base + (scans.at(-1) ?? 0) + 60_000;
      scanSqlMs = 65_000;
      await scan(); // an ordinary idle scan can also overrun its own interval
      assert.equal(localReads, 1);
      clock += 55_000;
      await scan(); // the next idle page must not spend tokens or duplicate hits
      assert.equal(localReads, 2);
      assert.deepEqual(await pending(), ['ack']);
      assert.equal(calls.length, 1);
      assert.equal(ticks.length, 0);
      clock = next.due - 14_999;
      await scan();
      assert.equal(localReads, 2); // protect the paid tick as well as the minute scanner
      clock = next.due;
      await next.run();
      await nextTick();
      assert.deepEqual(calls, [['warm during request']]);
      assert.deepEqual(await pending(), ['ack']);
      assert.equal((await db('llm_usage')).length, 1);
      const warm = await db('message_templates').where('template_text', 'warm during request').first();
      assert.equal(warm.occurrence_count, 2);
      assert.equal(warm.score_count, 1);
    } finally { scheduler.stop(); }
  }

  await t.test('priority commits during a paid batch reuse its leader and never bill cache hits',async()=>{
    const end=startRapid(db,async()=>false);
    try{
      const before=rapidStatus();
      await drive({priority:true,localHitsOnly:true,scans:[],finish:15000,catchUp:true});
      assert.equal(rapidStatus().busy_scored-before.busy_scored,2);
      assert.equal(rapidStatus().priority_buffer,0);
    }finally{await end();}
  });

  await t.test('an urgent cache miss arriving during a paid call is scored before leader release',async()=>{
    const end=startRapid(db,async()=>false);
    try {
      const before=rapidStatus();
      await drive({priority:true,scans:[],finish:13000,catchUp:true});
      assert.equal(rapidStatus().focused_scored-before.focused_scored,3);
    } finally { await end(); }
  });

  await t.test('a replenished burst gets a second turn, then ordinary work must run', async()=>{
    clock=base;
    await pg.exec('TRUNCATE events,event_scores,message_templates,llm_usage,analysis_jobs');
    await db('app_config').where({key:'llm_provider_health'}).del();
    const end=startRapid(db,async()=>false);
    const enqueue=async(message:string)=>{
      const rows=Array.from({length:4},(_,i)=>({
        ...event(message+i,a,message,0),severity:'error',received_at:new Date(clock),timestamp:new Date(clock-1),
      }));
      await db('events').insert(rows);
      observeCommitted(rows,new Set(rows.map(row=>row.id)));
    };
    const calls:string[][]=[];
    const adapter={
      updateConfig(){}, isConfigured:()=>true,
      async scoreEvents(batch:{message:string}[]){
        calls.push(batch.map(row=>row.message));
        clock+=5000;
        if(calls.length===1)await enqueue('second urgent message');
        if(calls.length===2)await enqueue('third urgent message');
        const score={it_security:.2,performance_degradation:0,failure_prediction:0,anomaly:0,compliance_audit:0,operational_risk:0};
        return {scores:batch.map(()=>score),usage:{model:'gpt-6-luna',request_count:1,token_input:400,token_output:10,token_cached:0}};
      },
    } as unknown as OpenAiAdapter;
    await db('events').insert({...event('normal',a,'ordinary status',0),severity:'warning'});
    await enqueue('first urgent message');
    const scheduler=startPipelineScheduler(db,adapter);
    try {
      const timer=await nextTick();
      clock=timer.due;
      await timer.run();
      assert.deepEqual(calls.slice(0,2),[['first urgent message'],['second urgent message']]);
      assert.equal(calls.length,3);
      assert.deepEqual(calls[2].slice().sort(),['ordinary status','third urgent message']);
      assert.deepEqual(await pending(),[]);
      assert.equal(rapidStatus().priority_buffer,0);
      assert.equal((await db('llm_usage')).length,3);
    } finally {scheduler.stop();await end();}
  });

  for (const reason of ['pause','config']) {
    await t.test('resume at the next scan after ' + reason + ' without invoking the provider from scan', async () => {
      clock = base;
      await pg.exec(`TRUNCATE events, event_scores, message_templates, llm_usage, analysis_jobs;
        DELETE FROM app_config WHERE key='llm_provider_health';`);
      if (reason === 'pause') await db('app_config').insert({key:'llm_provider_health', value:{
        state:'paused', reason:'auth', pause_until:new Date(base + 900_000).toISOString(),
      }});
      let configured = reason !== 'config', calls = 0;
      const adapter = {
        updateConfig() {}, isConfigured: () => configured,
        async scoreEvents() {
          calls++;
          return {scores:[{it_security:0, performance_degradation:0, failure_prediction:0,
            anomaly:0.1, compliance_audit:0, operational_risk:0}], usage:{
              model:'gpt-6-luna', request_count:1, token_input:1000, token_output:10, token_cached:0,
            }};
        },
      } as unknown as OpenAiAdapter;
      const scheduler = startPipelineScheduler(db, adapter);
      try {
        const start = await nextTick();
        clock = start.due;
        await start.run();
        const parked = await nextTick();
        assert.equal(parked.due, reason === 'pause' ? base + 901_000 : clock + 1_800_000);
        await db('events').insert(event('new',a,'previously unknown',0));
        clock = base + 60_000;
        await scan();
        assert.equal(ticks.length,0);
        assert.deepEqual(await pending(), ['new']);
        configured = true;
        if (reason === 'pause') await db('app_config').where({key:'llm_provider_health'})
          .update({value:{state:'ok',recovered_at:new Date(clock).toISOString()}});
        clock = base + 120_000;
        await scan();
        const resumed = await nextTick();
        assert.equal(resumed.due,clock+2_000);
        await scan();
        assert.equal(calls,0);
        assert.equal(ticks.length,0);
        clock = resumed.due;
        await resumed.run();
        await nextTick();
        assert.equal(calls,1);
        assert.deepEqual(await pending(),[]);
      } finally { scheduler.stop(); }
    });
  }
  await t.test('quota-only page does not wake the paid timer, even with due jobs and an unrecognized row',async()=>{
    clock=base;
    await pg.exec("TRUNCATE events,event_scores,message_templates,llm_usage,analysis_jobs; DELETE FROM app_config WHERE key IN ('llm_provider_health','llm_quota_recovery_v2');");
    const health={state:'paused',reason:'quota',pause_until:new Date(base+900000).toISOString()};
    await db('app_config').insert([{key:'llm_provider_health',value:health},{key:'llm_quota_recovery_v2',value:{}}]);
    let paid=0;
    const scheduler=startPipelineScheduler(db,{updateConfig(){},isConfigured:()=>true,async scoreEvents(){paid++;throw Error('no probe');}} as unknown as OpenAiAdapter);
    try{
      const start=await nextTick();clock=start.due;await start.run();
      const parked=await nextTick();
      await db('analysis_jobs').insert({held:false,system_id:a,window_id:randomUUID(),available_at:new Date(base)});
      await db('events').insert([event('direct',a,direct,0),event('unseen',a,'keep for later',1000)]);
      clock=base+60000;
      await scan();
      assert.equal(parked.due,base+901000);
      assert.equal(parked.cancelled,false);
      assert.equal(ticks.length,0);
      assert.equal(paid,0);
      assert.deepEqual(await pending(),['unseen']);
      assert.ok((await db('events').where({kind:'unseen'}).first()).template_id);
      assert.deepEqual((await db('app_config').where({key:'llm_provider_health'}).first()).value,health);
    } finally {
      scheduler.stop();
      await pg.exec("TRUNCATE events,event_scores,message_templates,llm_usage,analysis_jobs; DELETE FROM app_config WHERE key IN ('llm_provider_health','llm_quota_recovery_v2');");
    }
  });
  // A minute scan is followed by a regular pass. Its request outlives
  // the midpoint but finishes before the next scan's 15 s safety margin.
  for (const finish of [39_000,45_000,45_001]) {
    await t.test('busy midpoint at +' + finish + ' ms preserves ACK, leader and provider count', () =>
      drive({scans:[],finish,fireMidpoint:true,localHitsOnly:true,catchUp:finish<=45_000}));
  }
  await t.test('busy midpoint leaves a cache miss for one normal paid pass', () =>
    drive({scans:[],finish:39_000,fireMidpoint:true,catchUp:true}));
  for(const guard of ['stop','retry','pause','ready','error'] as const) {
    await t.test('busy midpoint yields to ' + guard, () =>
      drive({scans:[],finish:39_000,fireMidpoint:true,guard,catchUp:false}));
  }
  await t.test('cache and direct results alone preserve the original deadline and ACK', () =>
    drive({ scans: [60_000], finish: 90_000, catchUp: true, localHitsOnly: true }));
  await t.test('a real miss in a skipped scan brings the next normal pass forward once', () =>
    drive({ scans: [60_000], finish: 90_000, catchUp: true }));
  await t.test('multiple missed scans coalesce at exactly 15 seconds of margin', () =>
    drive({ scans: [60_000, 120_000], finish: 165_000, catchUp: true }));
  await t.test('no scan, no additional query', () =>
    drive({ scans: [], finish: 55_000, catchUp: false }));
  await t.test('SQL duration counts against the margin', () =>
    drive({ scans: [60_000], sqlMs: 35_000, finish: 105_001, catchUp: false }));
  await t.test('an expired scan does not wrap into a fresh interval', () =>
    drive({ scans: [60_000], sqlMs: 65_000, finish: 126_000, catchUp: false }));
  await t.test('a failed local read cannot schedule a paid retry', () =>
    drive({ scans: [60_000], finish: 90_000, guard: 'localError', catchUp: false }));
  for (const guard of ['retry', 'ready', 'pause', 'stop', 'error'] as const) {
    await t.test('skip the extra page on ' + guard, () =>
      drive({ scans: [60_000], finish: 90_000, guard, catchUp: false }));
  }

  const urgent = 'remote job returned an unexpected error';
  const backlog = 'small batch waiting for another event';
  // The original fixture starts at -30 s. Express new arrivals relative
  // to scheduler startup, including the instant immediately before a tick.
  const arrival = (kind: string, system: string, message: string, elapsedMs: number) =>
    event(kind, system, message, elapsedMs + 30_000);
  const queueWindow = async () => {
    await db('analysis_jobs').insert({
      held: false, system_id: a, window_id: randomUUID(), available_at: new Date(base - 1000),
    });
  };
  function currentMidpoint() {
    assert.ok(midpoint, 'a fast minute scan should arm a midpoint timer');
    assert.equal(midpoint.cancelled, false);
    assert.equal(midpoint.due, base + 90_000);
    return midpoint;
  }

  type IdleCase = {
    priority:(ids:string[])=>Promise<boolean>;
    timer: Timer;
    idle: Timer;
    calls: string[][];
    stop: () => void;
  };
  const idleCase = (name: string, check: (state: IdleCase) => Promise<void>, withDeadline = false) =>
    t.test('idle midpoint: ' + name, async () => {
      clock = base;
      midpoint = undefined;
      await pg.exec('TRUNCATE events, event_scores, message_templates, llm_usage, analysis_jobs;'
        + "DELETE FROM app_config WHERE key='llm_provider_health'");
      const calls: string[][] = [];
      const adapter = {
        updateConfig() {}, isConfigured: () => true,
        async scoreEvents(batch: { message: string }[]) {
          calls.push(batch.map(e => e.message));
          const score = { it_security: 0.3, performance_degradation: 0, failure_prediction: 0,
            anomaly: 0, compliance_audit: 0, operational_risk: 0 };
          return { scores: batch.map(() => score), usage: {
            model: 'gpt-6-luna', request_count: 1, token_input: 500, token_output: 20, token_cached: 0,
          } };
        },
      } as unknown as OpenAiAdapter;
      await db('events').insert(event('trigger', a, 'recent score', 0));
      const scheduler = startPipelineScheduler(db, adapter);
      try {
        const first = await nextTick();
        clock = first.due;
        await first.run();
        const initial = await nextTick();
        assert.equal(initial.due, base + 902_000);
        assert.deepEqual(calls, [['recent score']]);

        clock = base + 60_000;
        if (withDeadline) await db('events').insert(arrival('waiting', a, backlog, 57_000));
        await scan();
        const idle = withDeadline ? await nextTick() : initial;
        assert.equal(initial.cancelled, withDeadline);
        if (withDeadline) assert.equal(idle.due, base + 137_000);
        const timer = currentMidpoint();
        await db('events').insert([
          arrival('direct', b, direct, 66_000), arrival('cached', a, 'recent score', 67_000),
          arrival('ack', a, direct, 68_000),
        ]);
        clock = timer.due;
        localReads = locks = unlocks = 0;
        await check({ timer, idle, calls, stop: scheduler.stop, priority:scheduler.priority });
      } finally {
        scheduler.stop();
        failLocalRead = denyLeader = false;
        afterLock = holdRead = undefined;
      }
    });

  await idleCase('fresh priority IDs use the idle leader, respect ACKs and leave unrelated events in order',
    async ({priority,calls,idle})=>{
      const ids=await db('events').whereIn('kind',['ack','direct']).pluck('id');
      assert.equal(await priority(ids),true);
      assert.deepEqual(await pending(),['ack','cached']);
      assert.deepEqual(calls,[['recent score']]);
      assert.equal(idle.cancelled,false);
      assert.equal(locks,1);
      assert.equal(unlocks,1);
      await queueWindow();
      assert.equal(await priority(ids),false);
      assert.equal(locks,1);
    });

  for (const mode of ['normal', 'duplicate callback'] as const) {
    await idleCase(mode + ' publishes direct and cached results once without moving the timer',
      async ({ timer, idle, calls }) => {
        const before = { ...localPageStats };
        if (mode === 'normal') await timer.run();
        else await Promise.all([timer.run(), timer.run()]);
        assert.deepEqual([localReads, locks, unlocks], [1, 1, 1]);
        assert.equal(localPageStats.midpoint_passes, before.midpoint_passes + 1);
        assert.equal(localPageStats.midpoint_scored, before.midpoint_scored + 2);
        assert.equal(localPageStats.midpoint_wakes, before.midpoint_wakes);
        assert.deepEqual(await pending(), ['ack']);
        assert.equal(idle.cancelled, false);
        assert.equal(ticks.length, 0);
        assert.equal(calls.length, 1);
        assert.equal((await db('llm_usage')).length, 1);
        const cached = await db('events').where({ kind: 'cached' }).first();
        const score = await db('event_scores').where({ event_id: cached.id, criterion_id: 1 }).first();
        assert.equal(Math.fround(score.score), Math.fround(0.3));
        const template = await db('message_templates').where({ id: cached.template_id }).first();
        assert.equal(template.occurrence_count, 2);
        assert.equal(template.score_count, 1);
      });
  }

  for (const mode of ['late', 'stop', 'ready', 'pause', 'read failure', 'leader busy', 'ready after lock'] as const) {
    await idleCase('does not wake or publish on ' + mode, async ({ timer, idle, calls, stop }) => {
      const before = { ...localPageStats };
      switch (mode) {
        case 'late': clock = base + 105_001; break;
        case 'stop': stop(); assert.ok(timer.cancelled); break;
        case 'ready': await queueWindow(); break;
        case 'ready after lock': afterLock = queueWindow; break;
        case 'leader busy': denyLeader = true; break;
        case 'pause':
          await db('app_config').insert({ key: 'llm_provider_health', value: {
            state: 'paused', reason: 'quota', pause_until: new Date(base + 900_000).toISOString(),
          } });
          break;
        case 'read failure': failLocalRead = true; break;
      }
      await timer.run();
      assert.equal(localReads, Number(mode === 'read failure'));
      assert.equal(localPageStats.midpoint_errors, before.midpoint_errors + Number(mode === 'read failure'));
      assert.equal(localPageStats.midpoint_scored, before.midpoint_scored);
      assert.equal(localPageStats.midpoint_wakes, before.midpoint_wakes);
      assert.equal(locks, Number(!['late', 'stop', 'ready'].includes(mode)));
      assert.equal(unlocks, mode === 'leader busy' ? 0 : locks);
      assert.equal(idle.cancelled, mode === 'stop');
      assert.equal(ticks.length, 0);
      assert.equal(calls.length, 1);
      assert.deepEqual(await pending(), ['ack', 'cached', 'direct']);
      if (mode === 'ready' || mode === 'ready after lock') {
        assert.equal((await db('analysis_jobs').whereNull('lease_id')).length, 1);
        // Only the next minute scanner can advance the timer for this window.
        clock = base + 120_000;
        await scan();
        assert.equal((await nextTick()).due, clock + 2_000);
        assert.ok(idle.cancelled);
      }
    });
  }

  await idleCase('keeps the oldest input deadline for a low-priority miss', async ({ timer, idle, calls }) => {
    await db('events').insert(arrival('new', a, 'unseen text', 69_000));
    await timer.run();
    assert.deepEqual(await pending(), ['ack', 'new']);
    assert.equal(calls.length, 1);
    assert.ok(idle.cancelled);
    assert.equal((await nextTick()).due, base + 149_000);
  });

  await idleCase('an error advances a pending batch once and its repeat shares the paid request',
    async ({ timer, idle, calls }) => {
      const wakes = localPageStats.midpoint_wakes;
      const error = { ...arrival('urgent', a, urgent, 69_000), severity: 'error' };
      await db('events').insert(error);
      await timer.run();
      assert.equal(calls.length, 1);
      assert.ok(idle.cancelled);
      assert.equal(localPageStats.midpoint_wakes, wakes + 1);
      const next = await nextTick();
      assert.equal(next.due, clock + 2_000);
      clock = next.due - 1_000;
      const repeat = { ...arrival('again', a, urgent, clock - base), severity: 'error' };
      await db('events').insert(repeat);
      clock = next.due;
      await next.run();
      const later = await nextTick();
      assert.deepEqual(await pending(), ['ack']);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1].sort(), [backlog, urgent].sort());
      assert.equal((await db('llm_usage')).length, 2);
      const scored = await db('events').whereIn('id', [error.id, repeat.id]).pluck('template_id');
      assert.ok(scored[0]);
      assert.equal(scored[0], scored[1]);
      const template = await db('message_templates').where({ id: scored[0] }).first();
      assert.equal(template.occurrence_count, 2);
      assert.equal(template.score_count, 1);

      // A repeat after publication should be served entirely from the cache.
      clock = base + 120_000;
      await db('events').insert({ ...arrival('cached error', a, urgent, 110_000), severity: 'error' });
      await scan();
      assert.deepEqual(await pending(), ['ack']);
      assert.equal(later.cancelled, false);
      assert.equal(ticks.length, 0);
      assert.equal(calls.length, 2);
      assert.equal((await db('llm_usage')).length, 2);
    }, true);

  await idleCase('a slow local read overlaps the next minute scan and paid timer without a second leader',
    async ({ timer, idle, calls }) => {
      let release!: () => void;
      let started!: () => void;
      const waiting = new Promise<void>(resolve => { started = resolve; });
      const blocked = new Promise<void>(resolve => { release = resolve; });
      holdRead = () => { started(); return blocked; };
      const page = timer.run();
      let regular: Promise<void> | undefined;
      try {
        const held = await Promise.race([waiting.then(() => true), page.then(() => false)]);
        assert.ok(held, 'local query was not held');
        clock = base + 120_000;
        await scan();
        assert.deepEqual([localReads, locks, unlocks], [1, 1, 0]);
        assert.equal(idle.cancelled, false);
        clock = idle.due;
        regular = idle.run();
        await wait(0);
        assert.deepEqual([localReads, locks, unlocks], [1, 1, 0]);
        assert.equal(calls.length, 1);
        assert.equal(ticks.length, 0);
      } finally {
        release();
        await Promise.all([page, regular]);
      }
      await nextTick();
      assert.deepEqual([localReads, locks, unlocks], [1, 2, 2]);
      assert.deepEqual(calls, [['recent score'], [backlog]]);
      assert.deepEqual(await pending(), ['ack']);
      assert.equal((await db('llm_usage')).length, 2);
    }, true);
});
