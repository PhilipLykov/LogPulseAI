import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { isStorageFailure, storageBursts, storageExplanation } from './storageEvidence.js';

const obj = {event:'unhandled_exception',errno:28,summary:'The service encountered an unexpected error. error: OSError; storage is full (errno 28)'};
const message=JSON.stringify(obj);
const row=(n:number)=>({timestamp:new Date(n),message,host:'test',log_source_id:'one',source_ip:'192.0.2.1'});

test('requires both a structured current fault and corroborating error number',()=>{
  assert.equal(isStorageFailure('- - '+message),true);
  assert.equal(isStorageFailure(JSON.stringify({event:'archive_fault',error_errno:28,summary:'Archive working storage is full, queued data is retained.'})),true);
  assert.equal(isStorageFailure(JSON.stringify({...obj,simulated:'false',success:0,storage_full:true})),true);
  assert.equal(isStorageFailure(JSON.stringify({...obj,summary:'A thermal warning was a false alarm. Storage is full.'})),true);
  assert.equal(isStorageFailure(JSON.stringify({...obj,summary:'False alarm about temperature. Storage is full.'})),true);
  assert.equal(isStorageFailure(JSON.stringify({...obj,summary:'Storage full alert was not a false alarm.'})),true);
  assert.equal(isStorageFailure(JSON.stringify({...obj,summary:'The power cut did not occur, but storage is full.'})),true);
  assert.equal(isStorageFailure(JSON.stringify({...obj,false_alarm:false,false_positive:'no'})),true);
  for(const delta of [{errno:'28x'},{event:'documentation'},{errno:[28]},{error_errno:5},{success:true},{status:'recovered'},
    {summary:'Storage full alert was a false alarm. Write succeeded.'},
    {summary:'Storage full alert was a false positive. Sufficient free space.'},
    {summary:'Storage full alert did not occur.'},{summary:"No space left on device didn't occur."},
    {summary:'False-positive storage full warning.'},{message:'False alarm.'},{status:'false_positive'},
    {summary:'Storage is full. It did not occur.'},{message:'It was a false alarm.'},
    {message:'Storage full warning did not occur.'},{false_alarm:true},{false_positive:'yes'},
    {summary:'Storage full: false'},{summary:'storage is full=0'},{summary:'no space left on device: no'},
    {status:'ok'},{state:'normal'},{message:'Storage is not full.'},{message:'No storage full warnings.'},
    {simulated:'true'},{resolved:'yes'},{dry_run:1},{storage_full:false},{disk_full:'off'},{success:'unknown'},
    {summary:'no storage full warnings'},{summary:'not a storage full issue'},{summary:'error 28'},
    {summary:'Previous storage full warning'},{summary:'not a no space left on device error'},
    {summary:'Previous error cleared. Storage full'}, {summary:'Storage full, recovered.'}]) {
    assert.equal(isStorageFailure(JSON.stringify({...obj,...delta})),false);
  }
  assert.equal(isStorageFailure(message.slice(0,-1)),false);
  assert.equal(isStorageFailure('example '+message),false);
});

test('requires distinct observations for the same identified sender',()=>{
  assert.equal(storageBursts([row(0),row(1000),row(30000)]),1);
  assert.equal(storageBursts([row(0),row(30000),row(30000)]),0);
  assert.equal(storageBursts([row(0),row(1000),row(29999)]),0);
  for(const change of [{host:'b'},{source_ip:'192.0.2.2'},{log_source_id:'two'}]) {
    assert.equal(storageBursts([row(0),row(1000),{...row(30000),...change}]),0);
  }
  assert.equal(storageBursts([0,1000,30000].map(n=>({...row(n),source_ip:null,host:'-'}))),0);
});

test('explanation uses one eligible window, honors ACK and excludes normal patterns without exporting content',async t=>{
  const pg=new PGlite();
  const db=knex({client:'pg',pool:{min:0,max:1}});
  db.client.acquireConnection=async()=>({
    query({text,values}:any,cb:any){
      pg.query(text,values).then((res:any)=>cb(null,{...res,command:text.trim().split(/\s/)[0].toUpperCase(),rowCount:res.affectedRows}),cb);
    }
  });
  db.client.releaseConnection=async()=>{};
  t.after(async()=>{await db.destroy();await pg.close()});
  await pg.exec(`
   CREATE TABLE windows(id text, system_id text, from_ts timestamptz, to_ts timestamptz);
   CREATE TABLE events(id serial, log_source_id text, host text, source_ip text, system_id text, timestamp timestamptz,
     scored_at timestamptz, acknowledged_at timestamptz, message text, program text);
   CREATE TABLE normal_behavior_templates(enabled bool,system_id text,pattern_regex text,program_pattern text,host_pattern text);
   INSERT INTO windows VALUES('w','one',to_timestamp(0),to_timestamp(60));
  `);
  await db('events').insert([0,1000,30000,60000].map(n=>({...row(n),system_id:'one',scored_at:new Date()})));
  const evidence=()=>storageExplanation(db,'one','w');
  assert.match(await evidence(),/errno 28/);
  assert.doesNotMatch(await evidence(),/192[.]0|OSError|test/);
  assert.equal(await storageExplanation(db,'other','w'),'');
  await db('events').where('id',1).update({acknowledged_at:new Date()});
  assert.equal(await evidence(),'');
  await db('events').update({acknowledged_at:null});
  await db('normal_behavior_templates').insert({enabled:true,pattern_regex:'OSError',host_pattern:'^test$'});
  assert.equal(await evidence(),'');
});
