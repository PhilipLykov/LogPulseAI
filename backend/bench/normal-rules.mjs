// From backend after building: node bench/normal-rules.mjs
// Two isolated JS runtimes, independent Knex pools, one disposable PostgreSQL.
// Direct handler tests use synthetic permissions. No application server or AI.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { temporaryDatabase } from './pg16.mjs';

process.env.DOTENV_CONFIG_PATH = '__normal_rule_test_no_env__';
globalThis.fetch = async () => { throw new Error('Unexpected network call'); };

async function serve() {
  const { connection, system } = workerData;
  assert.equal(connection.host, '127.0.0.1');
  assert.equal(connection.database, 'logpulse_disposable');
  const { default: config } = await import('../dist/db/knexConfig.js');
  config.connection = connection;
  config.pool = { min: 0, max: 4 };
  const { getDb, closeDb } = await import('../dist/db/index.js');
  const db = getDb();
  assert.equal(db.client.config.connection.port, connection.port);
  const { registerNormalBehaviorRoutes } = await import('../dist/modules/normalBehavior/routes.js');
  const { queueEffectiveScoreRecalc } = await import('../dist/modules/events/recalcQueue.js');
  const routes = {};
  const attach = method => (path, opts, callback) => {
    if (path.endsWith('/impact')) routes.impact = callback;
    else if (!path.endsWith('/preview')) routes[method] = callback;
  };
  await registerNormalBehaviorRoutes({
    get: attach('get'), put: attach('put'), post: attach('post'), delete: attach('delete')
  });
  parentPort.on('message', async ({ method, id, body, query }) => {
    if (method === 'close') {
      for (const scope of [system, null]) assert.ok((await queueEffectiveScoreRecalc(db, scope)).ok);
      await closeDb();
      parentPort.postMessage('closed');
      parentPort.close();
      return;
    }
    const request = {
      params: { id }, body, query, ip: '127.0.0.1',
      ...(method === 'impact' ? { currentUser: { id: 'local-history' } } : { apiKey: { name: 'isolated-test' } }),
      grantedPermissions: new Set(['events:view','dashboard:view','events:acknowledge'])
    };
    let status = 200, data;
    await routes[method](request, {
      code(code) { status = code; return this; }, send(value) { data = value; }
    });
    parentPort.postMessage({ status, data });
  });
  parentPort.postMessage((await db.raw('SELECT pg_backend_pid() AS pid')).rows[0].pid);
}

// Each worker has only one request outstanding. Wait for BOTH writers to
// reach the same lock on separate PG sessions before releasing the barrier.
async function race(db, clients, tasks) {
  let replies;
  await db.transaction(async trx => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended('logpulse.normal_behavior_templates',0))");
    replies = Promise.all(tasks.map((data, i) => clients[i](data)));
    replies.catch(() => {}); // Keep any worker error for the awaited result.
    for (let i = 0; i < 80; i++) {
      const { rows } = await trx.raw("SELECT count(DISTINCT pid)::int AS blocked FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
      if (rows[0].blocked === 2) return;
      await delay(10);
    }
    throw new Error('Two concurrent writers did not reach the lock');
  });
  return replies;
}

// In this disposable database only, shadow events in a schema visible
// exclusively to the worker connections to test a real statement timeout.
async function verifyImpact(db, clients, system, source) {
  const second = randomUUID(), other = randomUUID(), external = randomUUID(), esSource = randomUUID();
  const stamp = new Date(Date.now() - 5000).toISOString();
  await db('monitored_systems').insert([
    { id: second, name: 'second', event_source: 'postgresql' },
    { id: external, name: 'external', event_source: 'elasticsearch' }
  ]);
  await db('log_sources').insert([
    { id: other, system_id: second, label: 'test', selector: '{}' },
    { id: esSource, system_id: external, label: 'es', selector: '{}' }
  ]);
  // Two systems interleaved by UUID. IDs 2005..4004 must win the global
  // cut, including the acknowledged error on the boundary, excluding 2004.
  await db.raw(`
    INSERT INTO events (id,system_id,log_source_id,"timestamp",normalized_hash,message,severity,acknowledged_at)
    SELECT lpad(g::text,32,'0')::uuid,
      CASE WHEN g%2=1 THEN ?::uuid ELSE ?::uuid END,
      CASE WHEN g%2=1 THEN ?::uuid ELSE ?::uuid END, ?::timestamptz,'history-'||g,
      CASE WHEN g IN (2,2004,2005,2006) THEN 'flag' ELSE 'sample' END,
      CASE WHEN g=2006 THEN 'info' ELSE 'error' END,
      CASE WHEN g=2005 THEN now() END
    FROM generate_series(1,4004) g`, [system,second,source,other,stamp]);
  await db('events').insert([
    { id: randomUUID(), system_id: external, log_source_id: esSource, normalized_hash: 'ext',
      timestamp: new Date(), message: 'flag', severity: 'critical' },
    { id: randomUUID(), system_id: system, log_source_id: source, normalized_hash: 'future',
      timestamp: new Date(Date.now() + 3600000), message: 'flag', severity: 'critical' }
  ]);
  const check = (scope, i = 0) => clients[i]({method:'impact', body:{
    system_id:scope,pattern:'^flag$',pattern_format:'regex',host_pattern:null,program_pattern:null
  }});
  const counts = async (scope, i) => {
    const {status,data} = await check(scope,i);
    assert.equal(status,200,JSON.stringify(data));
    const {from,to,...aggregate} = data;
    assert.equal(Date.parse(to)-Date.parse(from),86400000);
    return aggregate;
  };
  const expected = {examined:2000,matched:2,error_plus:1,systems:2,truncated:true,oldest:stamp,external:true};
  assert.deepEqual(await counts(null),expected);
  assert.deepEqual(await counts(system),{...expected,systems:1,matched:1,external:false});
  assert.deepEqual(await counts(second),{...expected,systems:1,external:false});
  assert.equal((await check(external)).data.code,'external_source');
  await db.transaction(async trx => {
    await trx.raw('LOCK TABLE public.events IN ACCESS EXCLUSIVE MODE');
    const blocked = await check(null,1);
    assert.deepEqual([blocked.status,blocked.data.code],[503,'impact_timeout']);
  });
  await db.raw('CREATE VIEW impact_guard.events AS SELECT e.* FROM public.events e CROSS JOIN (SELECT pg_sleep(4)) AS wait');
  try {
    const start = performance.now();
    const slow = await check(null,1);
    assert.deepEqual([slow.status,slow.data.code],[503,'impact_timeout']);
    assert.ok(performance.now()-start >= 1000);
  } finally {
    await db.raw('DROP VIEW impact_guard.events');
  }
  assert.deepEqual(await counts(null,1),expected);
  assert.equal((await db('audit_log').where('resource_type','normal_behavior_template')).length,8);
  return { tied:4004, boundary:2005, timeouts:2, recovered:true };
}

