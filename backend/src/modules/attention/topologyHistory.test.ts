import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {getDb,closeDb} from '../../db/index.js';
import {dependencyReview} from './dependencyReview.js';
import {checkTopologyHistory,historyKey,readHistory} from './topologyHistory.js';

const width=7_200_000,skew=300_000;
const now=new Date('2026-12-10T00:05:00Z');
const through=(+now-skew)/width;
const observed=(bins:string,n=through)=>{
  const last=bins.search(/[hst][^hst]*$/);
  return {through:n,bins,last:last<0?null:(n-bins.length+last)*width+1};
};

test('bounded UTC slots preserve gaps and distinguish covered checks from positive days',()=>{
  const view=readHistory(observed('t'.repeat(360)),now);
  assert.equal(view.days7,7);assert.equal(view.days30,30);
  assert.equal(view.checks7,84);assert.equal(view.observed7,84);
  assert.equal(view.checks30,360);assert.equal(view.observed30,360);
  assert.equal(view.basis,'trace');
  assert.equal(view.review,false);
  const later=readHistory(observed('t'.repeat(360)),new Date(+now+width));
  assert.equal(later.checks30,359);
  const partial=readHistory(observed('a-0-h-----s'),now);
  assert.equal(partial.checks7,4);
  assert.equal(partial.observed7,2);
  assert.equal(partial.days7,1);
  assert.equal(partial.basis,'target');
  const current=observed('h',through-1);
  assert.equal(readHistory(current,now).basis,'host');
  assert.equal(readHistory(current,now).last_seen,new Date(current.last!).toISOString());
  assert.equal(readHistory(observed('t',through-360),now).last_seen,null);
  const blank=readHistory(undefined,now);
  for(const malformed of [null,123,{},observed('h',through+1),observed('h'.repeat(361)),
    {through,bins:'t',last:1},{through,bins:'---',last:123},observed('h!')])
    assert.deepEqual(readHistory(malformed,now),blank);
});

test('review requires established history and a full trailing week of continuous activity on both sides',()=>{
  const positive='ht----------s';
  const full='0'.repeat(84);
  const prior=observed(positive+full);
  assert.equal(readHistory(prior,now).review,true);
  assert.equal(readHistory(prior,new Date(+now+width)).review,false);
  const gap=observed(positive+'-'+full);
  assert.equal(readHistory(gap,now).review,true);
  for(const bins of [full,'h'+full,'sth'+full,'sth'+'0'.repeat(94),positive+full.slice(1),
    positive+full.slice(1)+'a',positive+full.slice(1)+'-',positive+full+'h'])
    assert.equal(readHistory(observed(bins),now).review,false,bins);
});

