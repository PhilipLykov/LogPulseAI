import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { CRITERIA } from '../../types/index.js';
import { metaAnalyzeWindow } from './metaAnalyze.js';
import { computeFingerprint } from './findingDedup.js';

test('ordinary findings require compatible outcomes and an unambiguous reporting source', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text, values).then((res: any) => cb(null, {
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
    CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time');
    INSERT INTO windows(id,system_id,from_ts,to_ts)
      SELECT n::text,'a',date_trunc('hour',now()) - interval '1 hour' + n * interval '5 minutes',
        date_trunc('hour',now()) - interval '1 hour' + (n+1) * interval '5 minutes' FROM generate_series(1,2) n;
    CREATE TABLE events(id uuid PRIMARY KEY,system_id text,timestamp timestamptz,message text,severity text,template_id uuid,
      acknowledged_at timestamptz,scored_at timestamptz,host text,program text,service text,source_ip text,log_source_id text,connector_id uuid);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE es_event_metadata(system_id text,es_event_id text,event_timestamp timestamptz,scored_at timestamptz,acknowledged_at timestamptz);
    CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE meta_results(id text,window_id text,meta_scores jsonb,analysis_confidence real,summary text,
      findings jsonb,recommended_action text,key_event_ids jsonb);
    CREATE TABLE llm_usage(id text,run_type text,model text,system_id text,window_id text,event_count int,token_input int,
      token_output int,request_count int,cost_estimate real);
    CREATE TABLE findings(id text,system_id text,status text,severity text,text text,criterion_slug text,confidence real,
      mitre_techniques jsonb,fingerprint text,occurrence_count int,consecutive_misses int,created_at timestamptz,last_seen_at timestamptz,
      reopen_count int,is_flapping bool,meta_result_id text,key_event_ids jsonb);
    ALTER TABLE findings ADD COLUMN resolved_at timestamptz, ADD COLUMN resolved_by_meta_id text,
      ADD COLUMN resolution_evidence text, ADD COLUMN original_severity text;`);
  await db('app_config').insert({key:'meta_analysis_config',value:{finding_dedup_threshold:0.6}});
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  const sender = {host:'node',source_ip:'192.0.2.1',log_source_id:'local'};
  // Two real, redacted examples from bench/eventFragments.json. Echo each
  // representative verbatim to separate post-processing from model behavior.
  const first = 'Gateway request failed status=499';
  const other = 'Gateway request failed status=503';
  const llm = {async metaAnalyze(events:{message:string}[]) {
    return {result:{
      meta_scores:Object.fromEntries(CRITERIA.map(c=>[c.slug,0.75])),summary:'Gateway errors.',
      findings:events.map((e,i)=>({text:e.message,criterion:'operational_risk',
        severity:e.message===first?'medium':'critical',event_refs:[i+1]})),
      findingsFlat:[],key_event_refs:[1],resolvedFindingIndices:[],resolvedFindings:[],
      stillActiveFindingIndices:[],activeEvidence:[],
    },usage:{model:'',token_input:5,token_output:3,request_count:1}};
  }} as any;

  const run = async (mode:string, second:string, change:Partial<typeof sender>, prior?:object, priorEvent?:object) => {
    await pg.exec('TRUNCATE findings, meta_results, events, event_scores, effective_scores, llm_usage');
    for (const [i,id] of ids.entries()) {
      const message = i ? second : first;
      const win = mode==='batch' || !i ? '1' : '2';
      await db('events').insert({id,system_id:'a',message,severity:message===first?'warning':'error',
        timestamp:db.raw("(SELECT from_ts FROM windows WHERE id=?)+?::int*interval '1 second'",[win,i]),
        scored_at:db.fn.now(),template_id:id,program:'app',...sender,...(i ? change : {})});
      await db('event_scores').insert({event_id:id,score:.8,criterion_id:6});
    }
    await metaAnalyzeWindow(db,llm,'1');
    if (prior) await db('findings').update(prior);
    if (priorEvent) await db('events').where('id',ids[0]).update(priorEvent);
    if (mode==='resolved') await db('findings').update({status:'resolved',resolved_at:db.fn.now()});
    if (mode!=='batch') await metaAnalyzeWindow(db,llm,'2');
    return db('findings').select('text','severity','key_event_ids','occurrence_count','status');
  };
  for (const mode of ['batch','open','resolved']) {
    for (const [reason,message,change] of [
      ['outcome',other,{}], ['host',first,{host:'other'}],
      ['address',first,{source_ip:'192.0.2.2'}], ['source',first,{log_source_id:'alternate'}],
    ] as const) {
      await t.test(mode+' separates a different '+reason, async () => {
        const rows = await run(mode,message,change);
        assert.equal(rows.length,2);
        for (const [i,id] of ids.entries()) {
          const row = rows.find(r=>r.key_event_ids[0]===id);
          assert.deepEqual(row.key_event_ids,[id]);
          assert.equal(row.text,i ? message : first);
          assert.equal(row.occurrence_count,1);
          assert.equal(row.severity,i && message===other ? 'critical' : 'medium');
        }
      });
    }
    await t.test(mode+' retains a confirmed repeat', async () => {
      const rows = await run(mode,first,{});
      assert.equal(rows.length,mode==='resolved'?2:1);
      const current = rows.find(r=>r.status==='open');
      assert.equal(current.occurrence_count,mode==='open'?2:1);
      if (mode==='batch') assert.deepEqual(current.key_event_ids.sort(),ids);
      if (mode==='resolved') assert.ok(current.text.startsWith('Recurring: '+first));
    });
  }
  await t.test('no recurrence by stale fingerprint, absent criterion or incomplete original evidence', async () => {
    for (const prior of [
      {criterion_slug:null}, {key_event_ids:null}, {key_event_ids:JSON.stringify([ids[0],ids[1]])},
      {fingerprint:'media503:v1:protected'},
      {key_event_ids:JSON.stringify(['legacy-identifier'])}, {fingerprint:computeFingerprint(first),text:other},
    ]) {
      const rows = await run('resolved',first,{},prior);
      assert.equal(rows.find(r=>r.status==='open').text,first);
    }
  });
  await t.test('a previous citation must still be scored, active and owned by this system', async () => {
    for (const update of [{acknowledged_at:db.fn.now()}, {scored_at:null}, {system_id:'foreign'},
                          {host:null}, {source_ip:'-'}, {log_source_id:null}]) {
      const rows = await run('open',first,{},undefined,update);
      assert.equal(rows.length,2);
      assert.ok(rows.every(r=>r.occurrence_count===1));
    }
  });
  await t.test('an exact repeat outside prompt history still needs the same emitting service',async()=>{
    for (const program of ['app','other-daemon']) {
      await run('batch',first,{});
      await db('events').where('id',ids[1]).update({program,
        timestamp:db.raw("(SELECT from_ts FROM windows WHERE id='2')+interval '2 seconds'")});
      await db('findings').update({key_event_ids:JSON.stringify([ids[0]]),
        last_seen_at:db.raw("now()-interval '1 day'")});
      await pg.exec(`INSERT INTO findings(id,system_id,status,severity,text,last_seen_at)
        SELECT 'filler-'||n,'a','open','low','unrelated '||n,now() FROM generate_series(1,35) n`);
      await metaAnalyzeWindow(db,llm,'2');
      const matches=await db('findings').where({text:first}).orderBy('occurrence_count','desc');
      assert.equal(matches.length,program==='app'?1:2);
      assert.equal(matches[0].occurrence_count,program==='app'?2:1);
    }
  });
  await t.test('still-active evidence cannot refresh a different host or service',async()=>{
    for(const [host,program,proven] of [['node','app',true],['node','other',false],['alias','app',false]] as const){
      await run('batch',first,{});
      await db('events').where('id',ids[1]).update({host,program,
        timestamp:db.raw("(SELECT from_ts FROM windows WHERE id='2')+interval '1 second'")});
      await db('findings').update({key_event_ids:JSON.stringify([ids[0]]),consecutive_misses:4});
      await metaAnalyzeWindow(db,{async metaAnalyze(events:any[]){
        const answer=await llm.metaAnalyze(events);
        Object.assign(answer.result,{findings:[],stillActiveFindingIndices:[0],activeEvidence:[{index:0,event_refs:[1]}]});
        return answer;
      }} as any,'2');
      assert.equal((await db('findings').first()).consecutive_misses,proven?0:4);
    }
  });

});
