import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import { CRITERIA } from '../../types/index.js';
import { estimateCost } from '../llm/pricing.js';
import { invalidateAiConfigCache } from '../llm/aiConfig.js';
import { OpenAiAdapter } from '../llm/adapter.js';
import { metaAnalyzeWindow } from './metaAnalyze.js';

test('scheduled recurrence closes on two verified systemd cycles with a matching summary witness', async t=>{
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
    CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time');
    INSERT INTO windows(id,system_id,from_ts,to_ts)
      SELECT n::text,'a',date_trunc('hour',now()) - interval '1 hour' + n * interval '5 minutes',
        date_trunc('hour',now()) - interval '1 hour' + (n+1) * interval '5 minutes' FROM generate_series(1,4) n;
    CREATE TABLE events(id text PRIMARY KEY,system_id text,timestamp timestamptz,message text,severity text,template_id text,
      acknowledged_at timestamptz,scored_at timestamptz,host text,program text,service text,source_ip text,log_source_id text,
      raw jsonb, connector_id text);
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
      ADD COLUMN resolution_evidence text, ADD COLUMN original_severity text;
    INSERT INTO meta_results(id,window_id,summary,findings) VALUES('m1','1','Worker failure','[]');
    INSERT INTO findings(id,system_id,status,severity,consecutive_misses,criterion_slug,text,created_at,last_seen_at,
      meta_result_id,key_event_ids)
      VALUES ('f','a','open','medium',0,'operational_risk',
        'Recurring: jobs@night.service failed to start. (previously resolved yesterday)',(SELECT to_ts FROM windows WHERE id='1'),(SELECT to_ts FROM windows WHERE id='1'),
        'm1','["p1","p2","p3"]');
    INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
    SELECT v.id,'a',w.from_ts+v.seconds*interval '1 second',now(),v.message,
      CASE WHEN w.id='1' THEN 'error' ELSE 'info' END, v.kind,'runner','systemd','192.0.2.11','local'
    FROM windows w JOIN (VALUES
        ('1','p1',30,'u1','jobs@night.service: Main process exited, code=exited, status=1/FAILURE'),
        ('1','p2',30,'u2','jobs@night.service: Failed with result ''exit-code''.'),
        ('1','p3',30,'u3','Failed to start jobs@night.service - Run jobs.'),
        ('2','e1',35,'starting','Starting jobs@night.service - Run jobs...'),
        ('2','e2',38,'done','Finished jobs@night.service - Run jobs.'),
        ('2','e3',38,'stop','jobs@night.service: Deactivated successfully.'),
        ('2','e4',155,'starting','Starting jobs@night.service - Run jobs...'),
        ('2','e5',157,'done','Finished jobs@night.service - Run jobs.'),
        ('2','e6',157,'stop','jobs@night.service: Deactivated successfully.')
    ) AS v(win,id,seconds,kind,message) ON w.id=v.win;
    INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('e1',6,0.1),('e4',6,0.1);
  `);
  let requests=0;
  let promptMessages:string[]=[];
  let promptRows:any[]=[];
  let active=false, cite=true, proposal=false;
  let citeStartOnly=false;
  let newClaims:string[][]=[];
  const claimText='Recurring: jobs@night.service failed to start. (previously resolved yesterday)';
  let activityMarker='Finished jobs@night.service';
  let explanation='Finished after a previous failure.';
  let refreshWhileAnalyzing=false;
  let lateEvidence='';
  const llm={async metaAnalyze(events:any[]){
    requests++;
    promptMessages=events.map(e=>e.message);
    promptRows=events;
    if(refreshWhileAnalyzing) await pg.exec("UPDATE findings SET last_seen_at=last_seen_at+interval '1 second'");
    if(lateEvidence)await pg.exec(lateEvidence);
    const witness=events.findIndex(e=>e.message.includes('Finished jobs@night.service')
      || e.message.includes('Finished apdeploy2-cd.service') || e.message.includes("omfwd' resumed"))+1;
    assert.ok(witness>0);
    return {result:{
      meta_scores:Object.fromEntries(CRITERIA.map(c=>[c.slug,0.1])),summary:'Two runs completed.',
      findings:newClaims.map(markers=>({text:claimText,criterion:'operational_risk',severity:'critical',
        event_refs:markers.map(marker=>{
          const ref=events.findIndex(e=>e.message.includes(marker))+1;
          assert.ok(ref>0,marker);
          return ref;
        })})),
      findingsFlat:[],key_event_refs:citeStartOnly?[events.findIndex(e=>e.message.startsWith('Starting '))+1]:cite?[witness]:[],
      resolvedFindingIndices:proposal?[0]:[],resolvedFindings:proposal?[
        {index:0,event_refs:[witness],evidence:explanation}]:[],
      stillActiveFindingIndices:active?[0]:[],activeEvidence:active?[{index:0,event_refs:[events.findIndex(e=>e.message.includes(activityMarker))+1]}]:[],
    },usage:{model:'',token_input:5,token_output:3,request_count:1}};
  }} as any;
  const resetTables=['events','event_scores','findings','windows','meta_results','effective_scores','llm_usage','app_config'];
  for (const table of resetTables) await pg.exec(`CREATE TEMP TABLE saved_${table} AS SELECT * FROM ${table}`);
  const run=async (change='',historical=false)=>{
    for(const table of resetTables) await pg.exec(`TRUNCATE ${table}; INSERT INTO ${table} SELECT * FROM saved_${table}`);
    if(change)await pg.exec(change);
    await metaAnalyzeWindow(db,llm,'2',{historical});
    return await db('findings').where('id','f').first();
  };
  await t.test('a truncated meta response is charged once and cannot publish or resolve findings',async tc=>{
    await pg.exec(`INSERT INTO app_config(key,value) VALUES
      ('openai_model','"gpt-6-luna"'),('openai_api_key','"test"'),('openai_base_url','"https://new.invalid/v1"')`);
    invalidateAiConfigCache();
    tc.after(()=>invalidateAiConfigCache());
    const adapter=new OpenAiAdapter({apiKey:'test',baseUrl:'https://old.invalid/v1',model:'stale'});
    const sent:{url:string;model:string}[]=[];
    tc.mock.method(globalThis,'fetch',async (url:string,options:RequestInit)=>{
      sent.push({url:String(url),model:JSON.parse(String(options.body)).model});
      return new Response(JSON.stringify({
        choices:[{finish_reason:'length',message:{content:'{}'}}],
        usage:{prompt_tokens:1000,completion_tokens:100,prompt_tokens_details:{cached_tokens:100}},
      }));
    });
    const before=await db('findings').where('id','f').first();
    await assert.rejects(metaAnalyzeWindow(db,adapter,'2'));
    assert.deepEqual(await db('findings').where('id','f').first(),before);
    assert.equal(await db('meta_results').where('window_id','2').first(),undefined);
    const rows=await db('llm_usage').select('*');
    assert.equal(rows.length,1);
    assert.equal(rows[0].model,'gpt-6-luna');
    assert.equal(rows[0].request_count,1);
    assert.equal(rows[0].token_input,1000);
    assert.equal(rows[0].token_output,100);
    assert.equal(Number(rows[0].cost_estimate),estimateCost(1000,100,'gpt-6-luna',100,true));
    assert.deepEqual(sent,[{url:'https://new.invalid/v1/chat/completions',model:'gpt-6-luna'}]);
    assert.equal(rows[0].run_type,'meta');
    assert.equal(rows[0].window_id,'2');
    assert.equal(rows[0].system_id,'a');
  });
  // metaAnalyzeWindow uses transactions. Restore the same two windows before
  // each independent case using a fixture snapshot outside the transaction.
  const result=await run();
  assert.equal(result.status,'resolved');
  const stored=JSON.parse(result.resolution_evidence);
  assert.deepEqual(stored.event_ids,['e2']);
  assert.deepEqual(stored.corroborating_event_ids,['e5']);
  assert.equal(requests,1);
  // The two runs already represent three templates (start, finish, stop).
  // Only start has a positive score. Finish is an allowed recovery witness.
  const sixTemplates=`
    INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
    SELECT v.id,'a',from_ts+interval '180 seconds',now(),v.msg,v.severity,v.id,'runner','kernel','192.0.2.11','local'
    FROM windows CROSS JOIN (VALUES
      ('rare','Kernel panic - not syncing: Fatal exception','critical'),
      ('other','routine message','info'), ('last','routine status','notice')
    ) AS v(id,msg,severity) WHERE windows.id='2';`;
  const promptFor=async(change:string)=>{
    const before=requests;
    await run(sixTemplates+change);
    assert.equal(requests,before+1);
    return promptMessages;
  };
  await t.test('O2 counts active representatives only, even with more than five underlying events',async()=>{
    const rows=await promptFor("UPDATE events SET acknowledged_at=now() WHERE id='last'");
    assert.equal(rows.length,6);
    assert.ok(rows.some(m=>m.includes('Kernel panic')));
    assert.ok(rows.some(m=>m.startsWith('[ACK]')));
  });
  await t.test('a zero-score completion can request recovery analysis but cannot trigger O2',async()=>{
    const rows=await promptFor('DELETE FROM event_scores');
    assert.equal(rows.length,6);
    assert.ok(rows.some(m=>m.includes('Kernel panic')));
    // A legacy ACK can still have a stored score. The other copy of the
    // starting template remains active with zero, making six active plus ACK.
    const stale=await promptFor(`
      UPDATE events SET acknowledged_at=now() WHERE id='e1';
      DELETE FROM event_scores WHERE event_id='e4';`);
    assert.equal(stale.length,7);
    assert.ok(stale.some(m=>m.includes('Kernel panic')));
    // No matching finding means O1 still skips the automatic zero window.
    const before=requests;
    await run(sixTemplates+'DELETE FROM event_scores; DELETE FROM findings;');
    assert.equal(requests,before);
    assert.ok(await db('meta_results').where('window_id','2').first());
  });
  await t.test('O2 keeps the positive, zero-score recovery and rare critical witness in that order',async()=>{
    const rows=await promptFor('');
    assert.equal(rows.length,3);
    assert.ok(rows[0].includes('Starting jobs@night.service'));
    assert.ok(rows[1].includes('Finished jobs@night.service'));
    assert.ok(rows[2].includes('Kernel panic'));
    const disabled=await promptFor(`INSERT INTO app_config VALUES ('token_optimization','{"filter_zero_score_meta_events":false}')`);
    assert.equal(disabled.length,6);
  });
  const packets=`
    INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
    SELECT 'rx'||n,'a',from_ts+n*interval '1 second',now(),
      '['||n||']: Ignore received packet due to error=-7 (rxSNR=-'||n||')','error','radio'||n,
      'one-host','RadioIf','192.0.2.201','journal-a'
      FROM windows CROSS JOIN generate_series(1,6) n WHERE windows.id='2';`;
  const samples=()=>promptRows.filter(r=>r.message.includes('error=-7'));
  await t.test('O2 samples real radio failures separately across senders, without projecting a new score or count',async()=>{
    for (const separate of ["log_source_id='journal-b'","source_ip='192.0.2.202'","connector_id='forwarder-b'","host='two-host'","service='other-service'"]) {
      await promptFor(packets+"UPDATE events SET "+separate+" WHERE id='rx2'");
      const rows=samples();
      assert.equal(rows.length,2,separate);
      assert.ok(rows.every(r=>/^H\d+$/.test(r.origin)));
      assert.equal(new Set(rows.map(r=>r.origin)).size,2,separate);
      assert.ok(rows.every(r=>r.occurrenceCount===1 && r.severity==='error'
        && CRITERIA.every(c=>r.scores[c.slug]===0)));
      assert.ok(rows.some(r=>r.message.startsWith('[2]: ')));
      assert.ok(rows.some(r=>r.message.startsWith('[6]: ')));
      assert.doesNotMatch(JSON.stringify(rows),/journal-|forwarder-|192\.0\.2\.|one-host|two-host|other-service/);
      assert.equal((await db('event_scores').whereLike('event_id','rx%')).length,0);
      assert.equal((await db('llm_usage').where('window_id','2')).length,1);
      assert.equal((await db('findings').where('id','f').first()).status,'resolved');
    }
  });
  await t.test('O2 supplemental rows leave existing labels intact and do not inherit an ambiguous host',async()=>{
    const shared = `UPDATE events SET host='one-host',log_source_id=id WHERE id IN ('other','last');
      INSERT INTO event_scores(event_id,criterion_id,score) SELECT id,1,.2 FROM events WHERE id IN ('other','last');`;
    for (const host of ["'one-host'",'NULL']) {
      const primary=shared+`UPDATE events SET host=${host} WHERE id IN ('other','last')`;
      const labels=()=>promptRows.filter(r=>r.message.startsWith('routine ')).map(r=>r.origin);
      await promptFor(primary);
      const before=labels();
      await promptFor(packets+primary);
      const existing=labels();
      assert.equal(existing.length,2);
      // Distinct log_source_id values remain distinct even without hostnames.
      // An extra zero-score witness must never renumber the primary rows.
      assert.deepEqual(existing,before);
      assert.notEqual(existing[0],existing[1]);
      assert.equal(samples().length,1);
      assert.ok([...existing,samples()[0].origin].every(x=>/^H\d+$/.test(x)));
      assert.ok(!existing.includes(samples()[0].origin));
    }
  });
  await t.test('O2 excludes acknowledged, normal, previously skipped, foreign and out-of-window errors',async()=>{
    await promptFor(packets+`
      UPDATE events SET acknowledged_at=now() WHERE id='rx6';
      INSERT INTO normal_behavior_templates(id,enabled,pattern_regex,program_pattern)
        VALUES('mask',true,'rxSNR=-5','^RadioIf$');
      INSERT INTO event_scores(event_id,criterion_id,score,score_type,reason_codes,created_at)
        SELECT id,1,0,'normal_skip_v1',jsonb_build_array('pg',system_id,extract(epoch FROM timestamp)),scored_at
        FROM events WHERE id='rx4';
      UPDATE events SET system_id='other' WHERE id='rx3';
      UPDATE events SET timestamp=(SELECT to_ts FROM windows WHERE id='2') WHERE id='rx2';`);
    await db('normal_behavior_templates').where('id','mask').delete();
    assert.deepEqual(samples().map(r=>r.message),['[1]: Ignore received packet due to error=-7 (rxSNR=-1)']);
    await promptFor(packets+`INSERT INTO app_config VALUES ('token_optimization',
      '{"severity_filter_enabled":true,"severity_skip_levels":["error"]}')`);
    assert.equal(samples().length,0);
  });
  await t.test('O2 bounds extra examples and preserves every positive and the recovery witness',async()=>{
    const rows=await promptFor(packets+`
      UPDATE events SET log_source_id=id WHERE id LIKE 'rx%';
      INSERT INTO event_scores(event_id,criterion_id,score)
        SELECT id,1,.2 FROM events WHERE id IN ('other','last');`);
    assert.equal(rows.length,7);
    assert.equal(samples().length,2);
    assert.ok(rows.some(m=>m.includes('Kernel panic')));
    for (const msg of ['Starting jobs@night','Finished jobs@night','routine message','routine status'])
      assert.ok(rows.some(m=>m.includes(msg)),msg);
  });
  await t.test('stored mixed references need a confirmed earlier episode and a separate pair of completed runs',async()=>{
    // The prior report predates filtering of early successes from failure IDs.
    const mixed = `
      UPDATE windows SET id='20000000-0000-4000-8000-000000000001' WHERE id='1';
      UPDATE meta_results SET window_id='20000000-0000-4000-8000-000000000001' WHERE id='m1';
      INSERT INTO windows(id,system_id,from_ts,to_ts)
        SELECT 'failed','a',from_ts-interval '10 minutes',from_ts-interval '5 minutes' FROM windows WHERE id LIKE '2000%'
        UNION ALL SELECT 'restored','a',from_ts-interval '5 minutes',from_ts FROM windows WHERE id LIKE '2000%';
      INSERT INTO meta_results(id,window_id) VALUES ('mf','failed'),('mr','restored');
      UPDATE events SET id='10000000-0000-4000-8000-00000000000'||right(id,1) WHERE id LIKE 'p%';
      INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
        SELECT '30000000-0000-4000-8000-00000000000'||right(id,1),system_id,timestamp-interval '10 minutes',scored_at,
          message,severity,template_id,host,program,source_ip,log_source_id FROM events WHERE id LIKE '1000%';
      INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
        SELECT '40000000-0000-4000-8000-00000000000'||n,system_id,timestamp-delta*interval '1 second',scored_at,
          message,severity,template_id,host,program,source_ip,log_source_id FROM events
          CROSS JOIN (VALUES (1,620),(2,330),(3,320)) v(n,delta) WHERE id='e2';
      UPDATE findings SET occurrence_count=1,text='jobs@night.service failed to start with an exit code.',
        key_event_ids=(SELECT jsonb_agg(id) FROM events WHERE id LIKE '1000%' OR id='40000000-0000-4000-8000-000000000002');
      INSERT INTO findings(id,system_id,status,criterion_slug,text,meta_result_id,resolved_by_meta_id,
        resolved_at,key_event_ids,resolution_evidence)
        SELECT '50000000-0000-4000-8000-000000000001','a','resolved','operational_risk',
          'jobs@night.service exited.', 'mf','mr',to_ts-interval '1 second',
          (SELECT jsonb_agg(id) FROM events WHERE id LIKE '3000%'),
          '{"event_ids":["40000000-0000-4000-8000-000000000001"]}' FROM windows WHERE id='restored';
    `;
    const verified=await run(mixed);
    assert.equal(verified.status,'resolved');
    assert.equal(verified.key_event_ids.length,4);
    const link=JSON.parse(verified.resolution_evidence);
    assert.equal(link.prior_finding_id,'50000000-0000-4000-8000-000000000001');
    assert.deepEqual(link.event_ids,['e2']);
    assert.deepEqual(link.corroborating_event_ids,['e5']);
    for (const change of [
      "DELETE FROM findings WHERE status='resolved'",
      "UPDATE findings SET severity='high' WHERE id='f'",
      "UPDATE findings SET occurrence_count=2 WHERE id='f'",
      "UPDATE events SET source_ip='192.0.2.20' WHERE id LIKE '3000%'",
      "UPDATE events SET timestamp=timestamp+interval '15 seconds' WHERE id='40000000-0000-4000-8000-000000000003'",
      "UPDATE events SET acknowledged_at=now() WHERE id='40000000-0000-4000-8000-000000000003'",
      "UPDATE events SET message=replace(message,'Run jobs','Other task') WHERE id='e5'",
      "DELETE FROM events WHERE id='e6'",
    ]) assert.equal((await run(mixed+change)).status,'open',change);
  });
  assert.equal((await run('',true)).status,'open');
  await t.test('contradictory activity cannot refresh a failure from a success, sudo log or another unit',async()=>{
    active=true;
    const before=(await db('saved_findings').where('id','f').first()).last_seen_at;
    const unchanged=async(change='')=>{
      const row=await run(change);
      assert.equal(row.status,'open');
      assert.deepEqual(row.last_seen_at,before);
      assert.equal(row.consecutive_misses,0);
    };
    // The model called a successful completion evidence of an active failure.
    // Keep the conflict veto on automatic resolution but never stamp it seen.
    await unchanged();
    const extra=(program:string,message:string)=>`
      INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
      SELECT 'x','a',from_ts+interval '180 seconds',now(),'${message}','error','other','runner','${program}','192.0.2.11','local'
      FROM windows WHERE id='2';
      INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('x',6,0.65);`;
    activityMarker='COMMAND=';
    await unchanged(extra('sudo','ops : COMMAND=/usr/bin/systemctl status jobs@night.service'));
    activityMarker='Failed to start';
    await unchanged(extra('systemd','Failed to start other.service - Run jobs.'));
    await unchanged(extra('systemd','Failed to start jobs@night.service - Dry run.'));
    await unchanged(extra('sudo','Failed to start jobs@night.service - Run jobs.'));
    const incident=extra('systemd','Failed to start jobs@night.service - Run jobs.');
    for(const change of ["host='different'","source_ip='192.0.2.12'","log_source_id='foreign'"]){
      await unchanged(incident+" UPDATE events SET "+change+" WHERE id='x'");
    }
    await unchanged(incident+" UPDATE events SET acknowledged_at=now() WHERE id IN ('p1','p2','p3')");
    const verified=await run(incident);
    assert.equal(verified.status,'open');
    assert.ok(new Date(verified.last_seen_at)>new Date(before));
    active=false;
  });
  await t.test('a new failure claim citing only success cannot renew or escalate the previous failure',async()=>{
    try {
      const before=await db('saved_findings').where('id','f').first();
      for(const markers of [['Finished'],['Deactivated successfully'],['Finished','Deactivated successfully']]){
        newClaims=[markers];
        const row=await run();
        assert.equal(row.status,'open'); // conflicting model claim still vetoes automatic closure
        assert.equal(row.severity,before.severity);
        assert.deepEqual(row.last_seen_at,before.last_seen_at);
        assert.equal(row.occurrence_count,before.occurrence_count);
        assert.deepEqual((await db('meta_results').where('window_id','2').first()).findings,[]);
      }
    } finally { newClaims=[]; }
  });
  await t.test('new unit claims are scoped by the original manager even with identical text',async()=>{
    const before=(await db('saved_findings').where('id','f').first()).last_seen_at;
    const failed=`
      UPDATE findings SET occurrence_count=1;
      INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
      SELECT 'x','a',timestamp+interval '10 seconds',now(),'Failed to start jobs@night.service - Run jobs.',
        'error','new','runner','systemd','192.0.2.11','local' FROM events WHERE id='e5';
      INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('x',6,0.65);`;
    const fresh=()=>db('findings').whereNot('id','f');
    try {
      newClaims=[['Failed to start']];
      const row=await run(failed);
      assert.equal(row.occurrence_count,2);
      assert.equal(row.severity,'critical');
      assert.equal((await fresh()).length,0);
      for(const change of ["host='foreign'","source_ip='192.0.2.13'","log_source_id='remote'"]) {
        const other=await run(failed+"UPDATE events SET "+change+" WHERE id='x'");
        assert.equal(other.occurrence_count,1);
        assert.equal(other.severity,'medium');
        assert.deepEqual(other.last_seen_at,before);
        assert.deepEqual((await fresh()).map(f=>f.key_event_ids),[['x']]);
      }
      newClaims=[['Failed to start'],['Main process exited']];
      const batch=failed+`
        INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
        SELECT 'y','a',timestamp,now(),'jobs@night.service: Main process exited, code=exited, status=1/FAILURE',
          'error','second','runner','systemd','192.0.2.13','local' FROM events WHERE id='x';
        INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('y',6,0.65);`;
      assert.equal((await run(batch)).occurrence_count,2);
      assert.deepEqual((await fresh()).map(f=>f.key_event_ids),[['y']]);
      assert.equal((await run(batch+"UPDATE events SET source_ip='192.0.2.11' WHERE id='y'")).occurrence_count,2);
      assert.equal((await fresh()).length,0);
      await run(batch+'DELETE FROM findings');
      assert.deepEqual((await fresh()).map(f=>f.key_event_ids).flat().sort(),['x','y']);
      assert.equal((await fresh()).length,2);
      newClaims=[['Main process exited']];
      const exit=batch+"UPDATE events SET message=replace(message,'1/FAILURE','203/EXEC') WHERE id='y';";
      assert.equal((await run(exit)).occurrence_count,1);
      assert.deepEqual((await fresh()).map(f=>f.key_event_ids),[['y']]);
      assert.equal((await run(exit+"UPDATE events SET source_ip='192.0.2.11' WHERE id='y'")).occurrence_count,2);
      assert.equal((await fresh()).length,0);
    } finally { newClaims=[]; }
  });
  const changedTask="UPDATE events SET message=replace(message,'Run jobs','Send reports') WHERE id LIKE 'e%'";
  const mixedFault=`
    INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
      SELECT 'disk',system_id,timestamp,now(),'No space left on device (errno 28)','error','disk',host,'archive',
        source_ip,log_source_id FROM events WHERE id='p1';
    UPDATE findings SET text='Recurring: Disk full when jobs@night.service failed to start.',
      key_event_ids='["p1","p2","p3","disk"]';`;
  await t.test('two automatic cycles must be for the original failed job, without another cause',async()=>{
    assert.equal((await run(changedTask)).status,'open');
    assert.equal((await run(mixedFault)).status,'open');
    const mixedInfo=mixedFault+" UPDATE events SET severity='info' WHERE id='disk';";
    assert.equal((await run(mixedInfo)).status,'open');
    // The contemporaneous exception in the verified scheduled-job fixture
    // is context, not a second incident or proof of a successful execution.
    const companion=mixedInfo+
      "UPDATE events SET message='BlockingIOError',program='worker' WHERE id='disk';"+
      "UPDATE findings SET text='Recurring: jobs@night.service failed to start.';";
    assert.equal((await run(companion)).status,'resolved');
    const tagged=companion+`
      UPDATE events SET message=replace(message,'jobs@night.service','apdeploy2-cd.service');
      UPDATE findings SET text=replace(text,'jobs@night.service','apdeploy2-cd.service');
      UPDATE events SET program='python3',message='AP CD stopped: BlockingIOError' WHERE id='disk';`;
    assert.equal((await run(tagged)).status,'resolved');
    for (const change of ["message='ZZ CD stopped: BlockingIOError'","message='AP XY stopped: BlockingIOError'",
      "message='AP CD stopped: disk full'","program='replay'","timestamp=timestamp+interval '1 second'"]) {
      assert.equal((await run(tagged+" UPDATE events SET "+change+" WHERE id='disk'")).status,'open');
    }
    assert.equal((await run(companion+" UPDATE events SET timestamp=timestamp+interval '1 second' WHERE id='disk'")).status,'open');
  });
  cite=false;
  assert.equal((await run()).status,'open');
  await t.test('a peak chosen by the backend is never an explicit model citation',async()=>{
    const peak="INSERT INTO event_scores VALUES('e2',5,0.1,'event')";
    try {
      for (const startOnly of [false,true]) {
        citeStartOnly=startOnly;
        const row=await run(peak);
        const summary=await db('meta_results').where({window_id:'2'}).first();
        assert.ok(summary.key_event_ids.includes('e2'),'retain the peak in the summary');
        assert.equal(row.status,'open');
      }
    } finally { citeStartOnly=false; }
  });
  proposal=true;
  // The original explanation contains negative language. It only closes
  // through the separate two-run verifier when the summary cites the proof.
  assert.equal((await run()).status,'open');
  cite=true;
  assert.deepEqual(JSON.parse((await run()).resolution_evidence).corroborating_event_ids,['e5']);
  cite=false;
  explanation='systemd reported both runs finished successfully.';
  await t.test('model proposals require the same operation and an operational unit failure',async()=>{
    for (const change of [
      changedTask, mixedFault,
      "UPDATE findings SET criterion_slug='it_security'",
      "UPDATE findings SET text='Unauthorized modification of jobs@night.service'",
      "UPDATE findings SET text='Failed to write an archive'",
      "UPDATE events SET scored_at=NULL WHERE id='p1'",
    ]) {
      const row=await run(change);
      assert.equal(row.status,'open',change);
      assert.equal(row.resolution_evidence,null);
    }
  });
  await t.test('one successful run cannot retire a recurring failure through the model shortcut',async()=>{
    const single="DELETE FROM events WHERE id IN ('e4','e5','e6');";
    const old=explanation;
    try {
      explanation='systemd reported one successful completion.';
      assert.equal((await run(single)).status,'open');
      assert.equal((await run("UPDATE events SET timestamp=(SELECT timestamp FROM events WHERE id='e2') WHERE id='e5'")).status,'open');
      assert.equal((await run("DELETE FROM events WHERE id='e4'")).status,'open');
      assert.equal((await run("UPDATE events SET acknowledged_at=now() WHERE id='e4'")).status,'open');
      assert.equal((await run(single+" UPDATE findings SET text='jobs@night.service failed to start.'")).status,'resolved');
    } finally { explanation=old; }
  });
  await t.test('verified observations, not claims of permanent recovery, are stored with their references',async()=>{
    const saved=explanation;
    try {
      explanation='Both attempts completed. All data is safe and the system is healthy.';
      const once=await run("DELETE FROM events WHERE id IN ('e4','e5','e6'); UPDATE findings SET text='jobs@night.service failed to start.'");
      assert.equal(once.status,'resolved');
      assert.deepEqual(JSON.parse(once.resolution_evidence),{
        verifier:'sender-operation-v1',
        text:'systemd reported a completed run of the same task.',event_ids:['e2'],
      });
      assert.equal((await run("DELETE FROM events WHERE id IN ('e4','e5','e6'); UPDATE findings SET text='jobs@night.service failed to start.',occurrence_count=3")).status,'open');
      const pair=JSON.parse((await run()).resolution_evidence);
      assert.deepEqual(pair.corroborating_event_ids,['e5']);
      assert.deepEqual(pair.event_ids,['e2']);
      assert.doesNotMatch(pair.text,/healthy|safe/);
    } finally {explanation=saved}
  });
  await t.test('later manager failures during a model call veto resolution for this unit only',async()=>{
    try {
      for(const text of ['Start request repeated too quickly.','start operation timed out. Terminating.',
          'A process of this unit has been killed by the OOM killer.']) {
        lateEvidence=`INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
          SELECT 'late',system_id,timestamp+interval '1 second',now(),'jobs@night.service: ${text}',
          'error','late',host,program,source_ip,log_source_id FROM events WHERE id='e5';`;
        assert.equal((await run()).status,'open',text);
        lateEvidence=lateEvidence.replace('jobs@night.service','other.service');
        assert.equal((await run()).status,'resolved',text);
      }
    } finally {lateEvidence=''}
  });
  await t.test('a later nonzero manager exit vetoes a proposed recovery, even inside a sampled group',async()=>{
    const change=(group:string)=>`
      INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
      SELECT 'exit','a',timestamp+interval '1 second',now(),
        'jobs@night.service: Main process exited, code=exited, status=203/EXEC','error','${group}',
        'runner','systemd','192.0.2.11','local' FROM events WHERE id='e5'`;
    for(const group of ['exit','stop']) assert.equal((await run(change(group))).status,'open',group);
    const extra=(sql:string)=>run(change('exit')+'; UPDATE events SET '+sql+" WHERE id='exit'");
    for(const sql of [
      "message=replace(message,'code=exited, status=203/EXEC','code=killed, status=9/KILL')",
      "message=replace(message,'203/EXEC','1')",
      "program='systemd[1]'",
      "program='-',message='systemd[1]: '||message",
      "program=NULL,message='- - systemd[123]: '||message",
      "acknowledged_at=now()",
      "timestamp=(SELECT timestamp FROM events WHERE id='e2')",
    ]) assert.equal((await extra(sql)).status,'open',sql);
    for(const sql of [
      "timestamp=(SELECT timestamp FROM events WHERE id='e1')",
      "program='audit',message='systemd[1]: '||message",
      "program='systemd[1]',host='other'",
      "message=replace(message,'203/EXEC','0/SUCCESS'),severity='info'",
      "message=replace(message,'jobs@night','other-jobs@night')",
      "source_ip='192.0.2.12'", "host='other'", "log_source_id='foreign'",
    ]) assert.equal((await extra(sql)).status,'resolved',sql);
    const repeats=`
      INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
      SELECT 'dup'||n,'a',timestamp,now(),message,severity,template_id,host,program,source_ip,log_source_id
      FROM events CROSS JOIN generate_series(1,28) n WHERE id='e5'`;
    // Five matching rows at or after the first proof. 32 is the bounded
    // inspection budget, the next row means we cannot verify the entire tail.
    assert.equal((await run(repeats)).status,'open');
    assert.equal((await run(repeats+"; DELETE FROM events WHERE id='dup28'")).status,'resolved');
    assert.equal((await run(repeats+"; UPDATE events SET program='audit' WHERE id LIKE 'dup%'")).status,'resolved');
  });
  await t.test('a model cannot resolve an incident using a different emitter or a different named unit',async()=>{
    assert.equal((await run("UPDATE events SET program='sudo' WHERE id IN ('e2','e5')")).status,'open');
    assert.equal((await run("UPDATE events SET program='systemd[1]' WHERE id IN ('e2','e5')")).status,'open');
    assert.equal((await run("UPDATE events SET program='systemd[1]' WHERE id='e4'")).status,'open');
    assert.equal((await run("UPDATE events SET program='sudo' WHERE id IN ('p1','p2','p3')")).status,'open');
    const original=explanation;
    try {
      explanation='systemd reported other.service finished successfully.';
      assert.equal((await run()).status,'open');
    } finally { explanation=original; }
  });
  await t.test('forwarding resumed resolves only the same suspended rsyslog operation',async tc=>{
    const old=explanation;
    const base=`
      UPDATE findings SET text='rsyslog action ''action-4-builtin:omfwd'' suspended.',key_event_ids='["p1"]';
      DELETE FROM events WHERE id NOT IN ('p1','p2','e2');
      DELETE FROM event_scores;
      UPDATE events SET program='rsyslogd',message='action ''action-4-builtin:omfwd'' '
        || (CASE WHEN id='p1' THEN 'suspended' ELSE 'resumed' END) || ' (module ''builtin:omfwd'')'
        WHERE id IN ('p1','e2');
      UPDATE events SET program='archive',message='No space left on device' WHERE id='p2';`;
    try {
      explanation='rsyslog forwarding resumed.';
      const correct=await run(base);
      assert.equal(correct.status,'resolved');
      assert.deepEqual(JSON.parse(correct.resolution_evidence).event_ids,['e2']);
      assert.equal((await run(base+"UPDATE findings SET text='rsyslog forwarding suspended.'")).status,'resolved');
      const coded = base + "UPDATE events SET severity='warning',message=message||', retry 0. There should be messages before this one " +
        "giving the reason for suspension. [v8.2312.0 try https://www.rsyslog.com/e/2007 ]' WHERE id='p1';" +
        "UPDATE events SET message=message||' [v8.2312.0 try https://www.rsyslog.com/e/2359 ]' WHERE id='e2';";
      assert.equal((await run(coded)).status,'resolved');
      assert.equal((await run(coded+"UPDATE events SET raw='{\"syslog_identity\":{\"pid\":42}}' WHERE id='p1'")).status,'resolved');
      for (const change of [
        "UPDATE events SET message=message||' expected' WHERE id='e2'",
        "UPDATE events SET message=message||' (simulated)' WHERE id='p1'",
        "UPDATE events SET message=message||'; discarding messages' WHERE id='e2'",
        "UPDATE events SET message=message||'; audit data lost' WHERE id='p1'",
      ]) assert.equal((await run(base+change)).status,'open',change);
      for (const change of [
        "UPDATE events SET message=replace(message,'2007','2359') WHERE id='p1'",
        "UPDATE events SET message=replace(message,'2359','2007') WHERE id='e2'",
        "UPDATE events SET message=replace(message,'retry 0','retry 1') WHERE id='p1'",
        "UPDATE events SET connector_id=id",
        "UPDATE events SET raw=jsonb_build_object('syslog_identity',jsonb_build_object('pid',CASE WHEN id='e2' THEN 77 ELSE 88 END))",
        "UPDATE findings SET text=text||' Queue full, records discarded.'",
        "UPDATE findings SET criterion_slug='compliance_audit'",
      ]) assert.equal((await run(coded+change)).status,'open',change);
      for(const change of [
        "UPDATE findings SET criterion_slug='it_security'",
        "UPDATE findings SET text=replace(text,'action-4','action-5')",
        "UPDATE findings SET text='rsyslog action-5-builtin:omfwd suspended.'",
        "UPDATE findings SET text='rsyslog action-4-builtin:omfwd suspended.',key_event_ids='[\"p1\",\"p2\"]'",
        "UPDATE findings SET text='Disk full and rsyslog interruption',key_event_ids='[\"p1\",\"p2\"]'",
        "UPDATE findings SET text='Unauthorized archive access'",
        "UPDATE events SET program='sudo' WHERE id='p1'",
        "UPDATE events SET program='sudo' WHERE id='e2'",
        "UPDATE events SET source_ip='192.0.2.12' WHERE id='e2'",
        "UPDATE events SET scored_at=NULL WHERE id='p1'",
        "UPDATE events SET message=replace(message,'action-4','action-5') WHERE id='e2'",
      ]) assert.equal((await run(base+change)).status,'open',change);
      try {
        lateEvidence=`INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id)
          SELECT 'late',system_id,timestamp+interval '1 microsecond',now(),replace(message,' resumed ',' suspended '),
          'error','late',host,program,source_ip,log_source_id FROM events WHERE id='e2'`;
        assert.equal((await run(base)).status,'open');
        assert.equal((await run(base+"UPDATE events SET program='rsyslogd' WHERE id='p1'")).status,'open');
        for(const change of ["host='another'","source_ip='192.0.2.2'","log_source_id='another'",
          "timestamp=timestamp-interval '1 second'","program='sudo'","message=replace(message,'action-4','action-5')"]) {
          const sql=lateEvidence;
          lateEvidence+='; UPDATE events SET '+change+" WHERE id='late'";
          assert.equal((await run(base)).status,'resolved',change);
          lateEvidence=sql;
        }
      } finally {lateEvidence=''}
      try {
        const later = "INSERT INTO events SELECT 'late',system_id,timestamp+interval '1 microsecond',message,severity," +
          "'later',NULL,now(),host,program,service,source_ip,log_source_id,raw,connector_id FROM events WHERE id='e2';";
        for (const change of [
          "message=replace(message,' resumed ','  suspended ')",
          "message=upper(replace(message,' resumed ',' suspended '))",
          "message='rsyslogd: '||replace(message,' resumed ',' suspended ')",
          "program='rsyslogd[11]',message=replace(message,' resumed ',' suspended ')",
          "message='omfwd: remote server closed connection'",
          "message='action ''action-4-builtin:omfwd'' disabled',acknowledged_at=now()",
          "message='action ''action-4-builtin:omfwd'' lost connection',scored_at=NULL",
          "message='action ''action-4-builtin:omfwd'' disconnected'",
          "message='action ''action-4-builtin:omfwd'' retrying after 30 seconds'",
          "message='action ''action-4-builtin:omfwd'' queue full, discarding messages'",
          "message=repeat('a',512)||'omfwd'",
          "message=replace(message,' resumed ',' suspended '),timestamp=timestamp-interval '1 microsecond'",
        ]) {
          lateEvidence = later + "UPDATE events SET "+change+" WHERE id='late'";
          assert.equal((await run(coded)).status,'open',change);
        }
        lateEvidence = "UPDATE events SET severity='error' WHERE id='e2'";
        assert.equal((await run(coded)).status,'open');
        const flood = "INSERT INTO events SELECT 'dup'||n,system_id,timestamp,message,severity," +
          "'later',NULL,now(),host,program,service,source_ip,log_source_id,raw,connector_id " +
          "FROM events CROSS JOIN generate_series(1,64) n WHERE id='e2';";
        lateEvidence = flood;
        assert.equal((await run(coded)).status,'open');
        lateEvidence = flood+"DELETE FROM events WHERE id='dup64'";
        assert.equal((await run(coded)).status,'resolved');
      } finally {lateEvidence=''}
      await tc.test('a zero-score resume still reaches the model, without closing an operator-defined Audit issue',async()=>{
        const key='criterion_guide_compliance_audit';
        try {
          for (const custom of [false,true]) {
            await pg.exec("TRUNCATE findings,meta_results,effective_scores,llm_usage,events,event_scores;" +
              "INSERT INTO events SELECT * FROM saved_events;" + coded + "DELETE FROM events WHERE id='p2';" +
              "INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('p1',5,0.3),('p1',6,0.2)");
            if (custom) await db('app_config').insert({key,value:JSON.stringify('Operator-defined audit control')});
            invalidateAiConfigCache();
            let calls=0;
            const adapter={async metaAnalyze(events:{message:string}[]){
              calls++;
              const paused=events[0].message.includes(' suspended ');
              return {result:{
                meta_scores:Object.fromEntries(CRITERIA.map(c=>[c.slug,0.1])),summary:'Forwarder status.',
                findings:paused?[{text:'rsyslog forwarding suspended.',severity:'medium',
                  criterion:'compliance_audit',event_refs:[1]}]:[],
                findingsFlat:[],key_event_refs:[1],stillActiveFindingIndices:[],
                resolvedFindingIndices:paused?[]:[0],resolvedFindings:paused?[]:[
                  {index:0,event_refs:[1],evidence:'rsyslog forwarding resumed.'}],
              },usage:{model:'',token_input:5,token_output:3,request_count:1}};
            }} as any;
            await metaAnalyzeWindow(db,adapter,'1',{historical:false});
            // Align publication with the first window in this past-dated fixture.
            await pg.exec("UPDATE findings SET last_seen_at=(SELECT to_ts FROM windows WHERE id='1')");
            await metaAnalyzeWindow(db,adapter,'2',{historical:false});
            assert.equal(calls,2);
            assert.deepEqual(await db('findings').select('criterion_slug','status'),[custom
              ? {criterion_slug:'compliance_audit',status:'open'} : {criterion_slug:'operational_risk',status:'resolved'}]);
          }
        } finally {
          await db('app_config').where({key}).delete();
          invalidateAiConfigCache();
        }
      });
      explanation="action 'action-3-builtin:omfwd' resumed.";
      assert.equal((await run(base)).status,'open');
    } finally { explanation=old; }
  });
  await t.test('a model proposal can resolve an earlier publication including an acknowledged finding',async()=>{
    for(const status of ['open','acknowledged']) {
      const earlier = await run(`UPDATE findings SET status='${status}',
        last_seen_at=(SELECT to_ts FROM windows WHERE id='2')-interval '1 microsecond'`);
      assert.equal(earlier.status,'resolved');
      assert.deepEqual(JSON.parse(earlier.resolution_evidence),{
        verifier:'sender-operation-v1',
        text:'systemd reported two completed runs of the same task.',event_ids:['e2'],corroborating_event_ids:['e5'],
      });
    }
    refreshWhileAnalyzing=true;
    try { assert.equal((await run()).status,'open'); }
    finally { refreshWhileAnalyzing=false; }
  });
  await t.test('a model proposal cannot retire a publication on or after the window boundary',async()=>{
    const violations:string[]=[];
    for(const status of ['open','acknowledged']) {
      for(const offset of ['0 seconds','1 microsecond','10 minutes']) {
        const stale = await run(`UPDATE findings SET status='${status}',
          last_seen_at=(SELECT to_ts FROM windows WHERE id='2')+interval '${offset}'`);
        if (stale.status!==status || stale.resolved_by_meta_id!==null || stale.resolution_evidence!==null)
          violations.push(`${status} + ${offset} -> ${stale.status}`);
      }
    }
    assert.deepEqual(violations,[]);
  });
  await t.test('model proposals use creation time only for legacy findings missing last_seen_at',async()=>{
    assert.equal((await run('UPDATE findings SET last_seen_at=NULL')).status,'resolved');
    assert.equal((await run("UPDATE findings SET last_seen_at=NULL,created_at=(SELECT to_ts FROM windows WHERE id='2')")).status,'open');
    assert.equal((await run('UPDATE findings SET last_seen_at=NULL,created_at=NULL')).status,'open');
  });
  proposal=false;cite=true;
  assert.equal((await run('UPDATE findings SET last_seen_at=NULL')).status,'open');
  assert.equal((await run("UPDATE findings SET status='acknowledged'")).status,'acknowledged');
  for (const change of [
    "UPDATE events SET source_ip='192.0.2.20' WHERE id='e5'",
    "UPDATE events SET host='another' WHERE id='e3'",
    "UPDATE events SET log_source_id='other' WHERE id='p1'",
    "UPDATE events SET acknowledged_at=now() WHERE id='e4'",
    "UPDATE events SET program='not-systemd' WHERE id='e6'",
    "UPDATE events SET message=replace(message,'night','day') WHERE id='e6'",
    "UPDATE events SET message=replace(message,'1/FAILURE','0/SUCCESS') WHERE id='p1'",
    "UPDATE events SET timestamp=(SELECT timestamp FROM events WHERE id='e1') WHERE id='e4'",
    "DELETE FROM events WHERE id='e3'",
    "UPDATE findings SET text='jobs@night.service failed to start' WHERE id='f'",
    "UPDATE findings SET criterion_slug='it_security' WHERE id='f'",
    "UPDATE findings SET last_seen_at=(SELECT to_ts FROM windows WHERE id='2')",
    "UPDATE windows SET trigger='manual' WHERE id='1'",
    "UPDATE windows SET trigger='manual' WHERE id='2'",
    "INSERT INTO events(id,system_id,timestamp,scored_at,message,severity,template_id,host,program,source_ip,log_source_id) SELECT 'bad','a',timestamp+interval '1 second',now(),'jobs@night.service: Failed with result ''exit-code''.','error','stop','runner','systemd','192.0.2.11','local' FROM events WHERE id='e5'",
  ]) assert.equal((await run(change)).status,'open',change);
});
