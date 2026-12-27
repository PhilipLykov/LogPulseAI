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
import { telegramSignal, telegramOrigin } from './telegramEvidence.js';
import { PRIVACY_FILTER_DEFAULTS as privacy } from '../llm/llmPrivacyFilter.js';

test('Telegram origin contains only allowed identifiers even with LLM filtering off',()=>{
  const fact={host:'node-2',program:'postfix/smtp[54]',message:'sensitive',timestamp:new Date(),id:'e',system_id:'s',score:.8,axis:2};
  assert.equal(telegramOrigin(fact,privacy),'node-2 / postfix/smtp');
  assert.equal(telegramOrigin({...fact,host:'node-2\nother',program:'john@example.org'},privacy),undefined);
  assert.equal(telegramOrigin({...fact,host:'10.2.3.4',program:'sk-private'},privacy),undefined);
  assert.equal(telegramOrigin(fact,{...privacy,strip_host_field:true,strip_program_field:true}),undefined);
  assert.equal(telegramOrigin(fact,{...privacy,custom_patterns:[{pattern:'node-2',replacement:'sensitive'}]}),'postfix/smtp');
});

test('guarded Telegram uses event witnesses and incident returns across scheduled windows',async t=>{
  const pg=new PGlite();
  const db=knex({ client:'pg',connection:{},pool:{min:0,max:1}});
  db.client.acquireRawConnection=async()=>({query({text,values}:{text:string;values:unknown[]},cb:(error:unknown,result?:unknown)=>void){
    pg.query(text,values).then(r=>cb(null,{...r,rowCount:r.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()}),cb);
  }});
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await db.destroy();await pg.close()});
  const sent:string[]=[];
  let rejectNext=false;
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(url,'https://api.telegram.org/bot1:mock/sendMessage');
    if (rejectNext) {rejectNext=false;return Response.json({ok:false},{status:503});}
    sent.push(JSON.parse(String(init.body)).text);
    return Response.json({ok:true,result:{message_id:sent.length}});
  });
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
  for(const migration of [scores,alerts,deliveries,incidents]) await db.transaction(migration);
  const channel_id=randomUUID(),rule_id=randomUUID(),log_source_id=randomUUID(),template_id=randomUUID();
  const system_id=randomUUID(),other=randomUUID();
  await db('monitored_systems').insert([{id:system_id,name:'Aggregate',event_source:'postgresql'},
    {id:other,name:'Unrelated',event_source:'postgresql'}]);
  await db('notification_channels').insert({id:channel_id,name:'Mock',type:'telegram',config:{chat_id:'1',token_ref:'1:mock'}});
  await db('notification_rules').insert({id:rule_id,channel_id,trigger_type:'threshold',
    trigger_config:{min_score:.8},notify_only_on_state_change:true,send_recovery:true,throttle_interval_seconds:0});
  const at=(sec:number)=>new Date(Date.parse('2026-12-01T01:00:00Z')+sec*1000);
  async function window(start:number,criterion_id:number,value:number){
    const id=randomUUID();
    await db('windows').insert({id,system_id,from_ts:at(start),to_ts:at(start+300),trigger:'time'});
    await db('effective_scores').insert({window_id:id,criterion_id,system_id,
      effective_value:value,meta_score:value,max_event_score:value});
    return id;
  }
  async function log(time:number,axis:number,score:number,message:string,extra:Record<string,unknown>={}){
    const id=randomUUID();
    await db('events').insert({id,system_id,log_source_id,template_id,host:'server-a',source_ip:'192.0.2.9',program:'worker',
      timestamp:at(time),received_at:at(time+1),scored_at:at(time+2),message,...extra});
    await db('event_scores').insert({event_id:id,criterion_id:axis,score,score_type:'event'});
    return id;
  }
  const state=(criterion_id:number)=>db('alert_state').where({system_id,criterion_id,rule_id}).first();
  await t.test('one retried item is not independent evidence, a different item for the same target can be',async()=>{
    const w=await window(-3000,2,.8);
    const enqueue=(time:number,job_id:string,target='archive')=>log(time,2,.8,
      JSON.stringify({queue:'sync',job_id,target,status:'retrying'}));
    await enqueue(-2990,'id1');await enqueue(-2945,'id1');
    await enqueue(-2890,'id2','other');
    assert.equal((await telegramSignal(db,w,system_id,2)).confirmation,'unconfirmed');
    await enqueue(-2810,'id2');
    assert.equal((await telegramSignal(db,w,system_id,2)).confirmation,'repeat');
  });
  const delay='delay=132966, status=deferred, destination PRIVATE';
  await t.test('an isolated threshold symptom and a zero window of unrelated logs never page',async()=>{
    const w=await window(0,2,.8);
    for(let i=0;i<5;i++) await log(i,2,.5,'unrelated low signal');
    await log(150,2,.8,delay);
    await log(222,2,.97,delay,{system_id:other});
    assert.equal((await telegramSignal(db,w,system_id,2)).confirmation,'unconfirmed');
    assert.equal(await evaluateAlerts(db,w),0);
    assert.equal((await state(2)).last_firing_at,null);
    await log(410,2,0,'unrelated periodic run',{program:'scheduler'});
    assert.equal(await evaluateAlerts(db,await window(300,2,0)),0);
    assert.equal(sent.length,0);
  });
  await t.test('distinct sender, duplicates and stale deliveries cannot corroborate, a fresh recurrence can',async()=>{
    const w=await window(600,2,.8);
    await log(661,2,.8,delay,{host:'server-b'});
    await log(661,2,.8,delay,{host:'server-b'});
    await log(722,2,.8,delay,{host:'server-b',received_at:at(2600)});
    await log(745,2,.8,delay,{host:'server-b',acknowledged_at:at(747)});
    assert.equal(await evaluateAlerts(db,w),0);
    await log(950,2,.8,delay,{host:'server-b'});
    await log(951,2,.85,'one other alert',{host:'server-c'});
    assert.equal(await evaluateAlerts(db,await window(900,2,.8)),1);
    assert.match(sent.at(-1)!,/server-b \/ worker/);
    assert.doesNotMatch(sent.at(-1)!,/PRIVATE|192\.0\.2/);
  });
  await t.test('an unrelated low cannot close the warning after recurrence',async()=>{
    assert.equal(await evaluateAlerts(db,await window(1200,2,0)),0);
    assert.equal((await state(2)).state,'firing');
  });
  await t.test('matching observed return is required for a below-threshold notice',async()=>{
    await log(1520,6,.8,'Service queue is down');
    assert.equal(await evaluateAlerts(db,await window(1500,6,.8)),1);
    await log(1910,6,0,'Service queue is up',{host:'other'});
    assert.equal(await evaluateAlerts(db,await window(1800,6,0)),0);
    assert.equal((await state(6)).state,'firing');
    await log(2130,6,0,'Service queue is up');
    assert.equal(await evaluateAlerts(db,await window(2100,6,0)),1);
    assert.match(sent.at(-1)!,/BELOW THRESHOLD/);
    assert.match(sent.at(-1)!,/server-a \/ worker \/ queue/);
    assert.match(sent.at(-1)!,/Matching return observed/);
    assert.equal((await state(6)).state,'resolved');
  });
  await t.test('new data loss chooses its own sender instead of an ongoing unrelated high',async()=>{
    await log(2500,6,.95,'ERROR: failed to flush journal: Input/output error',{program:'archive'});
    assert.equal(await evaluateAlerts(db,await window(2400,6,.95)),1);
    for(let i=0;i<140;i++) await log(2810+i,6,.95,'ERROR: failed to flush journal: Input/output error',{program:'archive'});
    const loss=JSON.stringify({event:'telemetry_queue_full',summary:'A batch was lost.',dropped:19});
    const first=await log(2780,6,.8,loss,{host:'lab-node',program:'radio-telemetry'});
    const w=await window(2700,6,.85);
    assert.equal(await evaluateAlerts(db,w),1);
    assert.match(sent.at(-1)!,/lab-node \/ radio-telemetry/);
    assert.match(sent.at(-1)!,/Data dropped/);
    assert.doesNotMatch(sent.at(-1)!,/archive|server-a|192\.0\.2/);
    assert.equal(await evaluateAlerts(db,w),0);
    // Roll the eight sampled IDs forward, leaving only the incident key.
    for(let i=0;i<12;i++) await log(3010+i,6,.8,loss,{host:'lab-node',program:'radio-telemetry'});
    await evaluateAlerts(db,await window(3000,6,.85));
    const incident=await db('attention_incidents').where({system_id})
      .whereRaw("data->>'impact'='data_loss'").first();
    assert.ok(!incident.evidence.includes(first));
    const replay=await telegramSignal(db,w,system_id,6);
    assert.equal(replay.origin,'lab-node / radio-telemetry');
    assert.match(replay.impact!,/Data dropped · telemetry_queue_full/);
    await db('events').where({id:first}).update({acknowledged_at:at(3350)});
    const stale=await telegramSignal(db,w,system_id,6);
    assert.equal(stale.origin,undefined);
    assert.equal(stale.impact,undefined);
  });
  await t.test('security, important and very high scores bypass confirmation, late signals carry event time',async()=>{
    await log(3350,1,.8,'control violation',{received_at:at(5020)});
    assert.equal(await evaluateAlerts(db,await window(3300,1,.8)),1);
    assert.match(sent.at(-1)!,/Delayed observation/);
    await log(3350,4,.9,'misuse');
    assert.equal(await evaluateAlerts(db,await window(3300,4,.9)),1);
    const policy=randomUUID();
    await db('normal_behavior_templates').insert({id:policy,system_id,enabled:true,pattern_regex:'^Always important$'});
    await db('attention_policies').insert({rule_id:policy,mode:'important'});
    await log(3660,6,.8,'Always important',{program:'independent',system_id:other});
    const w=await window(3600,6,.8);
    await db('windows').where({id:w}).update({system_id:other});
    await db('effective_scores').where({window_id:w}).update({system_id:other});
    await db('normal_behavior_templates').where({id:policy}).update({system_id:other});
    assert.equal(await evaluateAlerts(db,w),1);
  });
  await t.test('retries must still have an eligible matching return when the lease is reclaimed',async()=>{
    await log(4240,6,.8,'Service replica is down',{host:'peer'});
    assert.equal(await evaluateAlerts(db,await window(4200,6,.8)),1);
    assert.match(sent.at(-1)!,/peer \/ worker \/ replica/);
    const restored=await log(4580,6,0,'Service replica is up',{host:'peer'});
    rejectNext=true;
    assert.equal(await evaluateAlerts(db,await window(4500,6,0)),0);
    assert.equal(rejectNext,false);
    await db('events').where({id:restored}).update({acknowledged_at:at(4610)});
    await db('alert_outbox').where({rule_id}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal((await db('alert_outbox')).length,0);
    assert.doesNotMatch(sent.at(-1)!,/BELOW THRESHOLD/);
  });
  await t.test('a second independent action waits out the cooldown and must keep its own eligible evidence',async()=>{
    await db('notification_rules').where({id:rule_id}).update({throttle_interval_seconds:300});
    const anchor=await log(4890,6,.95,'ERROR: failed to flush journal: Input/output error',{program:'disk'});
    assert.ok(anchor);
    assert.equal(await evaluateAlerts(db,await window(4800,6,.95)),1);
    const original=+new Date((await state(6)).last_firing_at);
    const next=async(start:number,tag:string)=>{
      await log(start+8,6,.95,'ERROR: failed to flush journal: Input/output error',{program:'disk'});
      const id=await log(start+25,6,.8,JSON.stringify({event:'telemetry_queue_full',summary:'A batch was lost.',dropped:19}),{program:tag});
      const w=await window(start,6,.95);
      assert.equal(await evaluateAlerts(db,w),0);
      const q=await db('alert_outbox').where({rule_id,window_id:w}).first();
      assert.ok(q);
      assert.equal(q.attempts,0);
      assert.equal(await drainAlertOutbox(db),0);
      assert.equal(await evaluateAlerts(db,w),0);
      assert.equal((await db('alert_outbox').where({rule_id,window_id:w})).length,1);
      return {w,id,q};
    };
    const first=await next(5100,'measurement-a');
    assert.ok(Math.abs(+new Date(first.q.due_at)-original-300000)<2);
    await db('alert_outbox').where({id:first.q.id}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),1);
    assert.match(sent.at(-1)!,/measurement-a/);
    assert.match(sent.at(-1)!,/Data dropped/);
    assert.equal(await db('app_config').where({key:'alert-followup:'+first.q.id}).first(),undefined);
    const after=sent.length;
    const ack=await next(5400,'measurement-b');
    await db('events').where({id:ack.id}).update({acknowledged_at:at(5580)});
    await db('alert_outbox').where({id:ack.q.id}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal(await db('app_config').where({key:'alert-followup:'+ack.q.id}).first(),undefined);
    const closed=await next(5700,'measurement-c');
    await db('attention_incidents').whereRaw("data->>'opened'=?",[closed.w]).update({state:'resolved',resolved_at:at(5900)});
    await db('alert_outbox').where({id:closed.q.id}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),0);
    const retry=await next(6000,'measurement-d');
    await db('alert_outbox').where({id:retry.q.id}).update({due_at:new Date(0)});
    rejectNext=true;
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal(rejectNext,false);
    await db('events').where({id:retry.id}).update({acknowledged_at:at(6180)});
    await db('alert_outbox').where({id:retry.q.id}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal(sent.length,after);
    assert.equal((await db('alert_outbox').where({rule_id})).length,0);
  });
  // Give each case an independent rule. An old delivery for a different
  // recipient is not evidence, and a close applies to this rule only.
  const freshRule=async(id=randomUUID())=>{
    await db('notification_rules').update({enabled:false});
    await db('notification_rules').insert({id,channel_id,trigger_type:'threshold',
      trigger_config:{min_score:.8,criterion_id:2},notify_only_on_state_change:true,
      send_recovery:true,throttle_interval_seconds:0});
    return id;
  };
  const fence=async(rule:string,when:number)=>{
    await db('app_config').insert({key:'alert-followup:closed:'+rule+':'+system_id+':2',value:{since:+at(when)/1000}});
    await db('alert_state').insert({system_id,criterion_id:2,rule_id:rule,state:'resolved',observed_until:at(when)});
  };
  for(const [start,cut] of [[7200,7200],[8100,8150]]) {
    await t.test('operator closure at '+cut+' separates prior and current corroboration',async()=>{
      const open=await freshRule();
      await fence(open,cut);
      const host='edge-'+start;
      // A report from an old episode can be received after manual closure.
      await log(cut===start?cut-30:cut,2,.8,delay,{host,received_at:at(cut+5)});
      await log(start+150,2,.8,delay,{host});
      const original=await window(start,2,.8);
      const count=sent.length;
      assert.equal(await evaluateAlerts(db,original),0);
      assert.equal(sent.length,count);
      assert.equal((await db('alert_state').where({rule_id:open}).first()).last_firing_at,null);
      await log(start+325,2,.8,delay,{host});
      assert.equal(await evaluateAlerts(db,await window(start+300,2,.8)),1);
      assert.match(sent.at(-1)!,new RegExp(host));
    });
  }
  await t.test('operator closure cannot mute a separate rule for the same axis',async()=>{
    const first='10000000-0000-4000-8000-000000000001';
    const second='10000000-0000-4000-8000-000000000002';
    await freshRule(first);
    await freshRule(second);
    await db('notification_rules').where({id:first}).update({enabled:true});
    await fence(first,9000);
    const host='edge-multi';
    await log(8970,2,.8,delay,{host});
    await log(9110,2,.8,delay,{host});
    assert.equal(await evaluateAlerts(db,await window(9000,2,.8)),1);
    assert.equal((await db('alert_history').where({rule_id:first})).length,0);
    assert.equal((await db('alert_history').where({rule_id:second})).length,1);
  });
  for(const mode of ['ack','exclude','keep','replace']) {
    await t.test('retry revalidation of corroboration after '+mode,async()=>{
      const offset=['ack','exclude','keep','replace'].indexOf(mode);
      const start=9900+offset*1200,rule=await freshRule();
      const host='batch-'+mode;
      const prior=await log(start-60,2,.8,delay,{host});
      await log(start+50,2,.8,delay,{host});
      const w=await window(start,2,.8);
      const count=sent.length;
      rejectNext=true;
      assert.equal(await evaluateAlerts(db,w),0);
      assert.equal(rejectNext,false);
      const pending=await db('alert_outbox').where({rule_id:rule}).first();
      assert.equal(pending.attempts,1);
      let latest:string|undefined;
      if(mode==='replace'){
        await log(start+350,2,.95,'Independent serious error',{host:'independent'});
        latest=await window(start+300,2,.95);
        assert.equal(await evaluateAlerts(db,latest),0);
      }
      if(mode==='ack') {
        // A second sender in the original window cannot inherit the first sender's alert.
        await log(start+90,2,.8,delay,{host:'unrelated'});
        await log(start+140,2,.8,delay,{host:'unrelated'});
      }
      if(mode==='exclude') {
        await db('normal_behavior_templates').insert({id:randomUUID(),system_id,enabled:true,
          pattern_regex:'^delay=132966',host_pattern:'^batch-exclude$'});
      } else if(mode!=='keep')await db('events').where({id:prior}).update({acknowledged_at:at(start+315)});
      await db('alert_outbox').where({id:pending.id}).update({due_at:new Date(0)});
      const expected=Number(mode==='keep'||mode==='replace');
      assert.equal(await drainAlertOutbox(db),expected);
      assert.equal(sent.length,count+expected);
      assert.equal(await db('alert_outbox').where({rule_id:rule}).first(),undefined);
      if(mode==='replace'){
        assert.match(sent.at(-1)!,/independent/);
        assert.equal((await db('alert_history').where({rule_id:rule}).first()).window_id,latest);
      }else if(!expected) {
        assert.equal((await db('alert_state').where({rule_id:rule}).first()).last_firing_at,null);
        await log(start+350,2,.95,'Independent serious error',{host:'different'});
        assert.equal(await evaluateAlerts(db,await window(start+300,2,.95)),1);
      }
    });
  }
  await t.test('a noisy episode closed by the operator cannot overflow history for the next opening',async()=>{
    const start=15300,rule=await freshRule();
    await fence(rule,start);
    for(let i=0;i<129;i++) await log(start-250+i,2,.8,delay,{host:'closed'});
    await log(start+180,2,.8,delay,{host:'fresh'});
    const w=await window(start,2,.8);
    assert.equal(await evaluateAlerts(db,w),0);
    assert.equal((await db('alert_state').where({rule_id:rule}).first()).last_firing_at,null);
  });
  await t.test('the minimum recurrence gap includes PostgreSQL submillisecond precision',async()=>{
    const start=16200,host='exact';
    const plusHalf=(seconds:number)=>db.raw("?::timestamptz+interval '500 microseconds'",[at(seconds)]);
    await log(start+10,2,.8,delay,{host,timestamp:plusHalf(start+10)});
    const newer=await log(start+40,2,.8,delay,{host});
    const w=await window(start,2,.8);
    assert.equal((await telegramSignal(db,w,system_id,2)).confirmation,'unconfirmed');
    await db('events').where({id:newer}).update({timestamp:plusHalf(start+40)});
    assert.equal((await telegramSignal(db,w,system_id,2)).confirmation,'repeat');
  });
  await t.test('promoted successor retains its independent corroboration after a second rejection',async()=>{
    const start=17100,rule=await freshRule(),count=sent.length;
    const first=await log(start-60,2,.8,delay,{host:'first'});
    await log(start+60,2,.8,delay,{host:'first'});
    rejectNext=true;
    assert.equal(await evaluateAlerts(db,await window(start,2,.8)),0);
    const second=await log(start+360,2,.8,delay,{host:'second'});
    await log(start+420,2,.8,delay,{host:'second'});
    const successor=await window(start+300,2,.8);
    assert.equal(await evaluateAlerts(db,successor),0);
    await db('events').where({id:first}).update({acknowledged_at:at(start+620)});
    await db('alert_outbox').where({rule_id:rule}).update({due_at:new Date(0)});
    rejectNext=true;
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal(rejectNext,false);
    const promoted=await db('alert_outbox').where({rule_id:rule}).first();
    assert.equal(promoted.window_id,successor);
    const marker='alert-followup:'+promoted.id;
    const context=(await db('app_config').where({key:marker}).first()).value;
    assert.match(context.repeat.scope,/^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(context),/first|second|PRIVATE/);
    await db('events').where({id:second}).update({acknowledged_at:at(start+650)});
    await db('alert_outbox').where({rule_id:rule}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal(sent.length,count);
    assert.equal(await db('alert_outbox').where({rule_id:rule}).first(),undefined);
    assert.equal(await db('app_config').where({key:marker}).first(),undefined);
    assert.equal((await db('alert_state').where({rule_id:rule}).first()).last_firing_at,null);
  });
  await t.test('a noisy episode ending in this window cannot overflow its current witnesses',async()=>{
    const start=18000,rule=await freshRule();
    await fence(rule,start+160);
    for(let i=0;i<129;i++) await log(start+i,2,.8,delay,{host:'old'});
    await log(start+180,2,.8,delay,{host:'next'});
    const w=await window(start,2,.8);
    assert.equal(await evaluateAlerts(db,w),0);
    assert.equal((await db('alert_state').where({rule_id:rule}).first()).last_firing_at,null);
  });
  for(const mode of ['same','later','acknowledged','reopened','withdrawn']) {
    await t.test('return evidence for two affected services in '+mode+' windows',async()=>{
      const start=18900+['same','later','acknowledged','reopened','withdrawn'].indexOf(mode)*1500;
      const id=await freshRule();
      await db('notification_rules').where({id}).update({trigger_config:{min_score:.8,criterion_id:6}});
      const host='pool-'+mode;
      await log(start+25,6,.8,'Service alpha is down',{host});
      await log(start+65,6,.8,'Service beta is down',{host});
      assert.equal(await evaluateAlerts(db,await window(start,6,.8)),1);
      const alpha=await log(start+310,6,0,'Service alpha is up',{host});
      if(mode!=='same'){
        assert.equal(await evaluateAlerts(db,await window(start+300,6,0)),0);
        assert.equal((await db('alert_state').where({rule_id:id}).first()).state,'firing');
      }
      if(mode==='acknowledged')await db('events').where({id:alpha}).update({acknowledged_at:at(start+612)});
      const low=start+(mode==='same'?300:600);
      if(mode==='reopened')await log(low+10,6,.67,'Service alpha is down',{host});
      await log(low+90,6,0,'Service beta is up',{host,received_at:at(low+1150)});
      if (mode==='withdrawn') rejectNext=true;
      const send=mode==='same'||mode==='later';
      assert.equal(await evaluateAlerts(db,await window(low,6,mode==='reopened' ? .67 : 0)),Number(send));
      if (mode==='withdrawn') {
        assert.equal(rejectNext,false);
        const count=sent.length;
        await db('events').where({id:alpha}).update({acknowledged_at:at(low+600)});
        await db('alert_outbox').where({rule_id:id}).update({due_at:new Date(0)});
        assert.equal(await drainAlertOutbox(db),0);
        assert.equal(await db('alert_outbox').where({rule_id:id}).first(),undefined);
        assert.equal(sent.length,count);
      }
      if(send){
        assert.match(sent.at(-1)!,/Matching return observed/);
        assert.match(sent.at(-1)!,/worker \/ beta/);
        if(mode==='same') assert.match(sent.at(-1)!,/worker \/ alpha/);
        assert.match(sent.at(-1)!,/Delayed observation/);
        assert.ok(sent.at(-1)!.includes(at(low+90).toISOString().slice(0,16).replace('T',' ')+' UTC'));
      }
    });
  }
  for(const reason of ['old','late']){
    await t.test('an ineligible historical burst cannot confirm a single symptom when '+reason,async()=>{
      const start=reason==='old'?26700:28200;
      const rule=await freshRule();
      for(let i=0;i<129;i++){
        const time=start-(reason==='old'?800:250)+i;
        await log(time,2,.8,delay,{host:'backlog',received_at:at(time+(reason==='old'?1:901))});
      }
      await log(start+99,2,.8,delay,{host:'backlog'});
      const w=await window(start,2,.8);
      assert.equal(await evaluateAlerts(db,w),0);
      assert.equal((await db('alert_state').where({rule_id:rule}).first()).last_firing_at,null);
    });
  }
  const tasks=async(start:number,host:string,name='batch',n=3)=>{
    const w=await window(start,6,.8);
    await db('effective_scores').where({window_id:w}).update({meta_score:.5,max_event_score:.65});
    for(let i=0;i<n;i++) await log(start+10+i*20,6,.65,name+".service: Failed with result 'exit-code'.",
      {host,program:'systemd'});
    return w;
  };
  const tasksRule=async()=>{
    const rule=await freshRule();
    await db('notification_rules').where({id:rule}).update({trigger_config:{min_score:.8,criterion_id:6}});
    return rule;
  };
  await t.test('one notice per task episode across low windows, eight-ID rotation and an independent failure',async()=>{
    const rule=await tasksRule();
    const count=sent.length;
    assert.equal(await evaluateAlerts(db,await tasks(30000,'alpha')),1);
    assert.match(sent.at(-1)!,/^HIGH · Aggregate · alpha .*batch.service/);
    assert.match(sent.at(-1)!,/3 failed runs/);
    const card=()=>db('attention_incidents').where({system_id,resource:'batch.service',state:'open'})
      .whereRaw("data->>'observedHost'='alpha'").first();
    const first=await card();
    const receipt=await db('alert_history').where({rule_id:rule}).first();
    assert.equal(first.data.telegram[rule],receipt.id);
    assert.equal(receipt.severity,'high');
    assert.equal(await evaluateAlerts(db,await tasks(30300,'alpha','batch',12)),0);
    assert.ok(!(await card()).evidence.some((id:string)=>first.evidence.includes(id)));
    assert.equal(await evaluateAlerts(db,await window(30600,6,0)),0);
    assert.equal((await db('alert_state').where({rule_id:rule}).first()).state,'firing');
    assert.equal(await evaluateAlerts(db,await tasks(30900,'alpha')),0);
    assert.equal(await evaluateAlerts(db,await tasks(31200,'beta')),1);
    assert.match(sent.at(-1)!,/beta .*batch.service/);
    assert.equal(await evaluateAlerts(db,await tasks(31500,'alpha')),0);
    await log(31815,6,.95,'ERROR: failed to flush journal: Input/output error',{host:'delta'});
    assert.equal(await evaluateAlerts(db,await window(31800,6,.95)),1);
    assert.match(sent.at(-1)!,/^CRITICAL .*delta/);
    assert.equal(await evaluateAlerts(db,await tasks(32100,'alpha')),0);
    assert.equal(sent.length,count+3);
  });
  await t.test('later completions checked before queue and retry, without declaring recovery',async()=>{
    const rule=await tasksRule();
    const w=await tasks(33000,'nightly');
    const done=(time:number,host:string)=>log(time,6,0,'Finished batch.service - Daily job.',
      {host,program:'systemd',scored_at:null});
    await done(33301,'other-server');
    await done(33309,'nightly');
    assert.equal(await evaluateAlerts(db,w),0);
    assert.equal(await db('alert_history').where({rule_id:rule}).first(),undefined);
    const retry=await tasks(33600,'offsite');
    await done(33901,'other-server');
    rejectNext=true;
    assert.equal(await evaluateAlerts(db,retry),0);
    assert.equal(rejectNext,false);
    assert.equal((await db('alert_outbox').where({rule_id:rule}).first()).attempts,1);
    await done(33902,'offsite');
    await db('alert_outbox').where({rule_id:rule}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),0);
    assert.equal(await db('alert_outbox').where({rule_id:rule}).first(),undefined);
    assert.equal(await db('alert_history').where({rule_id:rule}).first(),undefined);
    assert.equal(await evaluateAlerts(db,await tasks(34200,'offsite')),1);
  });
  await t.test('a slow scheduled task gets one notice even with only one failure per window',async()=>{
    const rule=await tasksRule();
    await db('notification_rules').where({id:rule}).update({send_recovery:false});
    for(const start of [36000,36901]) {
      await log(start+1,6,.65,"export.service: Failed with result 'timeout'.",{host:'remote',program:'systemd'});
      assert.equal(await evaluateAlerts(db,await window(start,6,.61)),0);
    }
    assert.equal(await evaluateAlerts(db,await tasks(37804,'remote','export',1)),1);
    assert.match(sent.at(-1)!,/3 failed runs/);
    assert.equal(await evaluateAlerts(db,await window(38104,6,.1)),0);
    assert.equal((await db('alert_state').where({rule_id:rule}).first()).state,'firing');
    assert.equal(await evaluateAlerts(db,await tasks(38702,'remote','export',1)),0);
    await log(39008,6,0,'Finished export.service - job.',{host:'remote',program:'systemd'});
    await log(39190,6,0,'Finished export.service - job.',{host:'remote',program:'systemd'});
    assert.equal(await evaluateAlerts(db,await window(39004,6,.12)),0);
    assert.equal(await evaluateAlerts(db,await tasks(39304,'remote','export')),1);
  });
  await t.test('pre-upgrade receipt survives rotation, but cannot silence another unit',async()=>{
    const rule=await tasksRule();
    assert.equal(await evaluateAlerts(db,await tasks(40200,'bridge')),1);
    await db('alert_history').where({rule_id:rule}).update({severity:'critical'});
    await db.raw("UPDATE attention_incidents SET data=data-'telegram' WHERE data->>'observedHost'='bridge'");
    await db('alert_state').where({rule_id:rule}).update({state:'resolved',last_firing_at:null});
    assert.equal(await evaluateAlerts(db,await tasks(40500,'bridge','batch',10)),0);
    assert.equal(await evaluateAlerts(db,await tasks(40800,'bridge','capture')),1);
    assert.match(sent.at(-1)!,/capture.service/);
    assert.equal(await evaluateAlerts(db,await tasks(41100,'bridge')),0);
  });
  await t.test('a delayed independent unit is rechecked at cooldown expiry',async()=>{
    const rule=await tasksRule();
    await db('notification_rules').where({id:rule}).update({throttle_interval_seconds:300});
    assert.equal(await evaluateAlerts(db,await tasks(42000,'running')),1);
    assert.equal(await evaluateAlerts(db,await tasks(42300,'waiting')),0);
    const queued=await db('alert_outbox').where({rule_id:rule}).first();
    assert.equal(queued.attempts,0);
    await db('alert_outbox').where({id:queued.id}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),1);
    assert.match(sent.at(-1)!,/waiting .*batch.service/);
    assert.equal(await evaluateAlerts(db,await tasks(42600,'running')),0);
    assert.equal(await db('alert_outbox').where({rule_id:rule}).first(),undefined);
    assert.equal(await evaluateAlerts(db,await window(42900,6,.93)),1);
    assert.match(sent.at(-1)!,/^CRITICAL/);
  });
  await t.test('an unsent scheduled-task warning cannot strand an independent loss behind it',async()=>{
    const rule=await tasksRule();
    await db('notification_rules').where({id:rule}).update({throttle_interval_seconds:300});
    assert.equal(await evaluateAlerts(db,await tasks(44100,'nightly-a')),1);
    assert.equal(await evaluateAlerts(db,await tasks(44400,'nightly-b')),0);
    const waiting=await db('alert_outbox').where({rule_id:rule}).first();
    const urgent=await window(44700,6,.95);
    await log(44720,6,.95,JSON.stringify({event:'telemetry_queue_full',summary:'A batch was lost.',dropped:9}),{host:'plant'});
    assert.equal(await evaluateAlerts(db,urgent),0);
    const replacement=await db('alert_outbox').where({rule_id:rule}).first();
    assert.equal(replacement.window_id,urgent);
    assert.ok(+new Date(replacement.due_at)<=+new Date(waiting.due_at));
    assert.equal(await db('app_config').where({key:'alert-followup:'+waiting.id}).first(),undefined);
    await db('alert_outbox').where({rule_id:rule}).update({due_at:new Date(0)});
    assert.equal(await drainAlertOutbox(db),1);
    assert.match(sent.at(-1)!,/^CRITICAL .*plant/);
    assert.match(sent.at(-1)!,/Data dropped/);
    // The task remains unannounced, it can still qualify in a new window.
    await db('notification_rules').where({id:rule}).update({throttle_interval_seconds:0});
    assert.equal(await evaluateAlerts(db,await tasks(45000,'nightly-b')),1);
  });

  await t.test('late ingestion alone cannot trigger a new task warning',async()=>{
    const rule=await tasksRule();
    const w=await tasks(45900,'backfill');
    await db('events').where({host:'backfill'}).update({received_at:at(48000)});
    assert.equal(await evaluateAlerts(db,w),0);
    assert.equal(await db('alert_history').where({rule_id:rule}).first(),undefined);
  });
});
