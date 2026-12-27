import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { up } from '../../db/migrations/042_attention.js';
import { observe, reduceWindow, type Fact, type Policy } from './incidents.js';
import { loadFacts, collectAttention, topologyContext, sweepAttention } from './windows.js';
import { decideAlert } from '../alerting/evaluator.js';

const t0=Date.parse('2026-01-01T11:00:00Z');
const policy:Policy={rule_id:randomUUID(),mode:'transient',grace_seconds:120,repeat_count:3,repeat_seconds:600};
const id=randomUUID(), src=randomUUID();
const fact=(message:string, seconds:number,extra:Partial<Fact>={}):Fact=>({
  id:randomUUID(),system_id:id,log_source_id:src,host:'switch',program:'device',
  timestamp:new Date(t0+seconds*1000),message,score:0.4,axis:6,policy,...extra,
});
const down='Interface LAN-A is down', restored='Interface LAN-A is up';
test('short disruption crosses windows without mixing senders or tests with production',()=>{
  const a=fact(down,0);
  const items=reduceWindow([], [a,a], 'one',t0+15_000);
  assert.equal(items[0].count,1);
  assert.equal(items[0].level,'history');
  for (const patch of [{host:'other'},{log_source_id:'x'},{system_id:'x'},{service:'other'},{program:'other'},{source_ip:'192.0.2.12'}]) {
    assert.deepEqual(reduceWindow(items,[fact(restored,20,patch)],'two',t0+30_000),[]);
  }
  const [ret]=reduceWindow(items,[fact(restored,20,{policy:undefined})],'two',t0+30_000);
  assert.equal(ret.state,'resolved');assert.equal(ret.level,'history');assert.equal(ret.evidence.length,2);
});
test('absence is not recovery, no resets on repeated down, a later return can close the same incident',()=>{
  const [i]=reduceWindow([], [fact(down,0),fact(down,80)], 'one', t0+100_000);
  assert.equal(i.level,'history');
  const [late]=reduceWindow([i],[], 'two', t0+120_001);
  assert.equal(late.level,'review');assert.equal(late.state,'open');assert.match(late.detail,/No matching return/);
  assert.deepEqual(reduceWindow([late],[fact(restored,20)],'late',t0+121_000),[]);
  const [ret]=reduceWindow([late],[fact(restored,180)],'three',t0+185_000);
  assert.equal(ret.state,'resolved');assert.equal(ret.id,late.id);
});
test('threshold counts distinct instants per resource, important escalates an ACK, strong evidence survives expected',()=>{
  const repeated={...policy,mode:'repeat'} as const;
  const [i]=reduceWindow([], [1,1,2].map(n=>fact(down,n,{policy:repeated})),'a',t0+3000);
  assert.equal(i.level,'history');
  const [hit]=reduceWindow([i],[fact(down,4,{policy:repeated})],'b',t0+5000);
  assert.equal(hit.level,'review');
  hit.state='acknowledged';hit.acknowledged_at=new Date(t0+5500);
  const [stronger]=reduceWindow([hit],[fact(down,6,{policy:{...policy,mode:'important'}})],'c',t0+8000);
  assert.equal(stronger.state,'open');assert.equal(stronger.acknowledged_at,null);assert.equal(stronger.level,'action');
  const [quiet]=reduceWindow([],[fact(down,6,{policy:{...policy,mode:'expected'}})],'c',t0+8000);
  assert.equal(quiet.state,'resolved');assert.equal(quiet.level,'history');
  const capacity='{"resource":"orders","remaining_units":20,"consumption_per_second":2,"response_seconds":15}';
  const [risk]=reduceWindow([],[fact(capacity,6,{policy:{...policy,mode:'expected'}})],'c',t0+8000);
  assert.equal(risk.data.axis,3);assert.equal(risk.level,'action');assert.equal(risk.kind,'capacity_deadline');
  assert.equal(observe(fact('simulation '+capacity,6))?.kind,'check');
});
test('a coincident failure does not assign a parent in another system',()=>{
  const [parent]=reduceWindow([],[fact('{"resource":"jobs","available_replicas":0,"required_replicas":1,"total_replicas":3}',1)],'a',t0+3000);
  const [child]=reduceWindow([],[fact('Service gateway is unavailable',2,{system_id:randomUUID(),policy:undefined})],'b',t0+3000);
  assert.equal(parent.level,'action');
  assert.equal(child.parent_id,null);
});
test('second independent impact can reach a channel, respecting silences and thresholds',()=>{
  const row={trigger_config:{min_score:.8},filters:{},effective_value:.95,criterion_id:6,system_id:id,
    state:'firing',observed_at:new Date(t0),last_firing_at:new Date(t0-180_000),
    notify_only_on_state_change:true,throttle_interval_seconds:60,silenced:false,pending:false,send_recovery:false,
    rule_id:'r',channel_id:'c',window_end:new Date(t0).toISOString()} as const;
  assert.equal(decideAlert(row)?.enqueue,false);
  assert.equal(decideAlert({...row,distinctImpact:true})?.enqueue,true);
  for (const other of [{pending:true},{silenced:true},{effective_value:.7},{throttle_interval_seconds:600}])
    assert.equal(decideAlert({...row,distinctImpact:true,...other})?.enqueue,false);
});
test('real SQL masks preserve returns, idempotent incident writes and dependency declarations',async t=>{
  const pg=new PGlite(), db=getDb();
  db.client.pool.min=0;db.client.pool.max=1;
  db.client.acquireRawConnection=async()=>({query({text,values}:{text:string;values:unknown[]},cb:(error:unknown,result?:unknown)=>void){
    pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await closeDb();await pg.close()});
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text,name text);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid, from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY,system_id uuid,program_pattern text,
      host_pattern text,pattern_regex text,enabled boolean);
    CREATE TABLE events(id uuid PRIMARY KEY,system_id uuid,log_source_id uuid,host text,source_ip text,connector_id uuid,
      service text,template_id uuid,message text,program text,timestamp timestamptz,acknowledged_at timestamptz,scored_at timestamptz);
    CREATE TABLE event_scores(event_id text,criterion_id int,score_type text,score real,reason_codes jsonb,created_at timestamptz);
  `);
  await up(db);
  const parent=randomUUID();
  await db('monitored_systems').insert([{id,event_source:'postgresql',name:'customer'},{id:parent,event_source:'postgresql',name:'queue'}]);
  await db('system_dependencies').insert({system_id:id,depends_on:parent});
  const topology=await topologyContext(db,[id,parent]);
  assert.match(topology.get(id)!,/requires.*queue/);assert.match(topology.get(parent)!,/used_by.*customer/);
  await db('app_config').insert({key:'analysis_modules:'+parent,value:JSON.stringify({version:1,enabled:['job_delivery'],dismissed:[]})});
  const configured=await topologyContext(db,[id,parent]);
  assert.doesNotMatch(configured.get(id)!,/Assigned analysis/);
  assert.match(configured.get(parent)!,/same queue, job and target/);
  const w1=randomUUID(),w2=randomUUID(),a=fact(down,1),b=fact(restored,12);
  for (const v of [a,b]) {
    const {axis,score,policy:_,...event}=v;
    await db('events').insert({...event,scored_at:v.timestamp});
    await db('event_scores').insert({event_id:v.id,criterion_id:axis,score_type:'event',score});
  }
  const iso=(s:number)=>new Date(t0+s*1000).toISOString();
  const {axis:_axis,score:_score,policy:_policy,...finished}=fact('Finished export.service - Export.',-2,{program:'systemd'});
  await db('events').insert({...finished,scored_at:finished.timestamp});
  await db('event_scores').insert({event_id:finished.id,criterion_id:6,score_type:'event',score:0.1});
  assert.equal((await loadFacts(db,id,iso(-4),iso(0)))[0].id,finished.id);
  await db('events').where({id:finished.id}).update({acknowledged_at:iso(0)});
  assert.equal((await loadFacts(db,id,iso(-4),iso(0))).length,0);
  await db('windows').insert([{id:w1,system_id:id,from_ts:iso(0),to_ts:iso(10),trigger:'time'},
    {id:w2,system_id:id,from_ts:iso(10),to_ts:iso(20),trigger:'time'}]);
  await db('normal_behavior_templates').insert({id:policy.rule_id,system_id:id,enabled:true,pattern_regex:'^Interface LAN-A is down$'});
  assert.equal((await loadFacts(db,id,iso(0),iso(10))).length,0);
  await db('attention_policies').insert(policy);
  assert.equal((await loadFacts(db,id,iso(0),iso(10)))[0].policy?.mode,'transient');
  for (const w of [w1,w1,w2,w2]) await db.transaction(trx=>collectAttention(trx,w,id));
  const items=await db('attention_incidents');
  assert.equal(items.length,1);assert.equal(items[0].state,'resolved');
  assert.equal(items[0].count,1);assert.deepEqual(items[0].evidence,[a.id,b.id]);
  await db('events').where({id:a.id}).update({acknowledged_at:iso(20)});
  assert.equal((await loadFacts(db,id,iso(0),iso(10))).length,0);

  // Five low rows, nine eligible rows, and a competing independent score
  // below another axis must all be handled without truncating the decision.
  await db('attention_policies').where({rule_id:policy.rule_id}).update({mode:'expected'});
  for (const start of [30,60]) {
    const w=randomUUID();
    await db('windows').insert({id:w,system_id:id,from_ts:iso(start),to_ts:iso(start+20),trigger:'time'});
    for (let n=0;n<(start===30?14:15);n++) {
      const {axis,score,policy:_,...event}=fact(n===14?'Independent failure':down,start+n);
      await db('events').insert({...event,scored_at:event.timestamp});
      await db('event_scores').insert({event_id:event.id,criterion_id:6,score_type:'event',score:n===14?.88:n<5?.2:.86});
      if (n===14) await db('event_scores').insert({event_id:event.id,criterion_id:2,score_type:'event',score:.89});
    }
    const result=await db.transaction(trx=>collectAttention(trx,w,id));
    assert.equal(result.quiet.has(6),start===30);
    assert.equal(result.quiet.has(2),false);
    const stored=await db('attention_incidents').whereRaw("data->>'lastWindow'=? AND level='history'",[w]).first();
    assert.equal(stored.count,14);
    assert.equal(stored.evidence.length,8);
  }

  await db('attention_policies').where({rule_id:policy.rule_id}).update({mode:'transient'});
  const w=randomUUID(), {axis,score,policy:_,...event}=fact(down,90);
  await db('windows').insert({id:w,system_id:id,from_ts:iso(90),to_ts:iso(100),trigger:'time'});
  await db('events').insert({...event,scored_at:event.timestamp});
  await db('event_scores').insert({event_id:event.id,criterion_id:6,score_type:'event',score:.4});
  await db.transaction(trx=>collectAttention(trx,w,id));
  const last=()=>db('attention_incidents').whereRaw("data->>'lastWindow'=?",[w]).first();
  assert.equal((await last()).level,'history');
  const before=await last();
  await db('attention_incidents').where({id:before.id}).update({data:JSON.stringify({...before.data,due:1})});
  await sweepAttention(db);
  assert.equal((await last()).level,'review');
  assert.equal((await last()).state,'open');
  const updated=(await last()).updated_at;
  await sweepAttention(db);
  assert.deepEqual((await last()).updated_at,updated);
  const metricWindow=randomUUID();
  await db('windows').insert({id:metricWindow,system_id:id,from_ts:iso(300),to_ts:iso(360),trigger:'time'});
  for (const at of [120,180,240,300]) {
    const raw=JSON.stringify({resource:'queue',available_bytes:600-at,total_bytes:2000,response_seconds:300});
    const {axis,score,policy:_,...reading}=fact(raw,at,{policy:undefined});
    await db('events').insert({...reading,scored_at:reading.timestamp});
  }
  const deadline=await db.transaction(trx=>collectAttention(trx,metricWindow,id));
  assert.equal(deadline.openings.get(3)?.[0].resource,'bytes:queue');
  assert.equal(deadline.openings.get(3)?.[0].level,'action');
  assert.equal(deadline.openings.get(3)?.[0].evidence.length,1);
});

test('two layers of one disruption require both returns and retain all row IDs',()=>{
  const physical='%LINK-3-UPDOWN: Interface Gi1/0/2, changed state to ';
  const logical='%LINEPROTO-5-UPDOWN: Line protocol on Interface Gi1/0/2, changed state to ';
  const first=reduceWindow([],[fact(logical+'down',1),fact(physical+'down',2),fact(physical+'up',3)],'a',t0+4000);
  assert.equal(first.length,1);assert.equal(first[0].count,1);
  assert.equal(first[0].state,'open');
  const [ret]=reduceWindow(first,[fact(logical+'up',6)],'b',t0+8000);
  assert.equal(ret.evidence.length,4);assert.equal(ret.state,'resolved');
});
test('explicit measurements recover only their own service across windows',()=>{
  const report=(resource:string,n:number,s:number)=>fact(JSON.stringify({resource,available_replicas:n,
    required_replicas:2,total_replicas:3}),s);
  const first=reduceWindow([],[report('job',0,1),report('queue',1,1)],'a',t0+2000);
  assert.equal(first.length,2);
  const changes=reduceWindow(first,[report('job',2,5)],'b',t0+6000);
  assert.equal(changes.length,1);assert.equal(changes[0].resource,'job');
  assert.equal(changes[0].state,'resolved');assert.equal(first.find(i=>i.resource==='queue')?.state,'open');
});
test('related observations retain separate incident and evidence ownership even on a shared host',()=>{
  const send=(program:string,volume:string,ip='192.0.2.4')=>fact(JSON.stringify({
    success:false,error_code:'capacity',error_class:'QuotaError',volume,
  }),1,{source_ip:ip,program,policy:undefined,score:0.8,template_id:randomUUID()});
  const facts=[send('a','one'),send('b','one'),send('a','two'),send('b','two','192.0.2.7')];
  const items=reduceWindow([],facts,'a',t0+2000);
  assert.equal(items.length,4);assert.equal(items.filter(i=>i.parent_id).length,1);
  assert.equal(new Set(items.flatMap(i=>i.evidence)).size,4);
});
test('short interruptions keep their individual return and can create a separate cross-window review',()=>{
  const generation=(n:number)=>[fact(down,n),fact(restored,n+6)];
  const history=reduceWindow([], [...generation(1),...generation(30)], 'a', t0+50000);
  assert.equal(history.length,2);
  const third=reduceWindow(history,generation(70),'b',t0+80000);
  const issue=third.find(i=>i.kind==='instability')!;
  assert.equal(issue.level,'review');assert.equal(issue.evidence.length,3);
  assert.equal(third.find(i=>i.kind==='availability')?.state,'resolved');
  assert.equal(reduceWindow([issue],[],'c',t0+680000)[0].state,'resolved');
  assert.equal(reduceWindow(history,generation(700),'d',t0+710000).length,1);
  assert.equal(reduceWindow(history,[fact(down,70,{host:'other'})],'e',t0+80000).length,1);
});
test('simultaneous loss of distinct resources overrides the quiet period on a shared sender only',()=>{
  const outages=['a','b','c'].map((n,i)=>fact('Endpoint '+n+' is unavailable',i+1));
  const first=reduceWindow([],outages,'a',t0+15000);
  assert.equal(first.filter(i=>i.level==='review').length,3);
  assert.equal(first.filter(i=>i.parent_id).length,2);
  const [a,b,c]=outages;
  const isolated=reduceWindow([], [a,b,{...c,host:'separate'}], 'b', t0+15000);
  assert.equal(isolated.filter(i=>i.level==='history').length,3);
  const returned=reduceWindow([], [a,b,c,fact('Endpoint c is up',4)],'c',t0+15000);
  assert.equal(returned.filter(i=>i.level==='review').length,0);
});
test('loss of a current batch cannot be hidden by an expected queue event or mistaken for a total',()=>{
  const sample={event:'jobs_queue_full',summary:'Queue full. A batch was dropped.',dropped:9};
  const row=(overrides:Record<string,unknown>)=>fact(JSON.stringify({...sample,...overrides}),0,
    {host:'node-4',source_ip:'192.0.2.40',program:'worker',score:0.8,policy:{...policy,mode:'expected'}});
  const local=observe(row({}))!;
  assert.equal(local.impact,'data_loss');
  const [item]=reduceWindow([],[row({})],'latest',t0+1000);
  assert.equal(item.count,1);assert.equal(item.level,'action');
  for(const patch of [{dropped:0},{event:'metrics'},{simulated:true},{summary:'No batch was dropped.'},
    {summary:'Previously a batch was dropped.'},{summary:'Queue is full.'}]) {
    assert.equal(observe(row(patch))?.impact,undefined);
  }
});
test('a restart loop is one episode, the process start alone does not close it',()=>{
  const unit=(s:number,msg:string)=>fact(msg,s,{program:'systemd',score:.65,policy:undefined});
  const events=[unit(0,'worker.service: Main process exited, code=exited, status=1/FAILURE'),
    unit(1,"worker.service: Failed with result 'exit-code'."),unit(3,'Started worker.service - Job processor.'),
    unit(8,"worker.service: Failed with result 'exit-code'."),unit(12,'Started worker.service - Job processor.')];
  const a=reduceWindow([], events, 'a', t0+15000);
  assert.equal(a.length,1);assert.equal(a[0].state,'open');
  assert.equal(a[0].evidence.length,5);
  assert.deepEqual(reduceWindow(a,[],'b',t0+110000),[]);
  const [archived]=reduceWindow(a,[],'c',t0+133000);
  assert.equal(archived.state,'resolved');
  assert.match(archived.detail,/health unverified/);
});
test('explicit service identities tolerate variation in health text without conflating services',()=>{
  const row=(service:string,count:number)=>fact(JSON.stringify({event:'worker_health_transition',service,
    summary:'Daemon failure '+count}),count,{policy:undefined,source_ip:'192.0.2.76',score:.65,template_id:randomUUID()});
  const result=reduceWindow([], [row('billing',1),row('billing',2),row('mail',3)],'x',t0+8000);
  assert.equal(result.length,2);assert.equal(result[0].count,2);
  assert.equal(result[0].resource,'billing');assert.equal(result[1].parent_id,result[0].id);
});

test('report age changes are one condition per service, independent of an actual failure',()=>{
  const row=(summary:string,i:number)=>fact(JSON.stringify({event:'node_health_transition',service:'backup',summary}),i,
    {policy:undefined,source_ip:'192.0.2.76',score:.65,template_id:randomUUID()});
  const result=reduceWindow([], [row('Status report is stale (no update within 300 seconds). Age 502s',1),
    row('Status report is stale (no update within 300 seconds). Age 803s',2),row('Failed to start',3)],'x',t0+8000);
  assert.equal(result.length,2);
  assert.equal(result[0].title,'Health data stale');
  assert.equal(result[0].count,2);assert.equal(result[1].title,'Service health changed');
});

test('loss counters and template drift keep one episode per queue and sender',()=>{
  const sample=(queue:string,n:number,host='node')=>fact(JSON.stringify({
    event:queue+'_queue_full',dropped:n,summary:'A batch was dropped. Counter '+n,
  }),n,{policy:undefined,host,source_ip:'192.0.2.13',score:.8,template_id:randomUUID()});
  const records=reduceWindow([],[sample('a',42),sample('a',43),sample('b',44),sample('b',45,'other')],'a',t0+50000);
  assert.equal(records.length,3);
  assert.equal(records[0].count,2);
  assert.equal(records[0].evidence.length,2);
});

test('two subsequent oneshot completions archive a review but cannot announce recovery',()=>{
  const run=(n:number,msg:string,score=.1,extra:Partial<Fact>={})=>fact(msg,n,{program:'systemd',score,policy:undefined,...extra});
  const fail=(n:number,score=.65)=>run(n,"export.service: Failed with result 'exit-code'.",score);
  const done=(n:number,extra:Partial<Fact>={})=>run(n,'Finished export.service - Export.',.1,extra);
  const [item]=reduceWindow([],[fail(1),run(1,'Failed to start export.service - Export.',.7),
    run(1,'export.service: Main process exited, code=exited, status=1/FAILURE',.65),done(4)],'first',t0+5000);
  assert.equal(item.count,1);assert.equal(item.data.peak,.7);assert.equal(item.evidence.length,4);
  assert.equal(item.data.firstFinish,t0+4000);
  const others=[done(123),done(140,{host:'unrelated'}),done(160,{log_source_id:randomUUID()}),
    run(180,'Finished other.service - Export.'),done(181,{program:'other'}),
    done(195,{id:item.evidence.at(-1)}),run(200,'export.service: Deactivated successfully.')];
  assert.equal(observe(done(185,{policy}))?.kind,'check');
  assert.equal(observe(done(190,{score:.8}))?.kind,'check');
  assert.deepEqual(reduceWindow([item],others,'same',t0+220000),[]);
  assert.deepEqual(reduceWindow([item],[],'timer',t0+250000),[]);
  const [closed]=reduceWindow([structuredClone(item)],[done(124)],'later',t0+126000);
  assert.equal(closed.state,'resolved');assert.match(closed.detail,/Two later jobs/);
  assert.doesNotMatch(closed.data.ended!,/Matching return/);
  const [interrupted]=reduceWindow([item],[fail(30,.1),done(184)],'failure',t0+200000);
  assert.equal(interrupted.state,'open');assert.equal(interrupted.count,2);
  assert.equal(interrupted.data.firstFinish,t0+184000);
  assert.deepEqual(reduceWindow([],[fail(10,.1),done(12),done(142)],'quiet',t0+145000),[]);
  const [critical]=reduceWindow([],[fail(1,.9),done(2),done(125)],'critical',t0+180000);
  assert.equal(critical.state,'open');assert.equal(critical.level,'action');
});

test('show the reporting host without using text or a collector relay as the host',()=>{
  for(const host of ['node-7.local','edge01','unknown','localhost','-','token=private','', 'a\\nb']){
    const sample={...fact(down,0),host,source_ip:'192.0.2.1'};
    const rows=reduceWindow([], [sample], 'one', t0+15000);
    assert.equal(rows[0].data.observedHost, ['node-7.local','edge01'].includes(host)?host:undefined);
  }
});

test('forwarded manager failures retain literal instances and reject quoted payloads',()=>{
  const message=String.raw`backup@disk\x2d1.service: Failed with result 'timeout'.`;
  const event=(program:string,raw:string,host='node',source_ip?:string)=>observe(fact(raw,10,
    {program,host,source_ip,axis:6,score:.65,policy:undefined}));
  const raw='systemd[1]: '+message;
  assert.equal(event('-',raw)?.kind,'unit');
  assert.equal(event('systemd',raw)?.key,event('systemd',message)?.key);
  assert.equal(event('1','- - '+message,'systemd','192.0.2.1')?.kind,'unit');
  assert.notEqual(event('1','- - '+message,'systemd')?.kind,'unit');
  assert.notEqual(event('worker',raw)?.kind,'unit');
  assert.notEqual(event('systemd','reported '+raw)?.kind,'unit');
});
