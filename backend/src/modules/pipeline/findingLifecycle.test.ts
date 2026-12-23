import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { up, down } from '../../db/migrations/044_finding_observation.js';
import { ACTIVE_MS, ARCHIVE_MS, lifecycle, type Observation } from './findingLifecycle.js';
import { assess, confirmBundles, rejectSharedRepeats, reviewFindings, type Witness } from './findingReview.js';

const id=(n:number)=>'a0000000-0000-4000-8000-'+String(n).padStart(12,'0');
const now=Date.UTC(2026,9,11,13);
const iso=(n:number)=>new Date(n).toISOString();
const prior:Observation={version:1,observed_at:iso(now),window_end:iso(now),checked_at:iso(now),event_ids:[id(1)],basis:'original'};

test('silence only changes freshness, ACK independent and never proves a recovery',()=>{
  for (const status of ['open','acknowledged']) {
    const row={status,observation:prior};
    assert.equal(lifecycle(row,now+ACTIVE_MS).state,'active');
    assert.equal(lifecycle(row,now+ACTIVE_MS+1).state,'unconfirmed');
    assert.equal(lifecycle(row,now+ARCHIVE_MS).state,'archived');
    assert.equal(lifecycle({...row,observation:null},now).state,'unconfirmed');
    assert.equal(lifecycle(row,now-1).state,'unconfirmed');
    assert.equal(lifecycle({...row,observation:{...prior,event_ids:[]}},now).state,'unconfirmed');
  }
});

test('capacity eviction, stale AI prose, a single start or missing proof cannot establish recovery',()=>{
  const row={status:'resolved',resolved_at:iso(now),resolved_by_meta_id:id(1)};
  const check=(data:unknown)=>lifecycle({...row,resolution_evidence:JSON.stringify(data)},now).state;
  assert.equal(check({text:'Auto-closed: evicted due to open findings cap (max=5)',event_ids:[]}), 'archived');
  assert.equal(check({text:'systemd reported the same unit started.',event_ids:[id(1)]}),'unconfirmed');
  assert.equal(check({text:'The service recovered.',event_ids:[id(1)]}),'unconfirmed');
  const r={text:'systemd reported two completed runs of the same task.',event_ids:[id(1)]};
  assert.equal(check({...r,corroborating_event_ids:[id(1)]}),'unconfirmed');
  assert.equal(check({...r,corroborating_event_ids:[id(2)]}),'recovered');
  assert.equal(check({text:'Forwarding resumed.',verifier:'sender-operation-v1',event_ids:[id(2)]}),'recovered');
  assert.equal(check({text:'Forwarding resumed.',verifier:'sender-operation-v1',event_ids:[]}), 'unconfirmed');
});

test('reuse only a complete, unique event group on the original producer and resource',()=>{
  const base={id:id(1),owner:id(5),system_id:id(3),host:'vm',program:'worker',log_source_id:id(2),source_ip:'192.0.2.4',
    severity:'error',service:'payments',connector_id:null,at:iso(now-3600000),eligible:true};
  const one={...base,message:'2026-01-01 00:00:00 UTC [12] lost queue 42 for Alex'};
  const two={...base,id:id(2),message:'timeout queue 42'};
  const f={id:id(5),system_id:id(3),from_ts:iso(now-4000000),to_ts:iso(now-3500000),key_event_ids:[id(1),id(2)],
    text:'worker failure',criterion_slug:'operational_risk',trigger:'time',status:'open',meta_result_id:id(4),revision:'1',source:'postgresql',severity:'medium',observation:null};
  const recent={...one,id:id(6),at:iso(now),message:'2026-01-02 01:00:01 UTC [98] lost queue 42 for Alex'};
  const companion={...two,at:iso(now-3000),id:id(7)};
  const check=(pool:Witness[],duplicate=false)=>{
    const rows=[one,two];
    const b={f,o:assess(f,rows,now).o,rows};
    confirmBundles(duplicate?[b,{...b,f:{...f,id:id(8)}}]:[b],pool,now);
    return lifecycle({...f,observation:b.o},now).state;
  };
  assert.equal(check([recent,companion]),'active');
  assert.equal(check([recent,companion],true),'unconfirmed');
  assert.equal(check([recent]),'unconfirmed');
  for (const changed of [{program:'other'},{host:'vm2'},{service:'test'},{source_ip:'192.0.2.2'},{log_source_id:id(4)},
      {at:iso(now+1)},{at:iso(now-600000)},{eligible:false},{message:recent.message.replace('42','43')},
      {message:recent.message.replace('Alex','Sam')},{message:'queue recovered'}]) {
    assert.equal(check([{...recent,...changed},companion]),'unconfirmed',JSON.stringify(changed));
  }
  assert.equal(assess(f,[one],now).o.basis,'missing');
  assert.equal(assess(f,[one,{...two,eligible:false}],now).o.basis,'excluded');
});

