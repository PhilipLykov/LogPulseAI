import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { PGlite } from '@electric-sql/pglite';
import { up, down } from '../../db/migrations/036_analysis_queue.js';
import { up as installCutover } from '../../db/migrations/040_window_cutover.js';
import { up as addDeferral } from '../../db/migrations/038_analysis_deferral.js';
import { claimAnalysisJob, completeAnalysisJob, deferAnalysisJob, nextAnalysisWake, queueStatus, withPipelineLeader } from './analysisQueue.js';
import { createWindows } from './windowing.js';
import { EsEventSource } from '../../services/EsEventSource.js';
import { startWindowScanner } from './orchestrator.js';
import { runWindowWorkers, windowConcurrency, WindowProviderPaused } from './windowWorkers.js';
import { classifyLlmHttpError } from '../llm/llmErrors.js';
import { WindowNotReadyError } from './metaAnalyze.js';

async function queueDb(t: TestContext) {
  const pg = new PGlite();
  const db = knex({client:'pg',connection:{},pool:{min:0,max:1}});
  db.client.acquireRawConnection = async () => ({
    query({text,values}: {text:string;values:unknown[]}, cb: (err:unknown,res?:unknown)=>void) {
      if (/^\s*(CREATE|DROP)/.test(text) && !values.length) {
        pg.exec(text).then(()=>cb(null,{rows:[]}),cb);
      } else {
        pg.query(text,values).then(res=>cb(null,{...res,command:text.trim().split(/\s/)[0].toUpperCase(),
          rowCount:res.affectedRows}),cb);
      }
    },
  });
  db.client.destroyRawConnection = async () => {};
  t.after(async()=>{await db.destroy();await pg.close()});
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text, event_source text NOT NULL DEFAULT 'postgresql',
      es_connection_id uuid, es_config jsonb);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid NOT NULL REFERENCES monitored_systems,
      from_ts timestamptz NOT NULL,to_ts timestamptz NOT NULL,trigger text);
    CREATE TABLE events(id uuid DEFAULT gen_random_uuid(),system_id uuid, "timestamp" timestamptz);
    CREATE TABLE meta_results(window_id uuid, meta_scores jsonb NOT NULL DEFAULT '{"operational_risk":0}');
  `);
  return db;
}

test('indexed queue wake matches full status for held, deferred, leased and ready jobs', async t => {
  const db = await queueDb(t);
  await db.transaction(up);
  // Keep now() fixed, including at the exact lease boundary.
  await db.transaction(async trx => {
    const check = async (ready: boolean) => {
      const status = await queueStatus(trx);
      const wake = await nextAnalysisWake(trx);
      assert.deepEqual(wake, { ready: status.ready > 0, next_due: status.next_due });
      assert.equal(wake.ready, ready);
      return wake.next_due;
    };
    assert.equal(await check(false), null);
    const system_id = randomUUID();
    await trx('monitored_systems').insert({ id: system_id });
    const [held, leased, deferred, archived] = Array.from({ length: 4 }, () => randomUUID());
    await trx('windows').insert([held, leased, deferred, archived].map(id => ({
      id, system_id, trigger: 'time', from_ts: new Date(0), to_ts: new Date(1),
    })));
    await trx('analysis_jobs').update({ held: true, available_at: new Date(0) });
    assert.equal(await check(false), null);
    const job = (id: string) => trx('analysis_jobs').where({ window_id: id });
    await job(leased).update({ held: false, lease_id: randomUUID(), available_at: trx.raw("now()+interval '40 seconds'") });
    const expiry = await check(false);
    assert.ok(expiry);
    await job(deferred).update({ held: false, problem: 'waiting_events', available_at: trx.raw("now()+interval '15 seconds'") });
    assert.notDeepEqual(await check(false), expiry);
    await job(leased).update({ available_at: trx.fn.now() });
    await check(true);
    await job(leased).update({ available_at: trx.raw("now()-interval '1 minute'") });
    await check(true);
    await job(leased).update({ held: true });
    await job(archived).update({ held: false, historical: true, available_at: trx.fn.now() });
    await check(true);
    await job(held).update({ held: false, available_at: trx.fn.now() });
    await check(true);
  });
});

test('live cutoff splits the queue by window end, keeping active handoffs and deferred inputs separate', async t => {
  const db = await queueDb(t);
  await db.transaction(up);
  await addDeferral(db);
  await db.transaction(async trx => {
    const system_id = randomUUID();
    await trx('monitored_systems').insert({id:system_id});
    const [older, current, archive] = [randomUUID(),randomUUID(),randomUUID()];
    await trx('windows').insert([older,current,archive].map((id,i)=>({
      id,system_id,trigger:'time',from_ts:new Date(0),
      to_ts:trx.raw("now()-interval '5 minutes'+?::int * interval '1 microsecond'",[i-1]),
    })));
    await trx('analysis_jobs').where({window_id:archive}).update({historical:true});
    const status=await queueStatus(trx);
    assert.equal(status.live_ready,1);
    assert.equal(status.backlog_ready,2);
    assert.equal(status.ready,status.live_ready+status.backlog_ready);
    // An expired worker had committed the report but not completed handoff.
    await trx('meta_results').insert({window_id:older});
    await trx('analysis_jobs').where({window_id:older}).update({lease_id:randomUUID()});
    assert.equal(await claimAnalysisJob(trx,true),undefined);
    const retry=await claimAnalysisJob(trx,false);
    assert.ok(retry?.has_meta && !retry.historical);
    assert.equal(retry.window_id,older);
    await completeAnalysisJob(trx,retry);
    assert.equal((await claimAnalysisJob(trx,true))?.window_id,current);
  });
});

test('a fresh window bypasses the previous hour, only newer measured evidence retires old handoffs', async t => {
  const db=await queueDb(t);
  await db.transaction(up);
  await addDeferral(db);
  const system_id=randomUUID();
  await db('monitored_systems').insert({id:system_id});
  const end=Date.now()-1000;
  const windows=Array.from({length:12},(_,i)=>({
    id:randomUUID(),system_id,trigger:'time',
    from_ts:new Date(end-(12-i)*300_000),to_ts:new Date(end-(11-i)*300_000),
  }));
  await db('windows').insert(windows);
  const seen:string[]=[], handoffs:string[]=[];
  const latest=windows.at(-1)!.id;
  const n=await runWindowWorkers(db,{
    async paused(){return false;},
    async analyze(job){
      seen.push(job.window_id);
      assert.equal(job.historical,job.window_id!==latest);
      await db('meta_results').insert({window_id:job.window_id});
    },
    async alert(job){ handoffs.push(job.window_id); },
  });
  assert.equal(n,12);
  assert.deepEqual(seen,[latest,...windows.slice(0,-1).map(w=>w.id)]);
  assert.deepEqual(handoffs,[latest]);
  assert.equal((await queueStatus(db)).ready,0);
});

test('the reserved backlog slot cannot be stolen by a fresh system with an older turn', async t => {
  const db=await queueDb(t);
  await db.transaction(up);
  await addDeferral(db);
  const [a,b]=[randomUUID(),randomUUID()];
  await db('monitored_systems').insert([{id:a},{id:b}]);
  const make=(system_id:string,age:number)=>({
    id:randomUUID(),system_id,trigger:'time',
    from_ts:new Date(Date.now()-age-60_000),to_ts:new Date(Date.now()-age),
  });
  const live=make(a,1_000),old=make(a,1_200_000),other=make(b,2_000);
  await db('windows').insert([live,old,other]);
  await db('analysis_turns').insert({system_id:a,last_claim:new Date()});
  const selected=await claimAnalysisJob(db,false);
  assert.equal(selected?.window_id,old.id);
  // Age controls scheduling only. No later observation has been assessed.
  assert.equal(selected?.historical,false);
  assert.equal((await claimAnalysisJob(db,true))?.window_id,other.id);
});

test('closed, sparse windows, fair leases, restarts, backoff and historical isolation', async t => {
  const db = await queueDb(t);
  const [a,b] = [randomUUID(), randomUUID()];
  await db('monitored_systems').insert([{id:a,name:'a'},{id:b,name:'b'}]);
  const end=Date.now()-2000, step=60_000; // all three new slots belong to the live lane
  const window=(id:string,index:number,trigger='time')=>({
    id:randomUUID(),system_id:id,from_ts:new Date(end+(index-1)*step),to_ts:new Date(end+index*step),trigger,
  });
  const legacy = window(a,-11000);
  const init = window(a,-4);
  const history = window(b,-3);
  await db('windows').insert([legacy,init,history]);
  await db('meta_results').insert({window_id:init.id});
  await db.transaction(up);
  await addDeferral(db);
  const status=await queueStatus(db);
  assert.equal(status.legacy_held,1);
  assert.equal(status.ready,1);
  await db('windows').insert(window(a,24,'manual'));
  await db('events').insert([-4,-3,-1,0].map(i=>({system_id:a,timestamp:new Date(end+i*step)})));
  const created=await createWindows(db,{windowMinutes:1});
  assert.equal(created.length,3);
  assert.equal(created[0].from_ts,init.to_ts.toISOString());
  assert.equal(created[2].to_ts,new Date(end).toISOString());
  assert.equal((await createWindows(db,{windowMinutes:1})).length,0);
  assert.equal((await queueStatus(db)).ready,4);
  const first=await claimAnalysisJob(db,true);
  assert.ok(first);
  assert.equal(first.window_id,created[0].id);
  assert.equal(first.historical,false);
  const second=await claimAnalysisJob(db,false);
  assert.ok(second);
  assert.equal(second.system_id,b);
  assert.equal(second.historical,true);
  assert.equal((await queueStatus(db)).leased,2);
  // Two more due windows belong to A. Neither queue lane can overlap a lease.
  assert.equal(await claimAnalysisJob(db, true), undefined);
  assert.equal(await claimAnalysisJob(db, false), undefined);
  await db('analysis_jobs').where({window_id:first.window_id}).update({available_at:new Date(0)});
  const retry=await claimAnalysisJob(db,true);
  assert.ok(retry);
  assert.equal(retry.window_id,first.window_id);
  assert.notEqual(retry.lease_id,first.lease_id);
  assert.equal(await completeAnalysisJob(db,first),false);
  assert.equal(await deferAnalysisJob(db,retry,'waiting_events'),true);
  const row=await db('analysis_jobs').where({window_id:retry.window_id}).first();
  assert.equal(row.attempts,0);
  assert.equal(row.problem,'waiting_events');
  await completeAnalysisJob(db,second);
  assert.equal(await claimAnalysisJob(db,true),undefined);
  assert.equal(await claimAnalysisJob(db,false),undefined);
  // When inputs remain permanently absent, stop blocking this system after the grace period.
  await db('analysis_jobs').where({window_id:retry.window_id}).update({first_deferred_at:new Date(0)});
  const third=await claimAnalysisJob(db,true);
  assert.ok(third);
  await db('meta_results').insert({window_id:third.window_id});
  await db('analysis_jobs').where({window_id:third.window_id}).update({available_at:new Date(0)});
  const alreadyDone=await claimAnalysisJob(db,true);
  assert.ok(alreadyDone?.has_meta);
  await completeAnalysisJob(db,alreadyDone);
  await db('analysis_jobs').where({window_id:first.window_id}).update({available_at:new Date(0),attempts:7});
  const late=await claimAnalysisJob(db,true);
  assert.ok(late?.historical);
  assert.equal(late.window_id,first.window_id);
  await deferAnalysisJob(db,late,'analysis_error');
  assert.equal((await queueStatus(db)).failed,1);
  await db('windows').where({id:created[2].id}).del();
  assert.equal(await claimAnalysisJob(db,false),undefined);
  const past = window(b, -12000);
  await db('windows').insert(past);
  const expired = await claimAnalysisJob(db, false);
  assert.ok(expired);
  await deferAnalysisJob(db, expired, 'waiting_events');
  const outstanding = await db('analysis_jobs').where({window_id:past.id}).first();
  assert.equal(outstanding.held, true);
  assert.equal(outstanding.problem, 'expired_inputs');
  assert.equal(outstanding.attempts, 0);
  await db('windows').where({id:past.id}).del();
  await db.transaction(down);
  await db.transaction(up);
  await addDeferral(db);
  assert.equal((await queueStatus(db)).legacy_held,1);
});

test('leader releases only its connection, including failed advisory lock operations', async () => {
  for (const step of ['acquire_error', 'busy', 'locked', 'unlock_error', 'worker_error']) {
    let runs = 0, released = 0, unlocks = 0;
    const connection = {
      __knex__disposed: undefined as unknown,
      async query(sql: string) {
        if (sql.includes('unlock')) {
          unlocks++;
          if (step === 'unlock_error') throw new Error(step);
        } else if (step === 'acquire_error') throw new Error(step);
        return { rows: [{ acquired: step !== 'busy' }] };
      },
    };
    const db = { client: {
      acquireConnection: async () => connection,
      releaseConnection: async (c: unknown) => { assert.equal(c, connection); released++; },
    } } as unknown as import('knex').Knex;
    const work = withPipelineLeader(db, async () => {
      runs++;
      if (step === 'worker_error') throw new Error(step);
      return 42;
    });
    if (step.endsWith('_error')) await assert.rejects(work, new RegExp(step));
    else assert.equal(await work, step === 'busy' ? undefined : 42);
    assert.equal(released, 1);
    assert.equal(unlocks, runs);
    assert.equal(runs, Number(step !== 'busy' && step !== 'acquire_error'));
    assert.equal(Boolean(connection.__knex__disposed), step === 'unlock_error' || step === 'acquire_error');
  }
});

test('window concurrency defaults to one and rejects oversized or malformed settings', () => {
  for (const setting of ['0', '-1', '5', '1.5', '', 'NaN', '4workers']) {
    assert.equal(windowConcurrency(setting), 1);
  }
  for (let i = 1; i <= 4; i++) assert.equal(windowConcurrency(' ' + i + ' '), i);
});

test('minute scanner is independent of AI, coalesces scans, and stops during shutdown', async t => {
  const db = await queueDb(t);
  await db.transaction(up);
  await addDeferral(db);
  await db.schema.createTable('app_config', table => { table.text('key'); table.jsonb('value'); });
  await db('app_config').insert([
    { key: 'pipeline_config', value: { window_minutes: 1 } },
    { key: 'llm_provider_health', value: { state: 'paused' } },
  ]);
  const id = randomUUID();
  await db('monitored_systems').insert({ id });
  const tick = Date.now();
  await db('events').insert({ system_id: id, timestamp: new Date(tick - 30_000) });
  let scan!: () => Promise<void>;
  let cancelled = false;
  let reads = 0;
  const handle = { unref() {} };
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  t.mock.method(globalThis, 'setInterval', (callback: () => Promise<void>, ms: number) => {
    if (ms !== 60_000) return originalSet(callback, ms);
    scan = callback;
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', (timer: any) => {
    if (timer === handle) cancelled = true;
    else originalClear(timer);
  });
  db.on('query', q => { if (/from "app_config"/.test(q.sql)) reads++; });
  const scheduler = startWindowScanner(db);
  t.after(() => scheduler.stop());
  // The startup scan is still waiting for config. Concurrent timer ticks coalesce.
  await Promise.all([scan(), scan()]);
  for (let i = 0; i < 20 && !(await queueStatus(db)).ready; i++) await new Promise(r => setImmediate(r));
  assert.equal((await queueStatus(db)).ready, 1);
  assert.equal(reads, 1);
  const first = await db('windows').first();
  assert.equal(+first.to_ts - +first.from_ts, 60_000);
  await db('events').insert({ system_id: id, timestamp: new Date(+first.to_ts + 1_000) });
  t.mock.method(Date, 'now', () => +first.to_ts + 60_000);
  await scan();
  assert.equal((await queueStatus(db)).ready, 2);
  assert.equal((await db('meta_results')).length, 0);
  const inFlight = scan();
  scheduler.stop();
  await inFlight;
  assert.equal(cancelled, true);
  const count = reads;
  await scan();
  assert.equal(reads, count);
});

test('a changed ES owner cannot publish an earlier count or advance an empty interval',async t=>{
  const db=await queueDb(t);
  await db.transaction(up);
  const id=randomUUID();
  const original={event_source:'elasticsearch',es_connection_id:randomUUID(),
    es_config:{index_pattern:'one-*',query_filter:{term:{service:'alpha'}}}};
  await db('monitored_systems').insert({id,...original});
  const now=Date.parse('2026-12-20T10:15:00Z');
  t.mock.method(Date,'now',()=>now);
  const scan=()=>createWindows(db,{windowMinutes:1});
  const system=()=>db('monitored_systems').where({id});
  const locks:string[]=[];
  db.on('query',q=>{
    if (/from "monitored_systems".*for key share/i.test(q.sql)) locks.push('owner');
    if (/^(insert into|update) "window_scan_cursors"/i.test(q.sql)) locks.push('cursor');
  });
  let duringCount:()=>Promise<unknown>;
  let count=1, calls=0;
  // The single-connection fixture can perform this intervening commit
  // only when the external count runs outside the cursor transaction.
  t.mock.method(EsEventSource.prototype,'countEventsInTimeRange',async()=>{
    await duringCount();
    calls++;
    return count;
  });
  duringCount=()=>system().update({event_source:'postgresql'});
  assert.deepEqual(await scan(),[]);
  assert.equal(calls,1);
  assert.equal((await db('window_scan_cursors')).length,0);
  await system().update(original);
  duringCount=()=>system().del();
  assert.deepEqual(await scan(),[]);
  assert.equal(await system().first(),undefined);
  assert.deepEqual(locks,['owner','owner']);
  await db('monitored_systems').insert({id,...original});
  const cursor=new Date(now-60_000);
  await db('window_scan_cursors').insert({system_id:id,scanned_until:cursor});
  for (const change of [
    {es_connection_id:randomUUID()},
    {es_config:{...original.es_config,index_pattern:'two-*'}},
    {es_config:{...original.es_config,query_filter:{term:{service:'beta'}}}},
  ]) {
    await system().update(original);
    count=change.es_config?0:1;
    duringCount=()=>system().update(change);
    assert.deepEqual(await scan(),[]);
    assert.deepEqual((await db('window_scan_cursors').first()).scanned_until,cursor);
  }
  assert.equal(calls,5);
  assert.equal((await db('windows')).length,0);
  assert.equal((await db('analysis_jobs')).length,0);
  // A rename does not invalidate the count. A fresh scan reuses the
  // unchanged lower boundary and publishes exactly once.
  count=1;
  locks.length=0;
  duringCount=()=>system().update({name:'renamed'});
  const windows=await scan();
  assert.equal(windows.length,1);
  assert.equal(windows[0].from_ts,cursor.toISOString());
  assert.equal((await db('analysis_jobs')).length,1);
  assert.deepEqual(await scan(),[]);
  assert.equal(calls,6);
  assert.deepEqual(locks,['owner','cursor']);
});

test('an initial PG scan cannot recreate a cursor after the empty system switched to ES',async t=>{
  const db=await queueDb(t);
  await db.transaction(up);
  const id=randomUUID();
  await db('monitored_systems').insert({id});
  const transaction=db.transaction.bind(db);
  let switched=false;
  t.mock.method(db,'transaction',async (fn:any)=>{
    await db('monitored_systems').where({id}).update({event_source:'elasticsearch',
      es_connection_id:randomUUID(),es_config:{index_pattern:'logs-*'}});
    switched=true;
    return transaction(fn);
  });
  assert.deepEqual(await createWindows(db,{windowMinutes:1}),[]);
  assert.equal(switched,true);
  assert.equal((await db('window_scan_cursors')).length,0);
});

test('an incomplete ES owner cannot advance its cursor with a fallback PostgreSQL count',async t=>{
  const db=await queueDb(t);
  await db.transaction(up);
  const id=randomUUID();
  await db('monitored_systems').insert({id,event_source:'elasticsearch',es_config:{index_pattern:'logs-*'}});
  await db('events').insert({system_id:id,timestamp:new Date(Date.now()-30_000)});
  assert.deepEqual(await createWindows(db,{windowMinutes:1}),[]);
  assert.equal((await db('window_scan_cursors')).length,0);
  assert.equal((await db('analysis_jobs')).length,0);
});

test('AI tick and independent replicas cannot commit the same batch twice', async t => {
  const db = await queueDb(t);
  await db.transaction(up);
  await addDeferral(db);
  const id = randomUUID();
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  await db('monitored_systems').insert({ id });
  await db('events').insert([-30_000, 5_000, 65_000].map(offset => ({
    system_id: id, timestamp: new Date(now + offset),
  })));
  // A second handle bypasses local coalescing and exercises the cursor CAS.
  const replica = db.withUserParams({ replica: 2 });
  const race = () => Promise.all([db, db, replica].map(client => createWindows(client, { windowMinutes: 1 })));
  const initial = (await race()).flat();
  assert.equal(initial.length, 1);
  clock += 120_000;
  const next = (await race()).flat();
  assert.equal(next.length, 2);
  assert.equal(next[0].from_ts, initial[0].to_ts);
  assert.equal(next[1].from_ts, next[0].to_ts);
  assert.equal((await queueStatus(db)).ready, 3);
  assert.equal((await db('windows')).length, 3);
  assert.equal((await race()).flat().length, 0);
});

test('sub-millisecond cursors advance once and preserve half-open boundaries', async t => {
  const db = await queueDb(t);
  await db.transaction(up);
  const id = randomUUID();
  await db('monitored_systems').insert({ id });
  const stamp = (minute: number, suffix = '455') => `2026-12-19T12:0${minute}:00.123${suffix}Z`;
  await db('window_scan_cursors').insert({ system_id: id, scanned_until: stamp(0) });
  await db('events').insert([stamp(0,'454'), stamp(1,'454'), stamp(1)].map(timestamp => ({ system_id: id, timestamp })));
  let now = Date.parse(stamp(1));
  t.mock.method(Date, 'now', () => now);
  const scan = () => createWindows(db, {windowMinutes:1});
  assert.deepEqual(await scan(), []);
  now += 60_001;
  assert.deepEqual((await scan()).map(w => [w.from_ts, w.to_ts]), [[stamp(0), stamp(1)], [stamp(1), stamp(2)]]);
  assert.deepEqual(await scan(), []);
  assert.equal((await db('window_scan_cursors').where({ scanned_until: stamp(2) })).length, 1);
});

test('recently empty PG slot stays eligible for stragglers without delaying busy slots',async t=>{
  const db=await queueDb(t);
  await db.transaction(up);
  const initial=randomUUID(), late=randomUUID(), busy=randomUUID();
  const end=Date.now()-1000;
  let clock=end+1000;
  t.mock.method(Date,'now',()=>clock);
  await db('monitored_systems').insert([initial,late,busy].map(id=>({id})));
  await db('window_scan_cursors').insert([late,busy].map(system_id=>({system_id,scanned_until:new Date(end-60000)})));
  await db('events').insert({system_id:busy,timestamp:new Date(end-1)});
  const replica=db.withUserParams({replica:2});
  const scan=async()=> (await Promise.all([db,replica].map(c=>createWindows(c,{windowMinutes:1})))).flat();
  assert.deepEqual((await scan()).map(w=>w.system_id),[busy]);
  await db('events').insert([
    {system_id:late,timestamp:new Date(end-100)},
    {system_id:late,timestamp:new Date(end)},
    {system_id:initial,timestamp:new Date(end+800)},
  ]);
  clock=end+6100;
  const recovered=await scan();
  assert.deepEqual(recovered.map(w=>w.system_id).sort(),[initial,late].sort());
  assert.equal(recovered.find(w=>w.system_id===late)?.to_ts,new Date(end).toISOString());
  assert.equal(recovered.find(w=>w.system_id===initial)?.to_ts,new Date(end+1000).toISOString());
  clock=end+60001;
  assert.deepEqual((await scan()).map(w=>w.from_ts),[new Date(end).toISOString()]);
  assert.deepEqual(await scan(),[]);
  assert.equal((await db('windows')).length,4);
  assert.equal((await queueStatus(db)).ready,4);
  clock=end+66000;
  assert.deepEqual(await scan(),[]);
  assert.equal((await db('window_scan_cursors').where({scanned_until:new Date(end+60000)})).length,2);
});

test('scanner gaps before cutover cannot trigger live notifications', async t => {
  const db = await queueDb(t);
  await db.transaction(up);
  await addDeferral(db);
  await db.schema.createTable('knex_migrations', table => {
    table.text('name');
    table.timestamp('migration_time', {useTz:true});
  });
  const at = Date.now() - 180_000;
  await db('knex_migrations').insert({name:'036_analysis_queue.js',migration_time:new Date(at)});
  await installCutover(db);
  const id = randomUUID();
  await db('monitored_systems').insert({ id });
  await db('windows').insert([-8*86_400_000,-1,0,60_000].map(delta=>({
    id:randomUUID(),system_id:id,from_ts:new Date(at+delta-60_000),to_ts:new Date(at+delta),trigger:'time',
  })));
  const rows = await db('analysis_jobs').orderBy('to_ts');
  assert.deepEqual(rows.map(j => [j.historical,j.held,j.problem]), [
    [true,true,'legacy_hold'],[true,false,null],[false,false,null],[false,false,null],
  ]);
  assert.equal((await claimAnalysisJob(db,true))?.window_id,rows[2].window_id);
});

test('bounded dispatch with one shared DB connection', { timeout: 20_000 }, async t => {
  const original = process.env.LOGPULSE_WINDOW_CONCURRENCY;
  t.after(() => {
    if (original === undefined) delete process.env.LOGPULSE_WINDOW_CONCURRENCY;
    else process.env.LOGPULSE_WINDOW_CONCURRENCY = original;
  });
  const db = await queueDb(t);
  await db.transaction(up);
  await addDeferral(db);
  const systems = Array.from({ length: 5 }, () => randomUUID());
  await db('monitored_systems').insert(systems.map(id => ({ id })));
  const end = Date.now() - 1000;
  const reset = async (counts: number[]) => {
    await db('windows').del();
    await db('analysis_turns').del();
    await db('meta_results').del();
    const rows = counts.flatMap((n, i) => Array.from({ length: n }, (_, k) => ({
      id: randomUUID(), system_id: systems[i], trigger: 'time',
      from_ts: new Date(end - (n - k) * 60_000 + i),
      to_ts: new Date(end - (n - k - 1) * 60_000 + i),
    })));
    await db('windows').insert(rows);
    return rows;
  };
  const unpaused = async () => false;
  const done = async () => {};
  await t.test('four systems overlap, a fifth rotates in, each owns only one active window through delivery', async () => {
    process.env.LOGPULSE_WINDOW_CONCURRENCY = '4';
    const rows = await reset([3, 3, 3, 3, 3]);
    const active = new Set<string>();
    const visits: string[] = [];
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const analyzed = await runWindowWorkers(db, {
      paused: unpaused,
      async analyze(job) {
        assert.ok(!active.has(job.system_id));
        active.add(job.system_id);
        visits.push(job.system_id);
        started.push(job.window_id);
        if (active.size === 4) release();
        await gate;
        // All four workers must still be able to query through a size-1 pool.
        await queueStatus(db);
      },
      async alert(job) {
        await queueStatus(db);
        assert.equal(active.delete(job.system_id), true);
      },
    });
    assert.equal(analyzed, rows.length);
    assert.equal(new Set(visits.slice(0, 5)).size, 5);
    assert.equal(active.size, 0);
    for (const system of systems) {
      const ids: string[] = rows.filter(r => r.system_id === system).map(r => r.id);
      assert.deepEqual(started.filter(id => ids.includes(id)), ids);
    }
    assert.equal((await db('analysis_jobs')).length, 0);
  });
  await t.test('32 is a shared cap, and a single busy system keeps draining', async () => {
    await reset([35]);
    const tasks = { paused: unpaused, analyze: done, alert: done };
    assert.equal(await runWindowWorkers(db, tasks), 32);
    assert.equal((await queueStatus(db)).ready, 3);
    assert.equal(await runWindowWorkers(db, tasks), 3);
  });
  await t.test('one in four claims serves history under sustained recent load', async () => {
    process.env.LOGPULSE_WINDOW_CONCURRENCY = '1';
    const rows = await reset([3, 3, 3, 1]);
    const last = rows.at(-1)!;
    await db('analysis_jobs').where({ window_id: last.id }).update({ historical: true });
    const order: string[] = [];
    const alerts: string[] = [];
    await runWindowWorkers(db, {
      paused: unpaused,
      async analyze(job) { order.push(job.window_id); },
      async alert(job) { alerts.push(job.window_id); },
    });
    assert.equal(order.indexOf(last.id), 3);
    assert.ok(!alerts.includes(last.id));
  });
  await t.test('a brief input delay preserves the alert order, without blocking another system', async () => {
    process.env.LOGPULSE_WINDOW_CONCURRENCY = '1';
    const [high, low, other] = await reset([2, 1]);
    let ready = false;
    const delivered: string[] = [];
    const tasks = {
      paused: unpaused,
      async analyze(job: { window_id: string }) {
        if (job.window_id === high.id && !ready) throw new WindowNotReadyError('pending events');
        await db('meta_results').insert({ window_id: job.window_id });
      },
      async alert(job: { window_id: string }) { delivered.push(job.window_id); },
    };
    assert.equal(await runWindowWorkers(db, tasks), 1);
    assert.deepEqual(delivered, [other.id]);
    const query = () => db('analysis_jobs').where({window_id:high.id});
    const since = (await query().first()).first_deferred_at;
    assert.ok(since);
    await query().update({available_at:new Date(0)});
    assert.equal(await runWindowWorkers(db, tasks), 0);
    assert.deepEqual((await query().first()).first_deferred_at, since);
    ready = true;
    await query().update({available_at:new Date(0)});
    assert.equal(await runWindowWorkers(db, tasks), 2);
    assert.deepEqual(delivered, [other.id, high.id, low.id]);
  });
  await t.test('a later no-data result does not suppress a delayed alert, but a measured zero does', async () => {
    for (const [newerScores, explicitHistory, expectAlert] of [
      [{}, false, true],
      [{ operational_risk: 0 }, false, false],
      [{ operational_risk: 0.9 }, false, false],
      [{}, true, false],
    ] as const) {
      const [older, newer, other] = await reset([2, 1]);
      // A waiting window became ready after its successor was completed.
      // A real result on another system cannot supersede this window.
      await db('meta_results').insert([
        { window_id: newer.id, meta_scores: JSON.stringify(newerScores) },
        { window_id: other.id, meta_scores: JSON.stringify({ operational_risk: 0 }) },
      ]);
      await db('analysis_jobs').whereIn('window_id', [newer.id, other.id]).del();
      await db('analysis_jobs').where({window_id: older.id}).update({
        historical: explicitHistory, problem: 'waiting_events', first_deferred_at: new Date(0),
      });
      const alerts: string[] = [];
      assert.equal(await runWindowWorkers(db, {
        paused: unpaused,
        async analyze(job) {
          assert.equal(job.historical, !expectAlert);
          await db('meta_results').insert({ window_id: job.window_id, meta_scores: '{"operational_risk":0.95}' });
        },
        async alert(job) { alerts.push(job.window_id); },
      }), 1);
      assert.deepEqual(alerts, expectAlert ? [older.id] : []);
      assert.equal((await queueStatus(db)).ready, 0);
    }
  });
  await t.test('a failed alert handoff cannot be silently superseded by the next window', async () => {
    process.env.LOGPULSE_WINDOW_CONCURRENCY = '1';
    const [high, low, other] = await reset([2, 1]);
    const analyses: string[] = [];
    const delivered: string[] = [];
    let fail = true;
    const tasks = {
      paused: unpaused,
      async analyze(job: { window_id: string }) {
        analyses.push(job.window_id);
        await db('meta_results').insert({ window_id: job.window_id });
      },
      async alert(job: { window_id: string }) {
        if (fail && job.window_id === high.id) {
          fail = false;
          throw new Error('simulated handoff failure before alert state commit');
        }
        delivered.push(job.window_id);
      },
    };
    await runWindowWorkers(db, tasks);
    // A newer low observation would advance the watermark and lose the high.
    // Neither an unrelated system nor a completed paid analysis should wait.
    assert.deepEqual(delivered, [other.id]);
    const pending = await db('analysis_jobs').where({ window_id: high.id }).first();
    assert.equal(pending.problem, 'alert_error');
    assert.equal(pending.attempts, 1);
    await db('analysis_jobs').where({ window_id: high.id }).update({ available_at: new Date(0) });
    await runWindowWorkers(db, tasks);
    assert.deepEqual(delivered, [other.id, high.id, low.id]);
    assert.deepEqual(analyses, [high.id, other.id, low.id]);
    assert.equal((await db('analysis_jobs')).length, 0);
  });
  await t.test('backlog gets its fourth turn even when each pass can start just one window', async t => {
    process.env.LOGPULSE_WINDOW_CONCURRENCY = '1';
    // The fake clock advances PostgreSQL in PGlite as well. Keep a
    // fourth live contender inside the five-minute boundary at +273s.
    const rows = await reset([4, 1]);
    const history = rows.at(-1)!;
    await db('analysis_jobs').where({ window_id: history.id }).update({ historical: true });
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const starts: string[] = [];
    const tasks = {
      paused: unpaused, alert: done,
      async analyze(job: { window_id: string }) {
        starts.push(job.window_id);
        clock += 91_000;
      },
    };
    for (let i = 0; i < 4; i++) assert.equal(await runWindowWorkers(db, tasks), 1);
    assert.deepEqual(starts, [rows[0].id, rows[1].id, rows[2].id, history.id]);
  });
  await t.test('a quota failure latches the pass, waits for its sibling and preserves earlier attempts', async () => {
    process.env.LOGPULSE_WINDOW_CONCURRENCY = '2';
    const [first] = await reset([1, 1, 1, 1]);
    await db('analysis_jobs').where({ window_id: first.id }).update({ attempts: 3 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started: string[] = [];
    let delivered = false;
    const count = await runWindowWorkers(db, {
      paused: unpaused,
      async analyze(job) {
        started.push(job.window_id);
        if (job.window_id === first.id) {
          await gate;
          throw classifyLlmHttpError(429, '{"error":{"code":"insufficient_quota"}}');
        }
        release();
        await queueStatus(db);
      },
      async alert() { delivered = true; },
    });
    assert.equal(delivered, true);
    assert.equal(count, 1);
    assert.equal(started.length, 2);
    const job = await db('analysis_jobs').where({ window_id: first.id }).first();
    assert.equal(job.problem, 'provider_pause');
    assert.equal(job.lease_id, null);
    assert.equal(job.attempts, 3);
    assert.equal((await queueStatus(db)).ready, 2);
  });
  await t.test('a pause after preparing a summary keeps the job without spending attempts or alerting', async () => {
    const [candidate] = await reset([1]);
    let alerts=0;
    const done=await runWindowWorkers(db, {
      paused:unpaused, async analyze(){throw new WindowProviderPaused();}, async alert(){alerts++;}
    });
    const job=await db('analysis_jobs').where({window_id:candidate.id}).first();
    assert.equal(done,0);
    assert.equal(alerts,0);
    assert.equal(job.problem,'provider_pause');
    assert.equal(job.attempts,0);
    assert.equal(job.lease_id,null);
  });
  await t.test('separate errors retain their own attempt counts, committed meta is reused', async () => {
    const [waiting, failed, delivery] = await reset([1, 1, 1, 1]);
    await db('analysis_jobs').where({ window_id: failed.id }).update({ attempts: 7 });
    await db('meta_results').insert({ window_id: delivery.id });
    const seen: string[] = [];
    const count = await runWindowWorkers(db, {
      paused: unpaused,
      async analyze(job) {
        seen.push(job.window_id);
        if (job.window_id === waiting.id) throw new WindowNotReadyError('pending events');
        if (job.window_id === failed.id) throw new Error('simulated inference failure');
      },
      async alert(job) {
        if (job.window_id === delivery.id) throw new Error('simulated handoff failure');
      },
    });
    assert.equal(count, 1);
    assert.ok(!seen.includes(delivery.id));
    const jobs = await db('analysis_jobs').select('*');
    assert.equal(jobs.length, 3);
    for (const [row, attempts, problem] of [
      [waiting, 0, 'waiting_events'], [failed, 8, 'analysis_error'], [delivery, 1, 'alert_error'],
    ] as const) {
      const retry = jobs.find(j => j.window_id === row.id);
      assert.equal(retry.attempts, attempts);
      assert.equal(retry.problem, problem);
      assert.equal(retry.held, attempts === 8);
      assert.equal(retry.lease_id, null);
    }
  });
  await t.test('no lease is stranded when a pause arrives while claiming', async () => {
    await reset([1, 1]);
    let reads = 0;
    const count = await runWindowWorkers(db, {
      paused: async () => ++reads > 1, analyze: done, alert: done,
    });
    assert.equal(count, 0);
    const status = await queueStatus(db);
    assert.equal(status.deferred, 1);
    assert.equal(status.ready, 1);
    assert.equal(status.leased, 0);
  });
});