test('independent saved-edge scans preserve settings and use one slot per interval across workers',async t=>{
  const pg=new PGlite(),db=getDb();
  // Interleave a committed operator edit after the evidence transaction
  // releases its snapshot and before the worker can publish the result.
  let reading=false,afterRead:(()=>Promise<void>)|undefined;
  db.client.pool.min=0;db.client.pool.max=1;
  db.client.acquireRawConnection=async()=>({query({text,values}:{text:string;values:unknown[]},cb:(e:unknown,v?:unknown)=>void){
    pg.query(text,values).then(async r=>{
      if(text.startsWith('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'))reading=true;
      if(reading&&text.startsWith('COMMIT')){
        reading=false;
        const edit=afterRead;
        afterRead=undefined;
        await edit?.();
      }
      return r;
    }).then(r=>cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await closeDb();await pg.close()});
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid primary key,event_source text default 'postgresql');
    CREATE TABLE system_dependencies(system_id uuid,depends_on uuid,primary key(system_id,depends_on));
    CREATE TABLE log_sources(id uuid primary key,system_id uuid,selector jsonb,updated_at timestamptz,created_at timestamptz default '2000-01-01');
    CREATE TABLE normal_behavior_templates(id uuid primary key,system_id uuid,enabled bool,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE events(id uuid primary key,system_id uuid,log_source_id uuid,host text,program text,source_ip text,
      service text,connector_id uuid,timestamp timestamptz,received_at timestamptz,scored_at timestamptz,
      acknowledged_at timestamptz,trace_id text,span_id text,message text);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,created_at timestamptz,reason_codes jsonb);
    CREATE TABLE app_config(key text primary key,value jsonb);
  `);
  const serverTime=+(await db.raw('SELECT now() stamp')).rows[0].stamp;
  const end=Math.floor((serverTime-skew)/width)*width;
  const ids=Array.from({length:6},()=>randomUUID()),sources=ids.map(()=>randomUUID());
  const [client,provider,silent,another,unsupported,unlinked]=ids;
  const graph=[provider,silent,another,unsupported].map(depends_on=>({system_id:client,depends_on}));
  const key=historyKey(client,provider);
  await db('monitored_systems').insert(ids.map(id=>({id,event_source:id===unsupported?'elasticsearch':'postgresql'})));
  await db('log_sources').insert(sources.map((id,i)=>({id,system_id:ids[i],selector:JSON.stringify({host:'^node-'+i+'$'})})));
  await db('system_dependencies').insert(graph);
  const endpoint='warehouse.svc.internal';
  const insert=async(n:number,minute:number,message:string,service:string|null=null)=>{
    const timestamp=new Date(end-width+minute*60_000);
    const id=randomUUID();
    await db('events').insert({id,system_id:ids[n],log_source_id:sources[n],program:'order-app',
      host:'node-'+n,source_ip:'192.0.2.'+(n+2),message,service,timestamp,received_at:timestamp,scored_at:timestamp});
    return id;
  };
  const calls=[];
  for(let i=0;i<8;i++){
    const minute=i*15;
    calls.push(await insert(0,minute+1,JSON.stringify({operation:'publish',target:endpoint,outcome:'success',request_id:randomUUID()})));
    await insert(1,minute,'provider private data',endpoint);
    await insert(3,minute,'another system');
    await insert(5,minute,'unlinked system');
  }
  const read=async(k=key)=> (await db('app_config').where({key:k}).first('value'))?.value;
  const old=observed('h',end/width-4);
  await db('app_config').insert({key,value:JSON.stringify(old)});
  const before=await read();
  const direct=await dependencyReview(db,client);
  assert.ok(!direct?.suggestions.some(s=>s.depends_on===provider));
  assert.deepEqual(await read(),before);
  const results=await Promise.all([checkTopologyHistory(db),checkTopologyHistory(db)]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(await checkTopologyHistory(db),false);
  const snapshot=await read();
  assert.equal(snapshot.bins,'h---s');
  assert.equal(snapshot.through,end/width);
  assert.equal(snapshot.last,end-width+106*60_000);
  assert.doesNotMatch(JSON.stringify(snapshot),/private|target|publish|warehouse|token|expires/);
  assert.equal((await read(historyKey(client,another))).bins,'0');
  assert.equal((await read(historyKey(client,silent))).bins,'-');
  assert.equal(await read(historyKey(client,unsupported)),undefined);
  assert.equal(await read(historyKey(client,unlinked)),undefined);
  assert.equal((await db('app_config')).length,3);
  assert.equal((await db('system_dependencies')).length,4);
  // Force an expired lease, then withhold one supporting operation.
  const lease={token:randomUUID(),expires:serverTime+60_000};
  await db('app_config').where({key}).update({value:JSON.stringify(lease)});
  assert.equal(await checkTopologyHistory(db),false);
  await db('app_config').where({key}).update({value:JSON.stringify({...lease,expires:1})});
  await db('events').where({id:calls[4]}).update({acknowledged_at:new Date()});
  assert.equal(await checkTopologyHistory(db),true);
  assert.equal((await read()).bins,'a');
  await db('app_config').where({key}).del();
  await db('events').where({id:calls[4]}).update({acknowledged_at:null,message:'{"target":"'+ 'x'.repeat(5000)+'"}'});
  assert.equal(await checkTopologyHistory(db),true);
  assert.equal((await read()).bins,'-');
  await db('app_config').where({key}).del();
  afterRead=async()=>{
    await pg.query('DELETE FROM system_dependencies WHERE system_id=$1 AND depends_on=$2',[client,provider]);
    await pg.query('DELETE FROM app_config WHERE key=$1',[key]);
    await pg.query('INSERT INTO system_dependencies(system_id,depends_on) VALUES ($1,$2)',[client,provider]);
  };
  assert.equal(await checkTopologyHistory(db),true);
  assert.equal(await read(),undefined);
  // A replacement lease must also survive the previous worker's publication.
  afterRead=async()=>{
    await pg.query('UPDATE app_config SET value=$1::jsonb WHERE key=$2',[JSON.stringify(lease),key]);
  };
  assert.equal(await checkTopologyHistory(db),true);
  assert.deepEqual(await read(),lease);
  await db('system_dependencies').del();
  await db('app_config').del();
  assert.equal(await checkTopologyHistory(db),false);
  assert.equal((await db('app_config')).length,0);
});