test('PostgreSQL history review changes only evidence, rejects another window and rechecks ACK',async t=>{
  const pg=new PGlite();
  const db=getDb();
  t.after(async()=>{await closeDb();await pg.close();});
  db.client.acquireConnection=async()=>({
    query({text,values}:any,cb:any){pg.query(text,values).then((r:any)=>cb(null,{...r,
      command:/^\s*WITH\b/i.test(text)&&r.fields?.length?'SELECT':text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);}
  });
  db.client.releaseConnection=async()=>{};
  await pg.exec(`CREATE TABLE monitored_systems(id uuid,event_source text);
    CREATE TABLE findings(id uuid,system_id uuid,status text,severity text,key_event_ids jsonb,meta_result_id uuid,fingerprint text,text text,criterion_slug text);
    CREATE TABLE meta_results(id uuid,window_id uuid);
    CREATE TABLE windows(id uuid,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz);
    CREATE TABLE events(id uuid,system_id uuid,timestamp timestamptz,message text,severity text,scored_at timestamptz,
      acknowledged_at timestamptz,program text,host text,service text,connector_id uuid,log_source_id uuid,source_ip text,facility text);`);
  await db.transaction(up);
  const n=Date.now();
  await db('monitored_systems').insert({id:id(1),event_source:'postgresql'});
  await db('windows').insert({id:id(2),system_id:id(1),from_ts:iso(n-10*86400000),to_ts:iso(n-9*86400000)});
  await db('meta_results').insert({id:id(3),window_id:id(2)});
  const f={id:id(4),system_id:id(1),meta_result_id:id(3),key_event_ids:JSON.stringify([id(6)]),status:'open',severity:'high'};
  await db('findings').insert([f,{...f,id:id(5),key_event_ids:null,status:'acknowledged'},{...f,id:id(9),status:'resolved'}]);
  const e={id:id(6),system_id:id(1),timestamp:iso(n-10*86400000+60000),message:'port 5 failed',severity:'error',
    source_ip:'192.0.2.1',log_source_id:id(8),host:'a',program:'switch',scored_at:iso(n)};
  await db('events').insert([e,{...e,id:id(7),timestamp:iso(n-5000)},{...e,id:id(10),host:'b',timestamp:iso(n-3000)}]);
  const r=await reviewFindings(db,{apply:false,full:true});
  assert.equal(r?.total,2);
  assert.equal(r?.states.active,1);
  assert.equal(r?.states.archived,1);
  assert.equal((await db('findings').whereNotNull('observation')).length,0);
  const commit=await reviewFindings(db,{apply:true,full:true});
  assert.deepEqual(commit?.states,r?.states);
  const check=()=>db('findings').where({id:id(4)}).first();
  assert.deepEqual((await check()).observation.event_ids,[id(7)]);
  assert.equal((await reviewFindings(db,{apply:true}))?.changes,0);
  await db('events').where({id:id(7)}).update({acknowledged_at:iso(n)});
  assert.equal((await reviewFindings(db,{apply:true}))?.states.archived,2);
  assert.equal((await check()).status,'open');
  assert.equal((await db('findings').where({id:id(9)}).first()).observation,null);
  await pg.exec('ALTER TABLE findings ADD COLUMN resolved_by_meta_id uuid, ADD COLUMN resolved_at timestamptz, ADD COLUMN resolution_evidence text;');
  const unit='export@night.service';
  const opening=iso(n-10*86400000+60000);
  const lines=['Failed to start '+unit+' - Night export.',unit+": Failed with result 'exit-code'.",
    unit+': Main process exited, code=exited, status=1/FAILURE'];
  await db('windows').update({trigger:'time'});
  await db('events').insert(lines.map((message,i)=>({...e,id:id(20+i),program:'systemd',message,timestamp:opening})));
  await db('findings').insert({...f,id:id(30),criterion_slug:'operational_risk',severity:'medium',
    text:'Recurring: export@night.service failed to start.',key_event_ids:JSON.stringify([id(20),id(21),id(22)])});
  await db('windows').insert({id:id(31),system_id:id(1),trigger:'time',from_ts:iso(n-300000),to_ts:iso(n-100000)});
  await db('meta_results').insert({id:id(32),window_id:id(31)});
  for (let i=0;i<2;i++) {
    const done=n-260000+i*60000;
    await db('events').insert(['Starting '+unit+' - Night export...',unit+': Deactivated successfully.',
      'Finished '+unit+' - Night export.'].map((message,j)=>({...e,id:id(40+i*3+j),program:'systemd',
        severity:'info',message,timestamp:iso(done-(j?0:1500))})));
    const snapshot=await reviewFindings(db,{apply:false,full:true});
    assert.equal(snapshot?.confirmed,i);
  }
  await db('events').insert({...e,id:id(60),program:'systemd',message:lines[0],timestamp:iso(n-3000)});
  assert.equal((await reviewFindings(db,{apply:false,full:true}))?.confirmed,0);
  await db('events').where({id:id(60)}).delete();
  assert.equal((await reviewFindings(db,{apply:true,full:true}))?.confirmed,1);
  const closed=await db('findings').where({id:id(30)}).first();
  assert.equal(lifecycle(closed).state,'recovered');
  assert.equal(closed.resolved_by_meta_id,id(32));
  assert.deepEqual(lifecycle(closed).event_ids,[id(42),id(45)]);
  await db.transaction(down);
});

test('a repeat cannot refresh a second old claim using only a subset of newer evidence',()=>{
  const row=(days:number,refs:number[],axis='performance')=>({
    f:{system_id:id(1),status:'open',criterion_slug:axis,to_ts:iso(now-days*86400000)},
    o:{...prior,basis:'repeat' as const,window_end:iso(now-days*86400000),event_ids:refs.map(id)},
  });
  const old=row(29,[1,2]),latest=row(1,[1,2,3,4]),other=row(10,[1,2],'security'),partial=row(8,[1,5]);
  rejectSharedRepeats([partial,old,other,latest],now);
  assert.equal(old.o.basis,'shared');
  assert.equal(lifecycle({...old.f,observation:old.o},now).state,'unconfirmed');
  for (const r of [latest,other,partial]) assert.equal(lifecycle({...r.f,observation:r.o},now).state,'active');
});

test('retained cadence is checked again after ACK, expiry and new evidence',async t=>{
  const pg=new PGlite();
  const db=getDb();
  t.after(async()=>{await closeDb();await pg.close();});
  db.client.acquireConnection=async()=>({
    query({text,values}:any,cb:any){pg.query(text,values).then((r:any)=>cb(null,{...r,
      command:/^\s*WITH\b/i.test(text)&&r.fields?.length?'SELECT':text.trim().split(/\s/)[0].toUpperCase(),rowCount:r.affectedRows}),cb);}
  });
  db.client.releaseConnection=async()=>{};
  await pg.exec(`CREATE TABLE monitored_systems(id uuid,event_source text);
    CREATE TABLE findings(id uuid,system_id uuid,status text,severity text,key_event_ids jsonb,meta_result_id uuid,fingerprint text,text text,criterion_slug text);
    CREATE TABLE meta_results(id uuid,window_id uuid);
    CREATE TABLE windows(id uuid,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz);
    CREATE TABLE events(id uuid,system_id uuid,timestamp timestamptz,message text,severity text,scored_at timestamptz,
      acknowledged_at timestamptz,program text,host text,service text,connector_id uuid,log_source_id uuid,source_ip text,facility text);`);
  await db.transaction(up);
  const n=Date.now(),last=n-45*60_000;
  const row=(j:number,number=0)=>({id:id(100+number+j),system_id:id(1),timestamp:iso(last-j*3600_000),
    message:iso(last-j*3600_000)+' ['+(11+j)+'] '+(number===0?'queue 2 failed':'queue 3 failed'),
    severity:'error',source_ip:'192.0.2.1',log_source_id:id(8),host:'worker',program:'service',scored_at:iso(n)});
  await db('monitored_systems').insert({id:id(1),event_source:'postgresql'});
  await db('windows').insert({id:id(2),system_id:id(1),from_ts:iso(last-60_000),to_ts:iso(last+60_000)});
  await db('meta_results').insert({id:id(3),window_id:id(2)});
  const f={id:id(4),system_id:id(1),meta_result_id:id(3),key_event_ids:JSON.stringify([id(100)]),status:'open',severity:'medium'};
  await db('findings').insert(f);
  const series=Array.from({length:7},(_,i)=>row(i));
  await db('events').insert([...series,{...row(7),host:'other'},row(7,20),
    {...row(8),scored_at:null},{...row(9),acknowledged_at:iso(n)}, {...row(10),timestamp:iso(n+100000)}]);
  const get=()=>db('findings').where({id:id(4)}).first();
  const check=await reviewFindings(db,{apply:false,full:true,compare:true});
  assert.equal(check?.comparison?.[0].fixed,'unconfirmed');
  assert.equal(check?.comparison?.[0].state,'active');
  assert.equal((await get()).observation,null);
  const applied=await reviewFindings(db,{apply:true,full:true});
  assert.equal(applied?.training.eligible,1);
  assert.equal((await get()).observation.cadence.observations,7);
  assert.equal((await reviewFindings(db,{apply:true}))?.changes,0);
  assert.equal(lifecycle(await get()).freshness_ms,90*60_000);
  await db('events').where({id:id(105)}).update({acknowledged_at:iso(n)});
  assert.equal((await reviewFindings(db,{apply:true}))?.states.unconfirmed,1);
  assert.equal((await get()).observation.cadence,undefined);
  await db('events').where({id:id(105)}).update({acknowledged_at:null});
  await reviewFindings(db,{apply:true,refresh:true});
  assert.equal(lifecycle(await get()).state,'active');
  await db('events').insert({...row(12),timestamp:iso(n-2*60_000)});
  await reviewFindings(db,{apply:true});
  assert.equal(lifecycle(await get()).freshness_ms,30*60_000);
  assert.equal((await get()).observation.basis,'repeat');
  await db('events').where({id:id(100)}).update({scored_at:null});
  await reviewFindings(db,{apply:true});
  assert.equal(lifecycle(await get()).state,'unconfirmed');
  assert.equal((await get()).observation.samples,undefined);
  assert.equal((await get()).status,'open');
  // Both symptoms are needed to time the combined report.
  await db('events').where({id:id(100)}).update({scored_at:iso(n)});
  await db('events').where({id:id(112)}).update({acknowledged_at:iso(n)});
  await db('events').insert(Array.from({length:7},(_,i)=>row(i,50)));
  await db('findings').where({id:id(4)}).update({key_event_ids:JSON.stringify([id(100),id(150)])});
  assert.equal((await reviewFindings(db,{apply:true,refresh:true}))?.states.active,1);
  assert.equal(lifecycle(await get()).cadence?.observations,7);
  await db('events').where({id:id(154)}).update({acknowledged_at:iso(n)});
  assert.equal((await reviewFindings(db,{apply:true}))?.states.unconfirmed,1);
  assert.equal((await get()).observation.cadence,undefined);
});
test('an hour-old shared repeat does not get a second life from a longer schedule',()=>{
  const row=(days:number,refs:number[])=>({
    f:{system_id:id(1),status:'open',criterion_slug:'performance',to_ts:iso(now-days*86400000)},
    o:{...prior,basis:'repeat' as const,observed_at:iso(now-3600000),event_ids:refs.map(id)},
  });
  const old=row(3,[1]),next=row(1,[1,2]);
  rejectSharedRepeats([old,next],now);
  assert.equal(old.o.basis,'shared');
  assert.equal(next.o.basis,'repeat');
});
