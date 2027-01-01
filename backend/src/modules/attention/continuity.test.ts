import {scoredWindow} from '../pipeline/systemScore.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {closeDb,getDb} from '../../db/index.js';
import {correlate,point,track,settle,type Wire,type Point} from './continuity.js';
import {applyBatch,emptyState,connectivityProof} from './continuityStore.js';
import {canPage,impactDeliveryId,impactNotice} from '../alerting/telegramEvidence.js';
import {observedOutcome} from '../pipeline/outcomePolicy.js';
import {loadImpacts} from './serviceImpact.js';

const time=Date.now()-110000;
const sys=[randomUUID(),randomUUID(),randomUUID()];
const sources=sys.map(()=>randomUUID());
function wire(t:number,system:number,message:string):Wire{
  return {id:randomUUID(),system_id:sys[system],log_source_id:sources[system],source_ip:'192.0.2.'+(system+1),
    host:'host'+system,program:system===1?'client':'kernel',message,timestamp:new Date(time+t),received_at:new Date(time+t+1000)};
}
const link=(n:number,up=false,t=0,s=0)=>wire(t,s,'team7: (slave lan'+n+'): link status definitely '+(up?'up, 1000 Mbps full duplex':'down, disabling slave'));
const fail=(t:number)=>wire(t,1,'DNS lookup timed out');
const downs=[1,2,3,4].map(i=>link(i));
const witnesses=[fail(4000),fail(6500),fail(11000)];
const all=downs.concat(witnesses);
const points=(v:Wire[])=>v.map(point).filter((p):p is Point=>!!p);
test('independent evidence, not mirrors, counterexamples or message volume',()=>{
  assert.equal(correlate(points(all)).length,1);
  assert.equal(correlate(points([...downs,...Array(206).fill(fail(3000))])).length,0);
  assert.equal(correlate(points([downs[0],downs[0],downs[0],...witnesses])).length,0);
  assert.equal(correlate(points([...all,link(1,true,5000)])).length,0);
  assert.equal(correlate(points([...all,...[5,6,7].map(i=>link(i,false,0,2))])).length,0);
  for(const override of [{source_ip:downs[0].source_ip},{host:downs[0].host},{system_id:sys[0]},
    {restricted:true},{received_at:new Date(time+120000)},{message:'Example: DNS lookup timed out'}])
    assert.equal(correlate(points([...downs,...witnesses.map(r=>({...r,...override}))])).length,0);
  const json=[1,2,3].map(n=>wire(0,0,JSON.stringify({event:'link_state',group:'core',interface:'p'+n,state:'down'})));
  assert.equal(correlate(points(json.concat(witnesses))).length,1);
  assert.equal(observedOutcome(downs[0].message,'kernel')?.operational_risk,.4);
  assert.equal(observedOutcome(downs[0].message,'demo'),undefined);
  assert.equal(observedOutcome(link(1,true).message,'kernel'),undefined);
});
test('syslog order, late fills, restart, duplicates and rollover',()=>{
  const seq=(n:number,t:number)=>point({...wire(t,0,'text'),raw:JSON.stringify({syslog_identity:{seq:n}})})!;
  let c=track(undefined,seq(10,0));
  for(const n of [11,14,14])c=track(c,seq(n,1000));
  assert.equal(settle(c,time+46999).length,0);
  c=track(c,seq(12,500));
  assert.equal(settle(c,time+47000)[0].remaining,1);
  assert.equal(settle(c,time+49000).length,0);
  c=track(c,seq(13,501));
  assert.equal(settle(c,time+50000)[0].filled,true);
  c=track(c,{...seq(21,60000),boot:true});
  for(const n of [22,24,23,0,1,2])c=track(c,seq(n,61000));
  assert.equal(settle(c,time+150000).length,0);
  assert.equal(c.last.seq,2);
  for(const n of [3,4,2,3,5])c=track(c,seq(n,62000));
  assert.equal(settle(c,time+180000).length,0);
  for(const n of [4294967294,4294967295,1,2])c=track(c,seq(n,200000));
  assert.equal(settle(c,time+300000).length,0);
});
test('one persisted episode, masks and ACK block paging, explicit returns only request verification',async t=>{
  const pg=new PGlite(),db=getDb();
  db.client.pool.min=0;db.client.pool.max=1;
  db.client.acquireRawConnection=async()=>({
    query({text,values}:{text:string;values:unknown[]},cb:(e:unknown,r?:unknown)=>void){
      pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
    },
  });
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await closeDb();await pg.close();});
  await pg.exec(`CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,event_source text default 'postgresql');
    CREATE TABLE events(id uuid PRIMARY KEY,system_id uuid,log_source_id uuid,source_ip text,host text,program text,
    message text,raw jsonb,timestamp timestamptz,received_at timestamptz,scored_at timestamptz default now(),acknowledged_at timestamptz,
    template_id uuid,service text,connector_id uuid);
    CREATE TABLE windows(id uuid,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE event_scores(event_id text,score_type text,criterion_id int,score real,created_at timestamptz,reason_codes jsonb);
    CREATE TABLE normal_behavior_templates(system_id uuid,enabled boolean,attention_mode text,pattern_regex text,program_pattern text,host_pattern text);
    CREATE TABLE attention_incidents(id uuid default gen_random_uuid(),system_id uuid,incident_key text,kind text,level text,
      first_seen timestamptz,last_seen timestamptz,resource text,detail text,title text,count int,evidence jsonb,data jsonb,
      state text default 'open',resolved_at timestamptz);`);
  await db('monitored_systems').insert(sys.map((id,n)=>({id,name:'system'+n})));
  // A restart between commit and the asynchronous cursor update must
  // not produce a delivery gap. The same number on a different stream
  // must not repair a genuine gap.
  const seq=(n:number,t:number,system=2)=>({...wire(t,system,'ok'),raw:{syslog_identity:{seq:n}}});
  const feed=[seq(40,0),seq(41,1000),seq(43,3000),seq(45,5000)];
  await db('events').insert([...feed,seq(42,2000),seq(44,4000,1)]);
  const audited=emptyState();
  await applyBatch(db,audited,points(feed),time+7000);
  await applyBatch(db,audited,[],time+52000);
  const gaps=await db('attention_incidents').where({kind:'sequence_gap'});
  assert.equal(gaps.length,1);
  assert.match(gaps[0].detail,/44–44/);
  await applyBatch(db,audited,points([seq(44,4000)]),time+55000);
  assert.equal((await db('attention_incidents').where({kind:'sequence_gap'}).first()).state,'resolved');
  const wid=randomUUID(),end=new Date(time+100000);
  await db('windows').insert({id:wid,system_id:sys[0],trigger:'time',from_ts:new Date(time-100000),to_ts:end});
  await db('events').insert(all);
  const state=emptyState();
  for(const batch of [downs,witnesses,[fail(20000)]]){
    await applyBatch(db,state,points(batch),time+30000);
  }
  const active=()=>db('attention_incidents').where({kind:'connectivity'});
  assert.equal((await active()).length,1);
  const proof=await connectivityProof(db,wid);
  assert.ok(proof);
  assert.ok(canPage(proof,.85,end,new Date()));
  assert.ok(!canPage(proof,.85,end,new Date(+end+300001)));
  assert.equal((await loadImpacts(db,[wid])).get(wid)?.fingerprint,proof.fingerprint);
  const key={rule_id:randomUUID(),channel_id:randomUUID(),criterion_id:6,system_id:sys[0]};
  const note={...key,id:impactDeliveryId(key,wid,proof.fingerprint),window_id:wid,window_end:end,checked_score:.85,impact:proof};
  assert.match((await impactNotice(db,note))!.impact,/second system/);
  await db('normal_behavior_templates').insert({enabled:true,system_id:sys[1],pattern_regex:'DNS'});
  assert.equal(await impactNotice(db,note),undefined);
  await db('normal_behavior_templates').delete();
  await db('events').where({id:witnesses[0].id}).update({acknowledged_at:new Date()});
  assert.equal(await impactNotice(db,note),undefined);
  await db('events').where({id:witnesses[0].id}).update({acknowledged_at:null});
  await applyBatch(db,state,[],time+80000);
  assert.equal((await active().first()).level,'action');
  const ups=[1,2,3,4].map(i=>link(i,true,97000+i));
  await db('events').insert(ups);
  await applyBatch(db,state,points(ups.slice(0,3)),time+100000);
  assert.equal((await active().first()).level,'action');
  await applyBatch(db,state,points(ups.slice(3)),time+100200);
  const row=await active().first();
  assert.equal(row.level,'review');assert.equal(row.state,'open');
  assert.match(row.detail,/unconfirmed/);
  assert.equal(await impactNotice(db,note),undefined);
  await active().update({state:'resolved'});
  await applyBatch(db,emptyState(),points(all),time+28000);
  assert.equal((await active()).length,1);

  // A separate installation and an independent cause in the same window.
  const issue=(seconds:number,attempt:number,reason='write_no_space')=>({
    ...wire(seconds*1000,2,JSON.stringify({event:'capability_failure',resource:'archive',
      reason,attempt:String(attempt)})),program:'sender',service:'indexer',
  });
  const w2=randomUUID();
  await db('windows').insert({id:w2,system_id:sys[2],trigger:'time',from_ts:new Date(time+8000),to_ts:end});
  const burst=[issue(0,1),issue(3,2),issue(10,3)];
  const network=[issue(12,4,'upstream_unreachable'),issue(15,5,'upstream_unreachable'),issue(19,6,'upstream_unreachable')];
  await db('events').insert([...burst,...network]);
  const pstate=emptyState();
  const cards=()=>db('attention_incidents').where({kind:'pressure'});
  await applyBatch(db,pstate,points(burst.slice(0,2)),time+5000);
  assert.equal((await cards()).length,0);
  await db('normal_behavior_templates').insert({enabled:true,system_id:sys[2],pattern_regex:'write_no_space'});
  await applyBatch(db,pstate,points(burst.slice(2)),time+14000);
  assert.equal((await cards()).length,0);
  await db('normal_behavior_templates').delete();
  await applyBatch(db,pstate,points([...network,...burst]),time+21000);
  assert.equal((await cards()).length,2);
  assert.equal((await cards().where({level:'review'}).first()).data.condition,'upstream');
  const pressure=(await loadImpacts(db,[w2])).get(w2)!;
  const policy={mode:'guarded' as const,wMeta:.7,impactColumn:true,criterion:'operational_risk' as const,impact:pressure};
  assert.equal(scoredWindow(0,.45,policy).effective_value,.85);
  assert.ok(scoredWindow(0,.45,{...policy,mode:'blend'}).effective_value<.35);
  assert.equal(pressure.kind,'pressure');
  assert.equal(pressure.condition,'storage');
  assert.equal(pressure.span_seconds,10);
  const recipient={...key,system_id:sys[2]};
  const msg={...recipient,id:impactDeliveryId(recipient,w2,pressure.fingerprint),window_id:w2,window_end:end,checked_score:.85,impact:pressure};
  assert.match((await impactNotice(db,msg))!.impact,/writes failed/);
  const target=()=>db('events').where({id:burst[1].id});
  await target().update({scored_at:null});
  assert.equal(await impactNotice(db,msg),undefined);
  await target().update({scored_at:new Date(),service:'other'});
  assert.equal(await impactNotice(db,msg),undefined);
  await target().update({service:'indexer',acknowledged_at:new Date()});
  assert.equal(await impactNotice(db,msg),undefined);
  await target().update({acknowledged_at:null});
  const action=await cards().where({level:'action'}).first();
  await cards().where({id:action.id}).update({state:'acknowledged'});
  assert.equal(await impactNotice(db,msg),undefined);
  const follow=[issue(25,7),issue(30,8),issue(41,9)];
  await db('events').insert(follow);
  await applyBatch(db,pstate,points(follow),time+42000);
  await applyBatch(db,pstate,points(follow),time+45000);
  const after=await cards().where({id:action.id}).first();
  assert.equal(after.count,6);
  assert.equal(after.state,'acknowledged');
  await cards().where({id:action.id}).update({state:'resolved',resolved_at:new Date(time+47000)});
  await applyBatch(db,emptyState(),points(follow),time+49000);
  assert.equal((await cards()).length,2);
  await applyBatch(db,pstate,[],time+200000);
  assert.equal((await cards().where({level:'review'}).first()).state,'open');
});
