// Standalone PG16 concurrency check. pg16.mjs creates its own disposable
// local database, never the configured application database.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {temporaryDatabase} from './pg16.mjs';
import {lockBatchSources} from '../dist/modules/ingest/sourceMatch.js';

const {db,close,version}=await temporaryDatabase();
try {
  await db.raw(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY);
    CREATE TABLE log_sources(id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems ON DELETE CASCADE);
    CREATE TABLE events(system_id uuid,log_source_id uuid);
  `);
  const a=randomUUID(), b=randomUUID();
  const source=randomUUID(), peer=randomUUID();
  await db('monitored_systems').insert([{id:a},{id:b}]);
  await db('log_sources').insert([{id:source,system_id:a},{id:peer,system_id:b}]);
  const batch=[{system_id:a,log_source_id:source},{system_id:b,log_source_id:peer}];
  const lockOwner=async trx=>{
    await trx('monitored_systems').where({id:a}).forUpdate().first();
    await trx('log_sources').where({system_id:a}).orderBy('id').select('id').forUpdate();
  };
  const write=rows=>db.transaction(async trx=>{
    await trx.raw("SET LOCAL lock_timeout='200ms'");
    if(!await lockBatchSources(trx,rows))return false;
    await trx('events').insert(rows);
    return true;
  });
  await db.transaction(async removal=>{
    await lockOwner(removal);
    assert.equal(await write(batch),false);
    assert.deepEqual(await db('events'),[]);
    assert.equal(await write([batch[1]]),true);
    assert.deepEqual(await db('events'),[batch[1]]);
  });
  await db.transaction(async ingest=>{
    assert.ok(await lockBatchSources(ingest,batch));
    assert.equal(await db.transaction(t=>lockBatchSources(t,batch)),true);
    await assert.rejects(db.transaction(async removal=>{
      await removal.raw("SET LOCAL lock_timeout='150ms'");
      await lockOwner(removal);
    }),{code:'55P03'});
    await ingest('events').insert(batch);
  });
  const times=[];
  const many=Array.from({length:8192},(_,i)=>batch[i%2]);
  await db.transaction(async trx=>{
    for(let i=0;i<55;i++){
      const start=performance.now();
      assert.ok(await lockBatchSources(trx,many));
      if(i>=5)times.push(performance.now()-start);
    }
    assert.equal(await lockBatchSources(trx,[{...batch[0],system_id:b}]),false);
  });
  await db.transaction(async removal=>{
    await lockOwner(removal);
    await removal('events').where({system_id:a}).del();
    await removal('monitored_systems').where({id:a}).del();
  });
  assert.equal(await write(batch),false);
  assert.deepEqual(await db('events'),[batch[1],batch[1]]);
  times.sort((x,y)=>x-y);
  console.log(JSON.stringify({version,rows:many.length,sources:2,trials:times.length,
    p50_ms:+times[24].toFixed(3),p95_ms:+times[47].toFixed(3),orphanRows:0}));
} finally {
  await close();
}