async function verify() {
  const { db, version, close } = await temporaryDatabase();
  const workers = [];
  try {
    for (const stage of ['migrations', 'seeds']) {
      const directory = fileURLToPath(new URL('../dist/db/' + stage + '/', import.meta.url));
      const options = { directory, loadExtensions: ['.js'] };
      if (stage === 'migrations') await db.migrate.latest(options);
      else await db.seed.run(options);
    }
    const system = randomUUID(), source = randomUUID(), id = randomUUID();
    await db('monitored_systems').insert({ id: system, name: 'local check', event_source: 'postgresql' });
    await db('log_sources').insert({ id: source, system_id: system, label: 'test', selector: '{}' });
    const stamp = new Date(Date.now() - 60_000);
    await db('events').insert({
      system_id: system, log_source_id: source, id, normalized_hash: id, timestamp: stamp,
      received_at: stamp, message: 'worker ready', severity: 'info', host: 'local', program: 'agent'
    });
    await db.raw('CREATE SCHEMA impact_guard');
    const connection = { ...db.client.config.connection, password: db.client.config.connection.password,
      options: '-c search_path=impact_guard,public' };
    const clients = [], pids = new Set();
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { connection, system } });
      workers.push(worker);
      pids.add((await once(worker, 'message'))[0]);
      clients.push(async task => {
        const reply = once(worker, 'message', { signal: AbortSignal.timeout(10_000) });
        worker.postMessage(task);
        return (await reply)[0];
      });
    }
    assert.equal(pids.size, 2);
    const send = clients[0];
    const body = { system_id: system, event_id: id, event_system_id: system,
      pattern_format: 'regex', pattern: 'worker .*', host_pattern: '^local$', program_pattern: '^agent$' };
    const create = { method: 'post', body };
    for (const scope of [system, null]) {
      const task = { ...create, body: { ...body, system_id: scope } };
      const pair = await race(db, clients, [task, task]);
      const a = pair.find(r => r.status === 201)?.data;
      assert.ok(a?.version);
      assert.equal(a.pattern_regex, body.pattern);
      assert.equal(pair.find(r => r.status === 409)?.data.code, 'duplicate_rule');
      assert.equal((await db('normal_behavior_templates').where({ system_id: scope })).length, 1);
      const edit = { method: 'put', id: a.id };
      const changes = await race(db, clients, ['one','two'].map(notes =>
        ({ ...edit, body: { expected_version: a.version, notes } })));
      const b = changes.find(r => r.status === 200)?.data;
      assert.ok(b?.version && b.version !== a.version);
      assert.equal(changes.find(r => r.status === 409)?.data.code, 'stale_version');
      const remove = { method: 'delete', id: a.id, query: { expected_version: a.version } };
      assert.equal((await send(remove)).data.code, 'stale_version');
      const different = { ...edit, body: {
        expected_version: b.version, pattern_format: 'regex', pattern: '^worker failed$'
      } };
      assert.equal((await send(different)).data.code, 'sample_mismatch');
      const disabled = (await send({ ...edit, body: { expected_version: b.version, enabled: false } })).data;
      assert.equal(disabled.enabled, false);
      const resume = { ...edit, body: { expected_version: disabled.version, enabled: true } };
      const winners = await race(db, clients, [resume, task]);
      assert.equal(winners.filter(r => r.status === 201 || r.status === 200).length, 1);
      assert.equal(winners.find(r => r.status === 409)?.data.code, 'duplicate_rule');
      assert.equal((await db('normal_behavior_templates').where({ system_id: scope, enabled: true })).length, 1);
      const audits = await db('audit_log').where('resource_type', 'normal_behavior_template');
      assert.equal(audits.length, scope ? 4 : 8);
    }
    const rejected = await send({ ...create, body: { ...body, pattern: '^worker failed$' } });
    assert.equal(rejected.data.code, 'sample_mismatch');
    const impact = await verifyImpact(db, clients, system, source);
    for (const client of clients) assert.equal(await client({ method: 'close' }), 'closed');
    console.log('MEASUREMENTS', JSON.stringify({ version, sessions: pids.size, races: 6, audits: 8, activeRules: 2, impact }));
  } finally {
    try { await Promise.all(workers.map(worker => worker.terminate())); }
    finally { await close(); }
  }
}

if (isMainThread) await verify();
else await serve();
