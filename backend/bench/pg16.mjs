// Opt-in integration harness. Only our newly-created loopback container can
// be the target. There is deliberately no option for a database URL or host.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import knex from 'knex';

export async function temporaryDatabase() {
  const context = process.platform === 'win32' ? 'desktop-linux' : 'default';
  const password = randomUUID();
  const label = 'logpulse.test=' + randomUUID();
  const docker = (...args) => execFileSync('docker', ['--context',context,...args], {
    encoding:'utf8',windowsHide:true,env:{...process.env, POSTGRES_PASSWORD:password},
  }).trim();
  const endpoint = docker('context','inspect',context,'--format','{{.Endpoints.docker.Host}}');
  assert.match(endpoint,/^(npipe|unix):\/\//);
  const id = docker('run','-d','--rm','--pull=never','--label',label,
    '--tmpfs','/var/lib/postgresql/data:rw,size=384m','-p','127.0.0.1::5432',
    '-e','POSTGRES_PASSWORD','-e','POSTGRES_DB=logpulse_disposable','postgres:16-alpine');
  assert.match(id,/^[a-f0-9]{64}$/);
  let db;
  async function close() {
    try { if (db) await db.destroy(); }
    finally {
      const owned = docker('ps','--no-trunc','--filter','id='+id,'--filter','label='+label,'--format','{{.ID}}');
      if (owned === id) docker('stop','--time','5',id);
    }
  }
  try {
    const address = docker('port',id,'5432/tcp');
    assert.match(address,/^127\.0\.0\.1:[0-9]+$/);
    db = knex({client:'pg',connection:{
      host:'127.0.0.1',port:Number(address.split(':')[1]),database:'logpulse_disposable',
      user:'postgres',password,ssl:false,connectionTimeoutMillis:2000,
    },pool:{min:0,max:10},acquireConnectionTimeout:4000});
    let version;
    for(let i=0;i<60;i++){
      try { version=(await db.raw('SHOW server_version')).rows[0].server_version; break; }
      catch { await sleep(250); }
    }
    assert.match(version,/^16\./);
    return { db, version, close, query:(sql)=>db.raw(sql), exec:(sql)=>db.raw(sql) };
  } catch(err) { await close(); throw err; }
}

export async function integration(db) {
  const {withPipelineLeader,claimAnalysisJob,completeAnalysisJob} =
    await import('../dist/modules/pipeline/analysisQueue.js');
  const {evaluateAlerts,drainAlertOutbox} = await import('../dist/modules/alerting/evaluator.js');
  const migrations = {directory:fileURLToPath(new URL('../dist/db/migrations/',import.meta.url)),loadExtensions:['.js']};
  const [,files] = await db.migrate.latest(migrations);
  assert.ok(files.some(f=>f.startsWith('036_')));
  await db.seed.run({directory:fileURLToPath(new URL('../dist/db/seeds/',import.meta.url)),loadExtensions:['.js']});
  for (const name of files.slice(-3).reverse()) await db.migrate.down({...migrations,name});
  const [,rerun] = await db.migrate.latest(migrations);
  assert.equal(rerun.length,3);
  const owner=await withPipelineLeader(db,async()=>{
    assert.equal(await withPipelineLeader(db,async()=>true),undefined);
    return true;
  });
  assert.equal(owner,true);
  assert.equal(await withPipelineLeader(db,async()=>true),true);

  const sid=randomUUID(), wid=randomUUID(), channel=randomUUID(), rule=randomUUID();
  await db('monitored_systems').insert({id:sid,name:'concurrency-test'});
  await db('windows').insert({id:wid,system_id:sid,from_ts:new Date(Date.now()-300000),to_ts:new Date(),trigger:'time'});
  const contenders=await Promise.all([claimAnalysisJob(db,true),claimAnalysisJob(db,true)]);
  const claims=contenders.filter(Boolean);
  assert.equal(claims.length,1);
  assert.equal(await completeAnalysisJob(db,claims[0]),true);
  await db('notification_channels').insert({id:channel,type:'mock-disabled-network',name:'local',config:{}});
  await db('notification_rules').insert({id:rule,channel_id:channel,trigger_type:'threshold',
    trigger_config:{min_score:0.8},notify_only_on_state_change:true});
  await db('effective_scores').insert({system_id:sid,window_id:wid,criterion_id:6,effective_value:0.95});
  // Invalid test channel fails before network access. One queued attempt survives.
  await Promise.all(Array.from({length:8},()=>evaluateAlerts(db,wid)));
  assert.equal((await db('alert_state')).length,1);
  // Another evaluator may still hold the system lock when the winner
  // first tries SKIP LOCKED. Exercise the independent retry tick after
  // all eight release it. Concurrent drains must still attempt only once.
  const pending=await db('alert_outbox');
  assert.equal(pending.length,1);
  assert.ok(pending[0].attempts===0 || pending[0].attempts===1);
  assert.equal((await db('alert_history')).length,0);
  const sent=await Promise.all(Array.from({length:4},()=>drainAlertOutbox(db)));
  assert.deepEqual(sent,[0,0,0,0]);
  const queue=await db('alert_outbox');
  assert.equal(queue.length,1);
  assert.equal(queue[0].id,pending[0].id);
  assert.equal(queue[0].attempts,1);
  assert.equal((await db('alert_history')).length,0);
  await db('notification_channels').where({id:channel}).del();
  await db('monitored_systems').where({id:sid}).del();
  await db.raw('ALTER TABLE windows ADD COLUMN seq integer UNIQUE');
  return {migrations:files.length,reapplied:rerun,leaders:1,parallelClaims:2,claimed:1,
    parallelEvaluations:8,queued:1,parallelDrains:4,immediateAttempts:pending[0].attempts,attempts:queue[0].attempts};
}
