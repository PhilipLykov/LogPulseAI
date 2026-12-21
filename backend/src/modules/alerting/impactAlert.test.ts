import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { PGlite } from '@electric-sql/pglite';
import { up as scores } from '../../db/migrations/003_phase3_effective_scores.js';
import { up as alerts } from '../../db/migrations/004_phase5_alerting.js';
import { up as deliveries } from '../../db/migrations/035_alert_state.js';
import { up as incidents } from '../../db/migrations/042_attention.js';
import { evaluateAlerts, drainAlertOutbox } from './evaluator.js';
import { appliedImpact,loadImpacts } from '../attention/serviceImpact.js';
import { up as serviceImpact } from '../../db/migrations/043_service_impact.js';

test('aggregate impact delivery and retry verification across Telegram and webhook',async t=>{
  const pg=new PGlite();
  const db=knex({ client:'pg',connection:{},pool:{min:0,max:1}});
  db.client.acquireRawConnection=async()=>({query({text,values}:{text:string;values:unknown[]},cb:(error:unknown,result?:unknown)=>void){
    pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await db.destroy();await pg.close()});
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('pipeline_config','{"effective_score_mode":"guarded"}');
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,event_source text,name text);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text);
    CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY,system_id uuid,program_pattern text,
      host_pattern text,pattern_regex text,enabled boolean);
    CREATE TABLE events(id uuid PRIMARY KEY,system_id uuid,log_source_id uuid,host text,source_ip text,connector_id uuid,
      service text,template_id uuid,message text,program text,timestamp timestamptz,received_at timestamptz,
      acknowledged_at timestamptz,scored_at timestamptz);
    CREATE TABLE event_scores(event_id text,criterion_id int,score_type text,score real,reason_codes jsonb,created_at timestamptz);
    CREATE TABLE criteria(id integer PRIMARY KEY);
    INSERT INTO criteria VALUES(1),(2),(3),(4),(5),(6);
  `);
  for(const migration of [scores,alerts,deliveries,incidents,serviceImpact]) await db.transaction(migration);
  const api='https://api.telegram.org/bot1:mock/sendMessage';
  const hook='https://example.invalid/aggregate';
  const seen:string[]=[];
  t.mock.method(console,'error',()=>{});
  t.mock.method(console,'warn',()=>{});
  let fail=false;
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.ok(url===api||url===hook);
    if(fail) return Response.json({ok:false},{status:503});
    const payload=JSON.parse(String(init.body));
    seen.push(url===api?payload.text:payload.body);
    return Response.json({ok:true,result:{message_id:seen.length}});
  });
  const streams=[randomUUID(),randomUUID()];
  for(const [i,channel_id] of streams.entries()) {
    await db('notification_channels').insert({id:channel_id,name:'Mock '+i,type:i?'webhook':'telegram',
      config:i?{url:hook}:{chat_id:'1',token_ref:'1:mock'}});
    await db('notification_rules').insert({id:randomUUID(),channel_id,trigger_type:'threshold',
      trigger_config:{min_score:.75},notify_only_on_state_change:false,send_recovery:true,throttle_interval_seconds:0});
  }
  const system=async()=>{
    const id=randomUUID();
    await db('monitored_systems').insert({id,event_source:'postgresql',name:'Mixed'});
    seen.length=0;
    return id;
  };
  const epoch=Date.now();
  const at=(offset:number)=>new Date(epoch+offset*1000);
  async function window(system_id:string,end:number,mode:'strong'|'unknown'|'plain'='strong',base=.43) {
    const id=randomUUID(),log_source_id=randomUUID();
    await db('windows').insert({id,system_id,from_ts:at(end-200),to_ts:at(end),trigger:'time'});
    const ids:string[]=[];
    if(mode!=='plain'){
      const rows=Array.from({length:mode==='strong'?12:10},(_,i)=>{
        const ix=i<10?i:0;
        const when=at(end-190+ix*20);
        const eid=randomUUID();
        ids.push(eid);
        return {id:eid,system_id,log_source_id,host:'agent',program:'sync',timestamp:when,received_at:when,scored_at:when,
          message:JSON.stringify({operation:'publish',item_id:'private-'+i,request_id:'req-'+i,outcome:i<10?'failed':'success'})};
      });
      await db('events').insert([...rows,{...rows[0],id:randomUUID(),host:'unrelated',program:'storage',message:'Write failed'}]);
      await db('event_scores').insert(ids.map((event_id,i)=>({event_id,criterion_id:6,score_type:'event',score:i>=10?0:.45})));
    }
    const impact=appliedImpact(base,(await loadImpacts(db,[id])).get(id));
    if(mode==='strong'&&base<.8) assert.equal(impact?.floor,.8);
    if(mode==='unknown') assert.equal(impact?.floor,.75);
    await db('effective_scores').insert({window_id:id,system_id,criterion_id:6,impact,
      effective_value:impact?.floor??base,meta_score:base,max_event_score:Math.max(base,.45)});
    return {id,ids};
  }

  await t.test('unknown denominator, stale windows and malformed proofs cannot page even at a matching threshold',async()=>{
    const owner=await system();
    const old=await window(owner,-510);
    assert.equal(await evaluateAlerts(db,old.id),0);
    const errorLog=await window(owner,-300,'unknown');
    assert.equal(await evaluateAlerts(db,errorLog.id),0);
    const invalid=await window(owner,-1);
    await db('effective_scores').where({window_id:invalid.id}).update({impact:db.raw("impact || '{\"rate\":null}'::jsonb")});
    assert.equal(await evaluateAlerts(db,invalid.id),0);
    assert.equal((await db('alert_outbox')).length,0);
    assert.equal(seen.length,0);
  });

  await t.test('fresh verified aggregate uses only its references, one opening, no unrelated recovery',async()=>{
    const owner=await system();
    const first=await window(owner,-215);
    assert.equal(await evaluateAlerts(db,first.id),2);
    for(const body of seen) {
      assert.match(body,/10 of 12 recorded operations failed/);
      assert.match(body,/agent/);
      assert.doesNotMatch(body,/unrelated|private|storage|req-/);
    }
    assert.equal(await evaluateAlerts(db,(await window(owner,-10)).id),0);
    assert.equal(await evaluateAlerts(db,(await window(owner,-1,'plain',.1)).id),0);
    assert.equal(seen.length,2);
    assert.equal((await db('alert_history').where({system_id:owner})).length,2);
  });

  await t.test('independent threshold remains eligible and uses its own score, not the aggregate floor',async()=>{
    const owner=await system();
    assert.equal(await evaluateAlerts(db,(await window(owner,-215)).id),2);
    const next=await window(owner,-10,'strong',.76);
    assert.equal(await evaluateAlerts(db,next.id),2);
    for(const body of seen.slice(2)) {
      assert.match(body,/76(?:\.0)?%/);
      assert.doesNotMatch(body,/recorded operations/);
    }
  });

  await t.test('a direct high supersedes a pending aggregate and retains only its own idempotency key',async()=>{
    const owner=await system();
    const original=await window(owner,-215);
    fail=true;
    assert.equal(await evaluateAlerts(db,original.id),0);
    fail=false;
    const next=await window(owner,-10,'plain',.95);
    assert.equal(await evaluateAlerts(db,next.id),0);
    await db('alert_outbox').update({due_at:db.fn.now()});
    assert.equal(await drainAlertOutbox(db),2);
    const history=await db('alert_history').where({system_id:owner});
    assert.ok(history.every(h=>h.window_id===next.id&&h.id[14]==='4'));
    assert.equal(seen.length,2);
    assert.ok(seen.every(value=>!value.includes('recorded operations')));
  });

  await t.test('delayed receipt and a revoked aggregate retry cannot turn into a fresh alert or an unrelated return',async()=>{
    const owner=await system();
    const earlier=await window(owner,-215);
    fail=true;
    assert.equal(await evaluateAlerts(db,earlier.id),0);
    fail=false;
    await db('alert_outbox').update({due_at:db.fn.now(),window_end:at(-400)});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal((await db('alert_outbox')).length,0);
    assert.equal(await evaluateAlerts(db,(await window(owner,-10)).id),2);
    await db('effective_scores').where({system_id:owner}).update({impact:null});
    assert.equal(await evaluateAlerts(db,(await window(owner,-2,'plain',.1)).id),0);
    assert.equal(seen.length,2);
  });

  for(const change of ['ack','fingerprint','base']) await t.test('queued proof revoked by '+change,async()=>{
    const owner=await system();
    const original=await window(owner,-215,change==='base'?'plain':'strong',change==='base'?.86:.43);
    fail=true;
    assert.equal(await evaluateAlerts(db,original.id),0);
    fail=false;
    assert.equal((await db('alert_outbox')).length,2);
    if(change==='ack') await db('events').where({id:original.ids[7]}).update({acknowledged_at:new Date()});
    else if(change==='fingerprint') {
      await db('event_scores').where({event_id:original.ids[7]}).update({score:.49});
      const recalculated=appliedImpact(.43,(await loadImpacts(db,[original.id])).get(original.id));
      assert.equal(recalculated?.floor,.8);
      await db('effective_scores').where({window_id:original.id}).update({impact:recalculated});
    } else {
      await db('effective_scores').where({window_id:original.id}).update({effective_value:.75,
        impact:{version:1,base:.43,floor:.75,rate:null}});
    }
    await db('alert_outbox').update({due_at:db.fn.now()});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal((await db('alert_outbox')).length,0);
    assert.equal(seen.length,0);
    assert.equal(await evaluateAlerts(db,(await window(owner,-10,'plain',.95)).id),2);
  });

  // A review floor can be above a custom threshold on any of the five
  // specialist criteria. It must never determine notification state.
  const axes=[1,2,3,4,5];
  async function review(system_id:string,end:number,base:number,criteria=axes) {
    const window_id=randomUUID();
    await db('windows').insert({id:window_id,system_id,from_ts:at(end-60),to_ts:at(end),trigger:'time'});
    await db('effective_scores').insert(criteria.map(criterion_id=>{
      const floor=[.65,.7,.75][criterion_id%3];
      return {window_id,system_id,criterion_id,effective_value:floor,meta_score:base,max_event_score:base,
        impact:{version:1,axis:criterion_id,kind:'criterion',basis:'pattern',base:Math.fround(base),floor,rate:null}};
    }));
    return window_id;
  }

  await t.test('criteria 1–5 use direct evidence for both sides of a low custom threshold',async()=>{
    await db('notification_rules').whereIn('channel_id',streams).update({
      trigger_config:{min_score:.4},notify_only_on_state_change:true});
    const owner=await system();
    assert.equal(await evaluateAlerts(db,await review(owner,-190,.39)),0);
    assert.equal(await evaluateAlerts(db,await review(owner,-130,.4)),10);
    assert.equal(seen.length,10);
    for(const body of seen) assert.match(body,/40(?:\.0)?%/);
    assert.equal(await evaluateAlerts(db,await review(owner,-70,.46)),0);
    // Only webhook can describe a decline without confirmed recovery.
    assert.equal(await evaluateAlerts(db,await review(owner,-10,.25)),5);
    for(const body of seen.slice(10)) assert.match(body,/25(?:\.0)?% fell below/);
    const states=await db('alert_state').where({system_id:owner});
    assert.equal(states.length,10);
    assert.ok(states.every(s=>s.state==='resolved' && !s.last_firing_at));
  });

  await t.test('recalculation can revoke a queued opening and its proposed successor despite both floors',async()=>{
    const owner=await system();
    fail=true;
    assert.equal(await evaluateAlerts(db,await review(owner,-130,.5,[1])),0);
    assert.equal(await evaluateAlerts(db,await review(owner,-70,.5,[1])),0);
    fail=false;
    const queued=await db('alert_outbox').where({system_id:owner});
    assert.equal(queued.length,2);
    assert.ok(queued.every(item=>item.score===.5));
    const follows=queued.map(q=>'alert-followup:'+q.id);
    assert.equal((await db('app_config').whereIn('key',follows)).length,2);
    await db('effective_scores').where({system_id:owner}).update({
      impact:db.raw("jsonb_set(impact,'{base}','0.3'::jsonb)")});
    await db('alert_outbox').where({system_id:owner}).update({due_at:db.fn.now()});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal((await db('alert_outbox').where({system_id:owner})).length,0);
    assert.equal((await db('app_config').whereIn('key',follows)).length,0);
    assert.equal(seen.length,0);
    assert.equal(await evaluateAlerts(db,await review(owner,-10,.5,[1])),2);
  });

  await t.test('replacement decline after a revoked low keeps the latest direct score and its own identity',async()=>{
    const owner=await system();
    assert.equal(await evaluateAlerts(db,await review(owner,-130,.5,[4])),2);
    fail=true;
    const old=await review(owner,-70,.3,[4]);
    assert.equal(await evaluateAlerts(db,old),0);
    fail=false;
    const latest=await review(owner,-10,.2,[4]);
    assert.equal(await evaluateAlerts(db,latest),0);
    await db('effective_scores').where({window_id:old}).update({
      impact:db.raw("jsonb_set(impact,'{base}','0.5'::jsonb)")});
    await db('alert_outbox').where({system_id:owner}).update({due_at:db.fn.now()});
    assert.equal(await drainAlertOutbox(db),1);
    assert.match(seen.at(-1)!,/20(?:\.0)?% fell below/);
    const low=await db('alert_history').where({system_id:owner,state:'resolved'});
    assert.deepEqual(low.map(row=>row.window_id),[latest]);
  });

  await t.test('a raised threshold revokes retries even if a review floor still clears the new threshold',async()=>{
    const owner=await system();
    fail=true;
    assert.equal(await evaluateAlerts(db,await review(owner,-130,.45,[3])),0);
    fail=false;
    assert.equal((await db('alert_outbox').where({system_id:owner})).length,2);
    await db('notification_rules').whereIn('channel_id',streams).update({trigger_config:{min_score:.55}});
    await db('alert_outbox').where({system_id:owner}).update({due_at:db.fn.now()});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal(seen.length,0);
    assert.equal((await db('alert_outbox').where({system_id:owner})).length,0);
    assert.equal(await evaluateAlerts(db,await review(owner,-70,.55,[3])),2);
    for(const body of seen) assert.match(body,/55(?:\.0)?%/);
    const malformed=await review(owner,-10,.2,[3]);
    await db('effective_scores').where({window_id:malformed}).update({
      impact:db.raw("impact - 'base'")});
    assert.equal(await evaluateAlerts(db,malformed),0);
    const states=await db('alert_state').where({system_id:owner});
    assert.equal(states.length,2);
    assert.ok(states.every(s=>s.state==='firing' && s.last_firing_at));
  });

  await t.test('a manual close fences old receipts only on the closed signal, without fabricating recovery',async()=>{
    await db('notification_rules').whereIn('channel_id',streams).update({trigger_config:{min_score:.4}});
    const owner=await system();
    assert.equal(await evaluateAlerts(db,await review(owner,-250,.5,[1,4])),4);
    // Emulate a manual close while no attempts are outstanding. The owner
    // lock also serializes new observations, claims and receipt commits.
    await db.transaction(async tx=>{
      await tx('monitored_systems').where({id:owner}).forNoKeyUpdate().first('id');
      assert.equal((await tx('alert_outbox').where({system_id:owner})).length,0);
      await tx.raw(`
        WITH closed AS (
          UPDATE alert_state SET state='resolved',last_firing_at=NULL,observed_until=greatest(observed_until,?)
          WHERE system_id=? AND criterion_id=1 AND state='firing' RETURNING *
        ) INSERT INTO app_config(key,value)
          SELECT 'alert-followup:closed:'||rule_id||':'||system_id||':'||criterion_id,
            jsonb_build_object('since',extract(epoch FROM clock_timestamp())) FROM closed
          ON CONFLICT(key) DO UPDATE SET value=excluded.value
      `,[at(-200),owner]);
    });
    assert.equal(await evaluateAlerts(db,await review(owner,-210,.5,[1])),0);
    fail=true;
    assert.equal(await evaluateAlerts(db,await review(owner,-130,.5,[1])),0);
    fail=false;
    // The failed reopening never reached the recipient. Its decline
    // cannot rely on a delivered opening from before the operator close.
    assert.equal(await evaluateAlerts(db,await review(owner,-70,.2,[1,4])),1);
    await db('alert_outbox').where({system_id:owner}).update({due_at:db.fn.now()});
    assert.equal(await drainAlertOutbox(db),0);
    const history=await db('alert_history').where({system_id:owner});
    assert.equal(history.length,5);
    assert.deepEqual(history.filter(q=>q.state==='resolved').map(q=>q.criterion_id),[4]);
    // New observations after the boundary are still eligible.
    assert.equal(await evaluateAlerts(db,await review(owner,-10,.5,[1])),2);
  });
  await t.test('manual closure restarts the repeat count without suppressing independent direct highs',async()=>{
    await db('notification_rules').whereIn('channel_id',streams).update({trigger_config:{min_score:.8}});
    const observe=async(direct:boolean)=>{
      const owner=await system();
      for(const rule of await db('notification_rules').whereIn('channel_id',streams)){
        await db('app_config').insert({key:'alert-followup:closed:'+rule.id+':'+owner+':1',value:{since:+new Date(at(-140))/1000}});
        await db('alert_state').insert({rule_id:rule.id,system_id:owner,criterion_id:1,state:'resolved',observed_until:at(-140)});
      }
      const source=randomUUID();
      async function assess(lo:number,hi:number,stamps:number[]) {
        const id=randomUUID();
        await db('windows').insert({id,system_id:owner,trigger:'time',from_ts:at(lo),to_ts:at(hi)});
        await db('effective_scores').insert({window_id:id,system_id:owner,criterion_id:1,
          meta_score:.5,max_event_score:direct ? .8 : .75,effective_value:.8});
        const records=stamps.map(stamp=>({id:randomUUID(),system_id:owner,log_source_id:source,
          source_ip:'192.0.2.7',host:'access',timestamp:at(stamp),received_at:at(stamp),scored_at:at(stamp),
          message:'%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 0011.2233.4455 on port Gi0/3'}));
        await db('events').insert(records);
        await db('event_scores').insert(records.map(e=>({event_id:e.id,criterion_id:1,score_type:'event',score:direct ? .8 : .75})));
        return evaluateAlerts(db,id);
      }
      const count=await assess(-220,-90,[-213,-170,-140,-96]);
      assert.equal(count,direct?2:0);
      if(!direct)assert.equal(await assess(-90,-1,[-77,-10]),2);
    };
    await observe(false);
    await observe(true);
  });
});
