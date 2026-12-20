// Run after npm run build. Isolated PG16, production migrations, no model or network input.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {temporaryDatabase} from './pg16.mjs';
import {reserveReport,reportStatus} from '../dist/modules/dashboard/manualReport.js';

const {db,version,close}=await temporaryDatabase();
try {
  await db.migrate.latest({directory:fileURLToPath(new URL('../dist/db/migrations/',import.meta.url)),loadExtensions:['.js']});
  const sid=randomUUID(),other=randomUUID();
  await db('monitored_systems').insert([{id:sid,name:'Concurrency 1'},{id:other,name:'Concurrency 2'}]);
  const alice={ip:'127.0.0.1',currentUser:{id:randomUUID(),username:'alice'}};
  const bob={ip:'127.0.0.1',currentUser:{id:randomUUID(),username:'bob'}};
  const keys=Array.from({length:8},()=>randomUUID().replaceAll('-',''));
  const request=Array.from({length:24},(_,i)=>keys[i%keys.length]);
  const submit=()=>Promise.all(request.map(key=>reserveReport(db,alice,sid,7,key)));
  const first=await submit();
  const active=first.filter(r=>r.kind==='new');
  assert.equal(active.length,1);
  const {window:{id},audit}=active[0];
  for (const r of first) assert.equal(r.kind==='new'?r.window.id:r.id,id);
  assert.equal((await reserveReport(db,bob,sid,7,keys[0])).kind,'busy');
  const count=async q=>Number((await q.count('* as n').first()).n);
  assert.equal(await count(db('audit_log').where({resource_id:id})),keys.length);
  // Only the original reservation could dispatch a call. Mimic its terminal outcome.
  await db('audit_log').insert({...audit,id:randomUUID(),action:'manual_report_finished',details:JSON.stringify({failure:'provider'})});
  const next=await reserveReport(db,alice,sid,7,randomUUID().replaceAll('-',''));
  assert.equal(next.kind,'new');
  const replay=await submit();
  for (const r of replay) assert.deepEqual(r,{kind:'existing',id});
  for (const key of keys) {
    const get=(owner,system)=>reportStatus(db,'user:'+owner.currentUser.id,system,'request-'+key);
    assert.equal((await get(alice,sid)).status,'error');
    assert.equal(await get(bob,sid),null);
    assert.equal(await get(alice,other),null);
  }
  assert.equal((await reserveReport(db,alice,other,7,keys[0])).kind,'new');
  assert.equal(await count(db('audit_log').where({resource_id:id})),keys.length+1);
  assert.equal(await count(db('windows').where({system_id:sid,trigger:'manual'})),2);
  assert.equal(await count(db('analysis_jobs').where({system_id:sid})),0);
  console.log('MEASUREMENTS '+JSON.stringify({version,starts:request.length,tokens:keys.length,
    jobs:active.length,retriedAfterCompletion:replay.length,newOnRetry:replay.filter(r=>r.kind==='new').length,
    ownerAndSystemChecks:2*keys.length,scheduledJobs:0}));
} finally {await close();}
