import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { metaAnalyzeWindow, WindowNotReadyError } from './metaAnalyze.js';
import { recalcEffectiveScores } from '../events/recalcScores.js';
import { getDb, closeDb } from '../../db/index.js';
import { CRITERIA } from '../../types/index.js';

test('publish and revalidate full-window operation scope despite a one-item prompt', async t => {
  const pg = new PGlite();
  const db = getDb();
  const mode = process.env.LOGPULSE_SCORE_MODE;
  process.env.LOGPULSE_SCORE_MODE = 'guarded';
  t.after(async () => {
    if (mode === undefined) delete process.env.LOGPULSE_SCORE_MODE;
    else process.env.LOGPULSE_SCORE_MODE = mode;
    await closeDb();
    await pg.close();
  });
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text, values).then((res: any) => cb(null, {
        // pg tags a row-returning CTE by its outer SELECT, not by WITH.
        ...res, command: /^\s*WITH\b/i.test(text) && res.fields?.length
          ? 'SELECT' : text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows,
      }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    INSERT INTO app_config VALUES ('pipeline_config','{"effective_score_meta_weight":0.8}');
    CREATE TABLE monitored_systems(id text PRIMARY KEY, name text, event_source text);
    INSERT INTO monitored_systems VALUES ('a','A','postgresql');
    CREATE TABLE log_sources(id text,system_id text,label text);
    CREATE TABLE normal_behavior_templates(id text,system_id text,enabled boolean,pattern text,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time',created_at timestamptz DEFAULT now());
    CREATE TABLE events(id text PRIMARY KEY,system_id text,timestamp timestamptz,message text,severity text,template_id text,
      acknowledged_at timestamptz,scored_at timestamptz,host text,program text,service text,source_ip text,log_source_id text,facility text,connector_id uuid,received_at timestamptz);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE es_event_metadata(system_id text,es_event_id text,event_timestamp timestamptz,scored_at timestamptz,acknowledged_at timestamptz);
    CREATE TABLE effective_scores(window_id uuid,system_id text,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE meta_results(id text,window_id uuid,meta_scores jsonb,analysis_confidence real,summary text,
      findings jsonb,recommended_action text,key_event_ids jsonb);
    CREATE TABLE llm_usage(id text,run_type text,model text,system_id text,window_id uuid,event_count int,token_input int,
      token_output int,request_count int,cost_estimate real);
    CREATE TABLE findings(id text,system_id text,status text,severity text,text text,criterion_slug text,confidence real,
      mitre_techniques jsonb,fingerprint text,occurrence_count int,consecutive_misses int,created_at timestamptz,last_seen_at timestamptz,
      reopen_count int,is_flapping bool,meta_result_id text,key_event_ids jsonb);
  `);
  const calls: any[] = [];
  const llm = {
    async metaAnalyze(events: any[], description: string, labels: string[], context: any, options?: {sourceScope?:unknown}) {
      calls.push({ events, description, labels, context, scope:options?.sourceScope });
      return {
        result: {
          meta_scores: Object.fromEntries(CRITERIA.map(c => [c.slug, 0.25])),
          summary: 'assessed', findings: [], findingsFlat: [], resolvedFindingIndices: [],
          resolvedFindings: [], stillActiveFindingIndices: [],
        },
        usage: { model: '', token_input: 12, token_output: 3, request_count: 1 },
      };
    },
  } as any;
  const {randomUUID}=await import('node:crypto');
  const {up,down}=await import('../../db/migrations/043_service_impact.js');
  await db.transaction(up);
  const id=randomUUID(),sourceId=randomUUID(),template=randomUUID();
  const start=Date.now()-650000;
  await db('windows').insert({id,system_id:'a',from_ts:new Date(start),to_ts:new Date(start+300000)});
  await db('log_sources').insert({id:sourceId,system_id:'a',label:'Queue metrics'});
  const rows=Array.from({length:10},(_,i)=>({
    id:randomUUID(),system_id:'a',timestamp:new Date(start+15000+i*25000),program:'worker',host:'node',
    message:JSON.stringify({operation:'dispatch',target:'zone',item_id:'part'+i,request_id:'request'+i,outcome:'failed'}),
    scored_at:new Date(),received_at:new Date(start+15000+i*25000),log_source_id:sourceId,template_id:template,severity:'error'
  }));
  await db('events').insert(rows);
  await db('event_scores').insert(rows.map(r=>({event_id:r.id,criterion_id:6,score:.45})));
  // One observation can carry several axes, including a secondary one.
  // Store a separate proof for every eligible axis and verify all of them
  // even when the model sees one representative.
  await db('event_scores').insert(rows.flatMap(r=>[1,2,3,4,5].map(criterion_id=>({
    event_id:r.id,criterion_id,score:.67,
  }))));
  const scores=()=>db('effective_scores').where({window_id:id,criterion_id:6}).first();
  const provider=llm.metaAnalyze;
  llm.metaAnalyze=async(...params:unknown[])=>{
    const r=await provider(...params);
    await db('events').where({id:rows[1].id}).update({host:'elsewhere'});
    return r;
  };
  await assert.rejects(metaAnalyzeWindow(db,llm,id,{maxEvents:1}),WindowNotReadyError);
  assert.equal(await scores(),undefined);
  await db('events').where({id:rows[1].id}).update({host:'node'});
  llm.metaAnalyze=async(...params:unknown[])=>{
    const result=await provider(...params);
    await db('event_scores').where({event_id:rows[9].id,criterion_id:5}).update({score:.2});
    return result;
  };
  await assert.rejects(metaAnalyzeWindow(db,llm,id,{maxEvents:1}),WindowNotReadyError);
  assert.equal(await scores(),undefined);
  await db('event_scores').where({event_id:rows[9].id,criterion_id:5}).update({score:.67});
  llm.metaAnalyze=provider;
  await metaAnalyzeWindow(db,llm,id,{maxEvents:1});
  assert.match(calls.at(-1).description,/10 distinct items/);
  assert.match(calls.at(-1).description,/compliance_audit #1/);
  const axes=()=>db('effective_scores').where({window_id:id}).whereBetween('criterion_id',[1,5]).orderBy('criterion_id');
  const published=await axes();
  assert.equal(published.length,5);
  for(const [i,x] of published.entries()){
    assert.equal(x.impact.axis,i+1);
    assert.equal(x.effective_value,.75);
    assert.equal(x.impact.subjects,10);
    assert.equal(x.impact.failures,10);
  }
  const before=await scores();
  assert.equal(before.impact.floor,.75);
  assert.equal(before.impact.subjects,10);
  assert.equal(before.effective_value,.75);
  assert.equal(before.meta_score,.25);
  assert.equal(before.impact.rate,null);
  assert.equal((await db('effective_scores').where({window_id:id})).length,6);
  await recalcEffectiveScores(db,'a');
  const after=await scores();
  assert.equal(after.impact.fingerprint,before.impact.fingerprint);
  assert.equal(after.effective_value,before.effective_value);
  assert.deepEqual((await axes()).map(r=>r.impact),(published.map(r=>r.impact)));
  // The numeric report-age exception uses PG REAL 0.4 on the anomaly
  // axis. Confirm publication, SQL preselection, withdrawal and Undo.
  const later=randomUUID();
  await db('windows').insert({id:later,system_id:'a',from_ts:new Date(start+300000),to_ts:new Date(start+600000)});
  const health=rows.slice(0,3).map((r,i)=>({...r,id:randomUUID(),timestamp:new Date(start+325000+i*40000),
    message:JSON.stringify({resource:'sensor'+i,report_age_seconds:350+i,allowed_age_seconds:75})}));
  await db('events').insert(health);
  await db('event_scores').insert(health.map(e=>({event_id:e.id,criterion_id:4,score:.4})));
  await metaAnalyzeWindow(db,llm,later,{maxEvents:1});
  const measured=()=>db('effective_scores').where({window_id:later,criterion_id:4}).first();
  assert.equal((await measured()).impact.measurement,'report_age');
  assert.equal(Math.fround((await measured()).effective_value),Math.fround(.65));
  assert.match(calls.at(-1).description,/status reports >=2x/);
  await db('events').where({id:health[0].id}).update({acknowledged_at:new Date()});
  await recalcEffectiveScores(db,'a');
  assert.equal((await measured()).impact,null);
  await db('events').where({id:health[0].id}).update({acknowledged_at:null});
  await recalcEffectiveScores(db,'a');
  assert.equal((await measured()).impact.measurement,'report_age');

  // Adjacent PG windows must pass the exact sender association through the
  // real reader, publication, filtering and pre-dispatch checks.
  await t.test('incremental publication cannot bridge context edits or manual reports',async()=>{
    const original=process.env.LOGPULSE_INCREMENTAL_META;
    process.env.LOGPULSE_INCREMENTAL_META='1';
    try {
      const run=async(i:number, manual=false)=>{
        const w=randomUUID();
        const base=start+900_000+i*300000;
        const event={...rows[0],id:randomUUID(),message:'Dispatch took longer than planned',severity:'notice',
          source_ip:'192.0.2.15',timestamp:new Date(base+60000),received_at:new Date(base+60003)};
        await db('windows').insert({id:w,system_id:'a',from_ts:new Date(base),to_ts:new Date(base+300000),
          trigger:manual?'manual':'time'});
        await db('events').insert(event);
        await db('event_scores').insert({event_id:event.id,criterion_id:2,score:.16});
        let delta;
        await metaAnalyzeWindow(db,{...llm,metaAnalyze:async(...p:any[])=>{
          delta=p[4].metaDelta;
          return provider(...p);
        }} as any,w);
        assert.equal((await db('effective_scores').where({window_id:w})).length,6);
        return delta;
      };
      assert.equal(await run(0),undefined);
      assert.deepEqual(await run(1),{previousCounts:[1],previouslyVisible:1});
      await db('log_sources').where({id:sourceId}).update({label:'Maintenance'});
      assert.equal(await run(2),undefined);
      assert.deepEqual(await run(3),{previousCounts:[1],previouslyVisible:1});
      assert.equal(await run(4,true),undefined);
      assert.equal(await run(5),undefined);
    } finally {
      if (original===undefined) delete process.env.LOGPULSE_INCREMENTAL_META;
      else process.env.LOGPULSE_INCREMENTAL_META=original;
    }
  });
  await db.transaction(down);
  for(const [i,row] of (await axes()).entries())assert.ok(Math.abs(row.effective_value-published[i].impact.base)<.00001);
  assert.ok(Math.abs((await scores()).effective_value-before.impact.base)<.00001);
});
