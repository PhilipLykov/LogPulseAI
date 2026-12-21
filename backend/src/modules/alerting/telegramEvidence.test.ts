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
});
