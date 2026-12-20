import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { PGlite } from '@electric-sql/pglite';
import { EsEventSource } from '../../services/EsEventSource.js';
import { changeStoredAck, PgEventSource } from '../../services/PgEventSource.js';
import { completeReport, reportStatus, reserveReport } from '../dashboard/manualReport.js';
import { recalcEffectiveScores } from '../events/recalcScores.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { invalidateAiConfigCache } from '../llm/aiConfig.js';
import { systemScores } from '../scores/systemScores.js';
import { runPerEventScoringJob } from './scoringJob.js';
import { metaAnalyzeWindow } from './metaAnalyze.js';
import { runWindowWorkers } from './windowWorkers.js';

test('removing Mark OK never makes an unassessed event a zero or a billable replay', async t => {
  const pg = new PGlite();
  const db = knex({client:'pg',connection:{},pool:{min:0,max:1}});
  db.client.acquireRawConnection=async()=>({
    query({text,values}:{text:string;values:unknown[]},cb:(err:unknown,res?:unknown)=>void) {
      pg.query(text,values).then(result=>cb(null,{...result,rowCount:result.affectedRows,
        command:/^\s*WITH\b/i.test(text)&&result.fields?.length?'SELECT':text.trim().split(/\s/)[0].toUpperCase()}),cb);
    },
  });
  db.client.destroyRawConnection=async()=>{};
  t.after(async()=>{await db.destroy();await pg.close()});
  const a=randomUUID(), b=randomUUID(), ext=randomUUID(), src=randomUUID();
  const time=new Date(Date.now()-300000).toISOString().slice(0,19);
  const at=(us:number)=>time+'.123'+String(us).padStart(3,'0')+'Z';
  const from=at(450),to=at(460);
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY,name text,event_source text,es_connection_id uuid,es_config jsonb);
    CREATE TABLE log_sources(id uuid,system_id uuid,label text);
    CREATE TABLE normal_behavior_templates(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),enabled boolean DEFAULT true,
      system_id uuid,pattern text,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE events(id uuid DEFAULT gen_random_uuid(),system_id uuid,"timestamp" timestamptz,message text,severity text,
      host text,program text,service text,source_ip text,log_source_id uuid,scored_at timestamptz,facility text,connector_id uuid,
      acknowledged_at timestamptz,template_id uuid,received_at timestamptz,PRIMARY KEY(id,"timestamp")) PARTITION BY RANGE ("timestamp");
    CREATE TABLE events_default PARTITION OF events DEFAULT;
    CREATE TABLE es_event_metadata(system_id uuid,es_event_id varchar(255),event_timestamp timestamptz,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz,PRIMARY KEY(system_id,es_event_id));
    CREATE TABLE criteria(id int PRIMARY KEY);
    INSERT INTO criteria SELECT generate_series(1,6);
    CREATE TABLE event_scores(reason_codes jsonb,created_at timestamptz NOT NULL DEFAULT now(),
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),event_id varchar(255) NOT NULL,
      criterion_id int NOT NULL REFERENCES criteria(id),score real NOT NULL,
      score_type varchar(16) NOT NULL DEFAULT 'event', UNIQUE(event_id,criterion_id,score_type));
    CREATE TABLE message_templates(id uuid PRIMARY KEY,system_id uuid,template_text text,pattern_hash text UNIQUE,
      occurrence_count int,last_seen_at timestamptz,last_scored_at timestamptz,cached_scores jsonb,score_count int,avg_max_score numeric);
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid,from_ts timestamptz,to_ts timestamptz,trigger text,
      created_at timestamptz DEFAULT now());
    CREATE TABLE analysis_jobs(window_id uuid PRIMARY KEY,system_id uuid,to_ts timestamptz,lease_id uuid,
      attempts int DEFAULT 0,historical bool DEFAULT false,held bool DEFAULT false,available_at timestamptz DEFAULT now(),
      first_deferred_at timestamptz,problem text);
    CREATE TABLE analysis_turns(system_id uuid PRIMARY KEY,last_claim timestamptz);
    CREATE TABLE meta_results(id uuid,window_id uuid UNIQUE,meta_scores jsonb,analysis_confidence real,
      summary text,findings jsonb,recommended_action text,key_event_ids jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE effective_scores(window_id uuid,system_id uuid,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE llm_usage(id uuid,run_type text,model text,system_id uuid,window_id uuid,event_count int,
      token_input int,token_output int,request_count int,cost_estimate numeric);
    CREATE TABLE audit_log(id text PRIMARY KEY,resource_id text,resource_type text,action text,details jsonb,
      at timestamptz DEFAULT now(),actor text,ip text,user_id text,session_id text);
  `);
  await db('monitored_systems').insert([{id:a,name:'A',event_source:'postgresql'},{id:b,name:'B',event_source:'postgresql'},
    {id:ext,name:'ES',event_source:'elasticsearch',es_connection_id:randomUUID(),es_config:{index_pattern:'stub'}}]);
  await db('log_sources').insert({id:src,system_id:a,label:'fixture'});
  const msg='ERROR: storage /var is unavailable';
  const row=(us=450)=>({id:randomUUID(),timestamp:at(us),message:msg,host:'node',program:'worker',system_id:a,
    severity:'critical',log_source_id:src});
  const rule={system_id:a,pattern_regex:'^ERROR: storage /var is unavailable$',host_pattern:'^node$',program_pattern:'^worker$'};
  const addWindow=async(system_id=a)=>{
    const id=randomUUID();
    await db('windows').insert({id,system_id,from_ts:from,to_ts:to,trigger:'time'});
    return id;
  };
  const criteria=(it_security:number)=>({it_security,performance_degradation:0,failure_prediction:0,
    anomaly:0,compliance_audit:0,operational_risk:0});
  const calls:string[][]=[],summaries:string[][]=[];
  const usage={model:'gpt-6-luna',request_count:1,token_input:20,token_output:3};
  const llm={
    async scoreEvents(events:Array<{message:string}>) {
      calls.push(events.map(e=>e.message));
      return {scores:events.map(e=>criteria(e.message.includes('Separate incident')?0.95:0)),usage};
    },
    async metaAnalyze(events:Array<{message:string}>) {
      summaries.push(events.map(e=>e.message));
      return {result:{meta_scores:criteria(0.5),summary:'Assessed sample',findings:[],findingsFlat:[],
        key_event_refs:[1],resolvedFindingIndices:[],resolvedFindings:[],stillActiveFindingIndices:[],activeEvidence:[]},usage};
    },
  } as unknown as LlmAdapter;
  const score=(systemId=a,localOnly=false)=>runPerEventScoringJob(db,llm,{systemId,localOnly,maxChunks:1,chunkSize:200});
  const read=()=>new PgEventSource(db).getWindowEvidence(a,from,to,{limit:50,excludeAcknowledged:false,filterNormal:true});
  const summarize=(id:string)=>metaAnalyzeWindow(db,llm,id,{historical:true});
  const card=async()=>(await systemScores(db,from,to))[0];
  const reset=async()=>{
    calls.length=summaries.length=0;
    await db.raw('TRUNCATE normal_behavior_templates,events,es_event_metadata,event_scores,message_templates,analysis_jobs,windows,meta_results,effective_scores,llm_usage,audit_log');
  };
  const empty=async(id:string)=>{
    const result=await db('meta_results').where({window_id:id}).first();
    assert.deepEqual(result.meta_scores,{});
    assert.match(result.summary,/Mark as OK previously excluded/);
    assert.doesNotMatch(result.summary,/scored as routine/);
    assert.equal((await db('effective_scores').where({window_id:id})).length,0);
  };

  const marks=()=>db('event_scores').where({score_type:'normal_skip_v1'});
  await t.test('old sparse zeros with or without a linked template remain visible',async()=>{
    await db.raw(`INSERT INTO events(system_id,"timestamp",message,severity,scored_at,template_id)
      SELECT ?::uuid,?::timestamptz,'Repeated line','info',now(),
        CASE WHEN i>29 THEN ?::uuid END FROM generate_series(1,8000) i`,[a,at(450),randomUUID()]);
    await db.raw(`INSERT INTO event_scores(event_id,criterion_id,score)
      SELECT id::text,1,0.91 FROM events WHERE template_id IS NOT NULL LIMIT 1378`);
    const evidence=await read();
    assert.deepEqual([evidence.active,evidence.pending,evidence.unassessed],[8000,0,0]);
    assert.equal(evidence.maxima.it_security,0.91);
    assert.equal((await marks()).length,0);
    assert.equal((await score()).scored,0);
    assert.deepEqual([calls,summaries],[[],[]]);
  });

  await t.test('reader rollout cannot start writing before activation and honors a durable format on rollback', async()=>{
    await reset();
    const first = row();
    await db('events').insert(first);
    await db('normal_behavior_templates').insert(rule);
    await score();
    assert.ok((await db('events').where({id:first.id}).first()).scored_at);
    assert.equal((await marks()).length,0);
    assert.equal((await db('app_config').where({key:'normal_skip_format'})).length,0);
    const after=row(453);
    await db('app_config').insert({key:'normal_skip_format',value:1});
    await db('events').insert(after);
    await score();
    assert.deepEqual(await marks().pluck('event_id'),[after.id]);
    await db('normal_behavior_templates').del();
    const data=await read();
    assert.deepEqual([data.active,data.unassessed],[1,1]);
    assert.equal(calls.length,0);
    await reset();
  });

  await t.test('the same id, name or millisecond cannot transfer an exclusion to another owner or completion',async()=>{
    await reset();
    const original=row();
    await db('events').insert(original);
    await db('normal_behavior_templates').insert(rule);
    await score();
    await db('normal_behavior_templates').del();
    assert.equal((await read()).unassessed,1);
    await db.raw(`INSERT INTO events(id,system_id,"timestamp",message,severity,scored_at)
      SELECT id,system_id,"timestamp" + interval '1 microsecond',message,severity,scored_at FROM events`);
    const data=await read();
    assert.deepEqual([data.active,data.unassessed],[1,1]);
    await marks().update({reason_codes:db.raw("jsonb_set(reason_codes,'{1}',to_jsonb(?::uuid))",[b])});
    assert.equal((await read()).unassessed,0);
    await marks().update({reason_codes:db.raw("jsonb_build_array('es',?::uuid,extract(epoch FROM ?::timestamptz))",[a,at(450)])});
    assert.equal((await read()).unassessed,0);
    await marks().update({reason_codes:db.raw("jsonb_build_array('pg',?::uuid,extract(epoch FROM ?::timestamptz))",[a,at(450)])});
    assert.equal((await read()).unassessed,1);
    await db.raw("UPDATE events SET scored_at=scored_at + interval '1 microsecond'");
    assert.equal((await read()).unassessed,0);
  });

  await t.test('a conflicting exclusion cannot be overwritten or leave a partial completion',async()=>{
    await reset();
    const stale=row();
    await db('events').insert([stale,row(453)]);
    await db('normal_behavior_templates').insert(rule);
    await db('event_scores').insert({event_id:stale.id,criterion_id:1,score_type:'normal_skip_v1',score:0,
      reason_codes:JSON.stringify(['pg',b,1])});
    await assert.rejects(score(),/Incomplete event score markers/);
    assert.equal((await db('events').whereNotNull('scored_at')).length,0);
    assert.deepEqual((await marks()).map(r=>r.reason_codes),[['pg',b,1]]);
    assert.deepEqual([calls,summaries],[[],[]]);
    await marks().del();
    await score();
    assert.equal((await marks()).length,2);
    await db('events').update({scored_at:null});
    await score();
    assert.equal((await marks()).length,2);
    await db('normal_behavior_templates').del();
    assert.equal((await read()).unassessed,2);
  });

  await t.test('an ACK and its undo cannot turn a previous skip into a paid rescore when a mask is removed',async()=>{
    await reset();
    const target=row();
    const selector={system_id:a,groupKey:target.id,from:null,to};
    await db('events').insert(target);
    await db('normal_behavior_templates').insert(rule);
    await score();
    const prior=await db('events').first();
    assert.equal((await changeStoredAck(db,selector,false)).count,1);
    await db('normal_behavior_templates').del();
    assert.equal((await read()).unassessed,0);
    const undone=await changeStoredAck(db,selector,true);
    assert.deepEqual([undone.count,undone.pending_scoring],[1,0]);
    assert.equal((await score()).scored,0);
    assert.deepEqual(await db('events').first(),prior);
    assert.equal((await read()).unassessed,1);
    assert.deepEqual(calls,[]);
    assert.equal((await db('app_config').where({key:'ack-recalc:'+a})).length,0);
  });

  await t.test('new masks in one window cannot erase a real zero, create a skip retroactively or reveal another skip',async()=>{
    await reset();
    const measured=row(450),excluded=row(451);
    await db('events').insert(measured);
    assert.equal((await score()).scored,1);
    await db('normal_behavior_templates').insert(rule);
    await db('events').insert(excluded);
    await score();
    const view=async()=>{const v=await read();return [v.active,v.unassessed,v.pending]};
    assert.deepEqual(await view(),[0,0,0]);
    await db('normal_behavior_templates').insert({...rule,system_id:null});
    await db('normal_behavior_templates').where({system_id:a}).del();
    assert.deepEqual(await view(),[0,0,0]);
    await db('normal_behavior_templates').update({host_pattern:'^other$'});
    assert.deepEqual(await view(),[1,1,0]);
    assert.deepEqual(await marks().pluck('event_id'),[excluded.id]);
    assert.equal((await read()).examples[0].id,measured.id);
    assert.equal(calls.length,1);
  });

  await t.test('an ES owner cannot turn a PG skip into a foreign provisional peak',async()=>{
    await reset();
    const target=row();
    await db('events').insert(target);
    await db('normal_behavior_templates').insert(rule);
    await score();
    await db('normal_behavior_templates').del();
    await db('es_event_metadata').insert({system_id:ext,es_event_id:target.id,event_timestamp:at(451),scored_at:at(461)});
    await db('event_scores').insert({event_id:target.id,criterion_id:1,score:0.97});
    const w=await addWindow();
    assert.equal((await read()).unassessed,1);
    assert.deepEqual((await card()).scores,{});
    assert.deepEqual(await summarize(w),{active:0,unassessed:1});
    assert.deepEqual((await card()).scores,{});
    assert.equal((await db('event_scores').where({score_type:'event'})).length,1);
  });

  await t.test('recalculating mixed evidence cannot re-import a foreign peak for a recorded exclusion',async()=>{
    await reset();
    const target=row(), measured=row(459);
    await db('events').insert(target);
    await db('normal_behavior_templates').insert(rule);
    await score();
    await db('normal_behavior_templates').del();
    await db('events').insert({...measured,message:'Independent measurement',scored_at:db.fn.now()});
    await db('es_event_metadata').insert({system_id:ext,es_event_id:target.id,event_timestamp:at(451),scored_at:at(461)});
    await db('event_scores').insert([{event_id:target.id,criterion_id:1,score:0.97},
      {event_id:measured.id,criterion_id:1,score:0.2}]);
    const w=await addWindow();
    assert.deepEqual(await summarize(w),{active:1,unassessed:1});
    const peak=async()=>Number((await db('effective_scores').where({window_id:w,criterion_id:1}).first()).max_event_score);
    assert.equal(await peak(),0.2);
    await recalcEffectiveScores(db,a);
    assert.equal(await peak(),0.2);
  });

  await t.test('rule disabled before a live window. No false zero, duplicate or endless job',async()=>{
    await reset();
    const failure=row(459);
    await db('events').insert(failure);
    await db('normal_behavior_templates').insert(rule);
    assert.equal((await score()).scored,0);
    assert.equal((await read()).unassessed,0);
    const original=await db('events').first();
    assert.ok(original.scored_at);
    assert.deepEqual(await marks().pluck('event_id'),[original.id]);
    assert.equal(original.template_id,null);
    await db('normal_behavior_templates').update({enabled:false});
    assert.equal((await score()).scored,0);
    const w=await addWindow();
    await db('analysis_jobs').insert({window_id:w,system_id:a,to_ts:to});
    const before=await read();
    assert.deepEqual([before.active,before.pending,before.unassessed,before.examples.length],[0,0,1,0]);
    assert.deepEqual((await card()).scores,{});
    const workers=()=>runWindowWorkers(db,{
      paused:async()=>false,
      analyze:async j=>{await metaAnalyzeWindow(db,llm,j.window_id)},
      alert:async()=>{assert.equal((await db('effective_scores')).length,0)},
    });
    assert.equal(await workers(),1);
    assert.equal(await workers(),0);
    assert.equal((await db('analysis_jobs')).length,0);
    await empty(w);
    assert.equal((await card()).score_status,'no_data');
    assert.deepEqual((await card()).scores,{});
    assert.equal(await recalcEffectiveScores(db,a),0);
    assert.deepEqual(await db('events').first(),original);
    const request={ip:'127.0.0.1',currentUser:{id:'lab',username:'operator'}};
    const job=await reserveReport(db,request as any,a,1);
    if(job.kind!=='new') throw new Error('expected reservation');
    await completeReport(db,llm,job,50);
    const report=await reportStatus(db,'user:lab',a,job.window.id);
    assert.ok(report?.status==='done' && 'event_count' in report);
    assert.equal(report.event_count,0);
    assert.equal(report.unassessed_count,1);
    assert.deepEqual(report.scores,{});
    await empty(job.window.id);
    assert.deepEqual([calls,summaries],[[],[]]);
    assert.equal((await db('llm_usage')).length,0);
  });

  await t.test('removal after an empty report cannot manufacture provisional evidence',async()=>{
    await reset();
    await db('events').insert(row());
    await db('normal_behavior_templates').insert({...rule,system_id:null});
    await score();
    const w=await addWindow();
    assert.deepEqual(await summarize(w),{active:0});
    await db('normal_behavior_templates').del();
    await recalcEffectiveScores(db,a);
    assert.equal((await card()).score_status,'no_data');
    assert.deepEqual((await card()).scores,{});
    // Explicit re-opening must still win over any previous completion reason.
    await db('events').update({scored_at:null});
    assert.equal((await read()).pending,1);
    assert.equal((await card()).score_status,'pending');
    assert.equal((await score()).scored,1);
    assert.equal((await read()).unassessed,0);
    assert.equal((await db('event_scores').where({score_type:'event'})).length,0);
    assert.equal((await card()).score_status,'provisional');
    assert.equal((await card()).scores.it_security.effective,0);
    assert.equal(calls.length,1);
  });

  await t.test('same template, same sparse storage, different provenance. Paid and cached real zeros survive',async()=>{
    await reset();
    const first=row(450), second=row(451), third=row(452);
    await db('events').insert(first);
    assert.equal((await score(a,true)).scored,0);
    const linked=(await db('events').first()).template_id;
    assert.ok(linked);
    await db('normal_behavior_templates').insert(rule);
    await score();
    await db('normal_behavior_templates').del();
    await db('events').insert(second);
    assert.equal((await score()).scored,1);
    await db('events').insert(third);
    assert.equal((await score(a,true)).scored,1);
    const rows=await db('events').orderBy('timestamp');
    assert.deepEqual(await marks().pluck('event_id'),[first.id]);
    assert.ok(rows.every(r=>r.template_id===linked && r.scored_at));
    assert.equal((await db('event_scores').where({score_type:'event'})).length,0);
    const data=await read();
    assert.deepEqual([data.active,data.unassessed,data.examples.length,data.examples[0].count],[2,1,1,2]);
    assert.equal(data.examples[0].id,second.id);
    const w=await addWindow();
    assert.deepEqual(await summarize(w),{active:2,unassessed:1});
    assert.match((await db('meta_results').first()).summary,/All assessed events scored zero/);
    assert.equal((await db('effective_scores')).length,6);
    assert.deepEqual([calls.length,summaries.length],[1,0]);
  });

  await t.test('mixed window preserves measured risk and excludes skipped text, other systems and both time edges',async()=>{
    await reset();
    await db('normal_behavior_templates').insert(rule);
    const acknowledged=row(455);
    await db('events').insert([row(459),acknowledged]);
    await score();
    await db('events').where({id:acknowledged.id}).update({acknowledged_at:at(461)});
    await db('normal_behavior_templates').update({program_pattern:'^changed$'});
    const witness={...row(),message:'Separate incident'};
    await db('events').insert(witness);
    await score();
    await db('events').insert([
      {...row(449),scored_at:at(460)},
      {...row(460),scored_at:at(460)},
      {...row(455),scored_at:at(460),system_id:b},
    ]);
    const data=await read();
    assert.deepEqual([data.active,data.unassessed,data.pending],[1,1,0]);
    assert.deepEqual(data.examples.map(e=>e.id),[witness.id]);
    assert.equal(data.maxima.it_security,0.95);
    const w=await addWindow();
    assert.equal((await card()).scores.it_security.max_event,0.95);
    assert.deepEqual(await summarize(w),{active:1,unassessed:1});
    assert.deepEqual(summaries,[[witness.message]]);
    assert.match((await db('meta_results').first()).summary,/Mark as OK previously excluded 1/);
    assert.equal((await card()).scores.it_security.max_event,0.95);
    await recalcEffectiveScores(db,a);
    assert.equal((await card()).scores.it_security.max_event,0.95);
    assert.equal((await db('llm_usage')).length,2);
  });

  await t.test('ES accepts an opaque 255-character key and isolates an oversized or PG-owned sibling before SQL writes',async tc=>{
    await reset();
    const pgOwner=row();
    await db('events').insert(pgOwner);
    const id="🧭'::?/" + 'z'.repeat(249);
    assert.equal([...id].length,255);
    const source={'@timestamp':at(450),host:{name:'node'},process:{name:'worker'},message:msg,log:{level:'critical'}};
    const hits=[pgOwner.id,'x'.repeat(256),'bad\0key','\ud800',id].map(_id=>({_id,_source:source}));
    tc.mock.method(EsEventSource.prototype as any,'getClient',async()=>({
      search:async()=>({hits:{hits}}),count:async()=>({count:hits.length}),
    }));
    await db('normal_behavior_templates').insert({...rule,system_id:ext});
    const result=await score(ext);
    assert.equal(result.errors,4);
    assert.deepEqual(await marks().pluck('event_id'),[id]);
    assert.equal((await db('events').first()).scored_at,null);
    assert.deepEqual(await db('es_event_metadata').pluck('es_event_id'),[id]);
    assert.deepEqual(calls,[]);
    const scope={system_id:ext,groupKey:id,from:null,to};
    assert.equal((await changeStoredAck(db,scope,false,true)).count,1);
    await db('normal_behavior_templates').del();
    const undone=await changeStoredAck(db,scope,true,true);
    assert.deepEqual([undone.count,undone.pending_scoring],[1,0]);
    await assert.rejects(summarize(await addWindow(ext)),/Unsupported ES assessment identity/);
    hits.splice(0,4);
    assert.deepEqual(await summarize(await addWindow(ext)),{active:0,unassessed:1});
    assert.deepEqual([calls,summaries],[[],[]]);
  });

  await t.test('PG meta keeps sender and service boundaries for primary and supplemental errors',async()=>{
    await reset();
    const rows=[
      {source_ip:'192.0.2.11',service:'alpha'},
      {source_ip:'192.0.2.12',service:'alpha'},
      {source_ip:'192.0.2.11',service:'beta'},
      {source_ip:'192.0.2.11',service:'alpha',host:null},
      {source_ip:'192.0.2.11',service:'alpha',connector_id:randomUUID()},
      {source_ip:'192.0.2.11',service:'alpha',program:'peer'},
      {source_ip:'192.0.2.11',service:'alpha'},
    ].map((fields,i)=>({...row(450+i),...fields,scored_at:at(480),
      message:'witness '+i,template_id:randomUUID(),severity:i===6?'error':'warning'}));
    await db('events').insert(rows);
    await db('event_scores').insert(rows.slice(0,6).map((e,i)=>({event_id:e.id,criterion_id:1,score:0.8-i*0.05})));
    let sample:Parameters<LlmAdapter['metaAnalyze']>[0]=[];
    const adapter:LlmAdapter={...llm,async metaAnalyze(events,...args){
      sample=events;
      return llm.metaAnalyze(events,...args);
    }};
    await metaAnalyzeWindow(db,adapter,await addWindow(),{historical:true});
    assert.equal(sample.length,7);
    const labels=rows.map(row=>sample.find(x=>x.message===row.message)?.origin);
    assert.deepEqual(labels,['H1','H2','H3','H4','H5','H1','H1']);
    assert.doesNotMatch(JSON.stringify(sample),/192\.0\.2\.|alpha|beta|originIndex/);
    assert.equal((await db('llm_usage')).length,1);
    assert.equal((await db('event_scores')).length,6);
  });

  await t.test('custom meta prompt keeps the host convention and does not disclose transport fields',async tc=>{
    await reset();
    await db('app_config').insert({key:'meta_system_prompt',value:JSON.stringify('Custom host policy.')});
    invalidateAiConfigCache();
    tc.after(async()=>{
      await db('app_config').where('key','meta_system_prompt').del();
      invalidateAiConfigCache();
    });
    const rows=['192.0.2.11','192.0.2.12'].map((source_ip,i)=>({
      ...row(450+i),source_ip,scored_at:at(480),template_id:randomUUID(),
    }));
    await db('events').insert(rows);
    await db('event_scores').insert(rows.map(e=>({event_id:e.id,criterion_id:1,score:0.6})));
    const adapter:LlmAdapter={...llm,async metaAnalyze(events,...args){
      assert.equal(args[3]?.systemPrompt,'Custom host policy.');
      assert.deepEqual(events.map(x=>x.origin),['H1','H1']);
      assert.doesNotMatch(JSON.stringify(events),/192\.0\.2\.|originIndex/);
      return llm.metaAnalyze(events,...args);
    }};
    await metaAnalyzeWindow(db,adapter,await addWindow(),{historical:true});
    assert.equal(summaries.length,1);
  });

  for (const variant of ['same service','two services','ACK tail','mismatched service','O2 disabled']) {
    await t.test('ES zero-error sampling across midnight: '+variant,async tc=>{
      await reset();
      const id=randomUUID(), repeated=randomUUID();
      const stamp=(seconds:number)=>new Date(Date.UTC(2026,11,20,23,59,seconds)).toISOString();
      await db('windows').insert({id,system_id:ext,from_ts:stamp(0),to_ts:stamp(300),trigger:'time'});
      if (variant==='O2 disabled') await db('app_config').insert({key:'token_optimization',
        value:JSON.stringify({filter_zero_score_meta_events:false})});
      tc.after(async()=>{await db('app_config').where('key','token_optimization').del()});
      const hits=[50,55,75,100,101,102,103].map((time,i)=>({
        _index:'test',_id:'case-'+i,_source:{
          '@timestamp':stamp(time),host:{name:'node'},process:{name:'worker'},
          service:{name:((i===1||i===4)&&variant==='two services')||(i===2&&variant==='mismatched service')?'peer':'main'},
          log:{level:i<3?'error':'info'},message:i>=3?'primary '+i:i===1?'intermediate':'repeat',
        },
      }));
      tc.mock.method(EsEventSource.prototype as any,'getClient',async()=>({
        search:async()=>({hits:{hits}}),count:async()=>({count:hits.length}),
      }));
      await db('es_event_metadata').insert(hits.map((hit,i)=>({system_id:ext,es_event_id:hit._id,
        event_timestamp:hit._source['@timestamp'],scored_at:stamp(301),
        acknowledged_at:i===2 && variant==='ACK tail'?stamp(302):null,
        template_id:i===0||i===2?repeated:randomUUID()})));
      await db('event_scores').insert(hits.slice(3).map(hit=>({event_id:hit._id,criterion_id:1,score:.25})));
      let sample:Parameters<LlmAdapter['metaAnalyze']>[0]=[];
      const adapter:LlmAdapter={...llm,async metaAnalyze(rows,...args){
        sample=rows;
        return llm.metaAnalyze(rows,...args);
      }};
      await metaAnalyzeWindow(db,adapter,id,{historical:true});
      assert.equal(sample.filter(e=>e.message.startsWith('primary ')).length,4);
      if (variant==='two services') {
        const byMessage=(message:string)=>sample.find(e=>e.message===message)?.origin;
        assert.notEqual(byMessage('primary 3'),byMessage('primary 4'));
        assert.equal(byMessage('primary 4'),byMessage('intermediate'));
        assert.equal(byMessage('primary 3'),byMessage('repeat'));
        assert.notEqual(byMessage('primary 3'),byMessage('intermediate'));
      }
      const observed=sample.filter(e=>e.severity==='error');
      if (variant==='ACK tail'||variant==='mismatched service') assert.deepEqual(observed.map(e=>e.message),['intermediate']);
      else if (variant==='O2 disabled') {
        assert.equal(observed.length,2);
        assert.equal(observed[0].lastTimestamp,undefined);
      } else {
        assert.equal(observed.length,variant==='two services'?2:1);
        if (observed.length===2) assert.notEqual(observed[0].origin,observed[1].origin);
        const first=observed[0];
        assert.deepEqual([first.message,first.timestamp,first.lastTimestamp,first.occurrenceCount],
          ['repeat',stamp(50),stamp(75),2]);
      }
      assert.equal((await db('llm_usage')).length,1);
      assert.equal((await db('event_scores')).length,4);
    });
  }

  await t.test('ES uses its local marker and removes no metadata after a rule is deleted',async tc=>{
    await reset();
    const source={'@timestamp':at(450),host:{name:'node'},process:{name:'worker'},message:msg,log:{level:'critical'}};
    const hits=[{_index:'shared-1',_id:'synthetic::id',_source:source}];
    tc.mock.method(EsEventSource.prototype as any,'getClient',async()=>({
      search:async()=>({hits:{hits}}),count:async()=>({count:hits.length}),
    }));
    await db('normal_behavior_templates').insert({...rule,system_id:ext});
    assert.equal((await score(ext)).errors,0);
    const before=await db('es_event_metadata').first();
    assert.deepEqual(await marks().pluck('event_id'),[before.es_event_id]);
    await db('normal_behavior_templates').del();
    assert.equal((await score(ext)).scored,0);
    const w=await addWindow(ext);
    assert.deepEqual(await summarize(w),{active:0,unassessed:1});
    await empty(w);
    assert.deepEqual([calls,summaries],[[],[]]);
    assert.deepEqual(await db('es_event_metadata').first(),before);
    assert.equal((await db('events')).length,0);
    source['@timestamp']=at(451);
    const reopened=await addWindow(ext);
    await assert.rejects(summarize(reopened),/Inconsistent ES assessment identity/);
    // date_nanos distinguishes documents which PG timestamptz rounds to
    // the same instant. Include the ES timestamp literal in the digest.
    source['@timestamp']=at(450).replace('Z','001Z');
    await assert.rejects(summarize(reopened),/Inconsistent ES assessment identity/);
    source['@timestamp']=at(450);
    const marker=await marks().first();
    assert.match(marker.reason_codes[3],/^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(marker).includes('shared-1'));
    assert.ok(!JSON.stringify(marker).includes(msg));
    hits[0]._index='shared-2';
    await assert.rejects(summarize(reopened),/Inconsistent ES assessment identity/);
    hits[0]._index='shared-1';
    source.message='Another incident';
    await assert.rejects(summarize(reopened),/Inconsistent ES assessment identity/);
    source.message=msg;
    assert.deepEqual([calls,summaries],[[],[]]);
    await db('es_event_metadata').update({scored_at:null});
    assert.equal((await score(ext)).scored,1);
    assert.equal(calls.length,1);
    assert.deepEqual(await summarize(reopened),{active:1});
    // ES date mapping may supply epoch millis. Older measured rows never
    // require a new PostgreSQL cast just to read their metadata.
    source['@timestamp']=String(Date.parse(at(450)));
    const existing = new EsEventSource(ext,randomUUID(),{index_pattern:'stub'},db);
    const legacy = await existing.getEventsInTimeRange(ext,from,to);
    assert.equal(legacy.length,1);
    assert.equal(legacy[0].normal_skipped,undefined);
  });
});
