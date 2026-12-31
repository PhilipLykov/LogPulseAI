import { gatewayExample, sameGateway, verifiedGatewayGroups } from './gatewayGroup.js';
import { groupTemplateEvents } from './dedup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { calculateEffectiveScore, type ScorePolicy } from './systemScore.js';
import { PgEventSource } from '../../services/PgEventSource.js';
import { metaAnalyzeWindow, WindowNotReadyError } from './metaAnalyze.js';
import { recalcEffectiveScores } from '../events/recalcScores.js';
import { registerScoresRoutes } from '../scores/routes.js';
import { registerDashboardRoutes } from '../dashboard/routes.js';
import { getDb, closeDb } from '../../db/index.js';
import { CRITERIA } from '../../types/index.js';
import { invalidatePrivacyFilterCache } from '../llm/llmPrivacyFilter.js';

const near = (actual: number | null, expected: number) =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-6, `${actual} differs from ${expected}`);

test('missing input, measured zero, configured blend and invalid score', () => {
  assert.equal(calculateEffectiveScore(null, null), null);
  assert.equal(calculateEffectiveScore(null, 0.8), 0.8);
  assert.equal(calculateEffectiveScore(0.4, null), 0.4);
  assert.equal(calculateEffectiveScore(0, 0), 0);
  near(calculateEffectiveScore(0.2, 0.8, { wMeta: 0.8 }), 0.32);
  near(calculateEffectiveScore(0.25, 0.8, { wMeta: 0 }), 0.415);
  assert.throws(() => calculateEffectiveScore(0.1, Number.NaN), RangeError);
});

test('guard is scoped by criterion, evidence, severity of the same event and policy', () => {
  const policy: ScorePolicy = { mode: 'guarded', criterion: 'it_security', securityEvidence: 'cisco_port_security' };
  near(calculateEffectiveScore(0.25, 0.8, policy), 0.8);
  near(calculateEffectiveScore(0.25, 0.8), 0.415);
  near(calculateEffectiveScore(0.25, 0.8, { ...policy, mode: 'blend' }), 0.415);
  near(calculateEffectiveScore(0.25, 0.8, { ...policy, criterion: 'anomaly' }), 0.415);
  near(calculateEffectiveScore(0.25, 0.79, policy), 0.412);
  near(calculateEffectiveScore(0.5, 1, {criterion:'operational_risk'}), 0.65);
  near(calculateEffectiveScore(0, Math.fround(0.9)), 0.27);
  near(calculateEffectiveScore(0.5, Math.fround(0.9), {mode:'guarded',criterion:'operational_risk'}), 0.8);
  near(calculateEffectiveScore(0.49, 1, {mode:'guarded',criterion:'operational_risk'}), 0.643);
  near(calculateEffectiveScore(0.6, 1, {mode:'guarded',criterion:'failure_prediction'}), 0.72);
  near(calculateEffectiveScore(0.5, 1, {mode:'guarded',criterion:'anomaly'}), 0.65);
  near(calculateEffectiveScore(1, 0.95), 0.985);
  near(calculateEffectiveScore(0, 1, { mode: 'blend' }), 0.3);
});

// Only the Knex transport is replaced. No network, API key or server.
test('PG window evidence, re-evaluation and dashboard', async t => {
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
    CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text DEFAULT 'time',created_at timestamptz DEFAULT now());
    INSERT INTO windows(id,system_id,from_ts,to_ts)
      SELECT n::text,'a',date_trunc('hour',now()) - interval '1 hour' + n * interval '5 minutes',
        date_trunc('hour',now()) - interval '1 hour' + (n+1) * interval '5 minutes' FROM generate_series(1,4) n;
    CREATE TABLE events(id text PRIMARY KEY,system_id text,timestamp timestamptz,message text,severity text,template_id text,
      acknowledged_at timestamptz,scored_at timestamptz,host text,program text,service text,source_ip text,log_source_id text,facility text,connector_id uuid,received_at timestamptz);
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
    INSERT INTO findings(id,system_id,status,severity,consecutive_misses,text)
      SELECT n::text,'a','open','low',0,'existing' FROM generate_series(1,55) n;
    INSERT INTO events(id,system_id,timestamp,message,scored_at)
      SELECT n::text,'a',w.from_ts + n * interval '1 millisecond',
        CASE WHEN n=501 THEN '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 0011.2233.4455 on port Gi1/2' ELSE 'ordinary' END,
        CASE WHEN n<501 THEN now() END FROM generate_series(1,501) n,windows w WHERE w.id='1';
    INSERT INTO events(id,system_id,timestamp,message,scored_at)
      SELECT 'edge','a',to_ts,'other interval',now() FROM windows WHERE id='1';
    INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('501',1,0.80),('501',2,0.8),('edge',1,1);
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
  const source = new PgEventSource(db);
  const w = await db('windows').where('id', '1').first();
  const evidence = () => source.getWindowEvidence('a', w.from_ts, w.to_ts,
    { limit: 500, excludeAcknowledged: false, filterNormal: true });
  await t.test('a pending 501st row blocks publishing and the first 500 cannot be judged alone', async () => {
    await assert.rejects(metaAnalyzeWindow(db, llm, '1', { maxEvents: 500 }), WindowNotReadyError);
    assert.equal(calls.length, 0);
    assert.equal((await db('meta_results')).length, 0);
    await db('events').where('id', '501').update({ scored_at: db.fn.now() });
    const result = await evidence();
    assert.equal(result.active, 501);
    assert.equal(result.examples.length, 500);
    assert.equal(result.confirmedPortSecurity, true);
    assert.ok(result.examples.some(e => e.id === '501'));
    near(result.maxima.it_security, 0.8);
  });
  await t.test('template rep keeps its strongest event and count, separate from ack and normal exclusions', async () => {
    await pg.exec(`
      UPDATE events SET template_id='group' WHERE id IN ('1','501');
      UPDATE events SET acknowledged_at=now(), scored_at=NULL WHERE id='2';
      UPDATE events SET host='lab', program='agent', scored_at=NULL WHERE id='3';
      INSERT INTO normal_behavior_templates VALUES ('rule','a',true,'ordinary','ordinary','^lab$','^agent$');
    `);
    const stats = await evidence();
    assert.equal(stats.active, 499);
    assert.equal(stats.pending, 0);
    assert.equal(stats.examples.find(r => r.id === '501')?.count, 2);
    await pg.exec(`
      DELETE FROM normal_behavior_templates;
      UPDATE events SET template_id=NULL, acknowledged_at=NULL, scored_at=now() WHERE id IN ('1','501','2','3');
    `);
  });
  await t.test('historical pass has no future context and never mutates live findings', async () => {
    // Only a scoped log row may match a rule. The old 50% keyword test
    // removed an unrelated finding (different resource, no host evidence).
    await pg.exec(`
      UPDATE findings SET text='failed to add arp entry on a different network', last_seen_at=now() WHERE id='1';
      INSERT INTO normal_behavior_templates VALUES ('scoped','a',true,'^failed to add arp entry for IP private-host$',
        '^failed to add arp entry for IP private-host$','^router-other$','^daemon$');
    `);
    await metaAnalyzeWindow(db, llm, '2');
    assert.equal(calls[0].context.openFindings[0]._dbId, '1');
    assert.deepEqual(calls[0].context.openFindings.map((f: any) => f.index),
      calls[0].context.openFindings.map((_: any, i: number) => i));
    assert.equal(JSON.stringify(calls[0].context).includes('private-host'), false);
    await db('normal_behavior_templates').where({id:'scoped'}).del();
    assert.equal((await db('findings').where('status', 'open')).length, 55);
    await metaAnalyzeWindow(db, llm, '1', { maxEvents: 500, historical: true });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].context.openFindings, []);
    assert.deepEqual(calls[1].context.previousSummaries, []);
    assert.match(calls[1].events[0].message, /PSECURE_VIOLATION/);
    assert.equal((await db('findings').where('status', 'open').where('consecutive_misses', 0)).length, 55);
  });
  const value = async (criterion: number) => Number((await db('effective_scores')
    .where({ window_id: '1', criterion_id: criterion }).first()).effective_value);
  await t.test('initial and repeated SQL scores agree, including the Cisco witness and custom weight', async () => {
    near(await value(1), 0.8);
    near(await value(2), 0.36);
    await db('effective_scores').update({ effective_value: 0 });
    await recalcEffectiveScores(db, 'a');
    near(await value(1), 0.8);
    near(await value(2), 0.36);
    assert.equal(await recalcEffectiveScores(db, null), 0);
    process.env.LOGPULSE_SCORE_MODE = 'blend';
    await recalcEffectiveScores(db, 'a');
    near(await value(1), 0.36);
    process.env.LOGPULSE_SCORE_MODE = 'guarded';
    await db('event_scores').where({ event_id: '501', criterion_id: 1 }).update({ score: 0.1 });
    await db('event_scores').insert({ event_id: '500', criterion_id: 1, score: 0.8 });
    assert.equal((await evidence()).confirmedPortSecurity, false);
    await recalcEffectiveScores(db, null);
    near(await value(1), 0.36);
  });
  await t.test('empty interval is not zero, weekly peak is separate from current zero', async () => {
    await metaAnalyzeWindow(db, llm, '3');
    assert.deepEqual((await db('meta_results').where('window_id', '3').first()).meta_scores, {});
    assert.equal((await db('effective_scores').where('window_id', '3')).length, 0);
    await pg.exec("INSERT INTO events(id,system_id,timestamp,message,scored_at) SELECT 'quiet','a',from_ts,'quiet',now() FROM windows WHERE id='4'");
    let dashboard: any;
    await registerDashboardRoutes({
      get(path: string, _: unknown, handler: any) {
        if (path === '/api/v1/dashboard/systems') dashboard = () => handler({}, { send: (v: any) => v[0] });
      }, post() {}, put() {},
    } as any);
    const first = await dashboard();
    assert.equal(first.score_status, 'provisional');
    assert.equal(first.scores.it_security.meta, null);
    await metaAnalyzeWindow(db, llm, '4');
    const card = await dashboard();
    assert.equal(card.score_status, 'ready');
    assert.equal(card.latest_window.id, '4');
    assert.equal(card.scores.it_security.effective, 0);
    // Window 2 has a high event but low context, with no Cisco witness.
    near(card.peak_scores.it_security.effective, 0.8 * 0.25 + 0.2 * 1);
    assert.equal(card.peak_scores.it_security.window_id, '2');
    await db('events').where({ id: 'quiet' }).update({ acknowledged_at: db.fn.now() });
    const acknowledged = await dashboard();
    assert.equal(acknowledged.score_status, 'no_data');
    assert.deepEqual(acknowledged.scores, {});
    await db('events').where({ id: 'quiet' }).update({ acknowledged_at: null });
  });
  await t.test('oldest and newest rows share capacity without duplicates or future events', async () => {
    await db('events').update({ scored_at: null, service: 'service-a', source_ip: '192.0.2.1' });
    await pg.exec("INSERT INTO events(id,system_id,timestamp,message) VALUES ('future','a',now()+interval '1 hour','future')");
    const ids = (await source.getUnscoredEvents('a', 8)).map(e => e.id);
    assert.equal(new Set(ids).size, 8);
    assert.deepEqual(ids.slice(0, 2), ['1', '2']);
    assert.equal(ids[2], 'quiet');
    const middle = await db('events').where({id:'190'}).first('timestamp');
    const promoted = await source.getUnscoredEvents('a',8,new Date(middle.timestamp).toISOString());
    const picked = promoted.map(e => e.id);
    assert.deepEqual(picked.slice(0,2),['190','191']);
    assert.ok(picked.includes('1') && picked.includes('quiet'));
    assert.equal(new Set(picked).size,8);
    assert.ok(!ids.includes('future'));
    const all = await source.getUnscoredEvents('a', 1000);
    assert.equal(all.length, 503);
    assert.equal(all[0].service, 'service-a');
    assert.equal(all[0].source_ip, '192.0.2.1');
    await db('events').where({id:'440'}).update({severity:'critical'});
    await db('events').where({id:'441'}).update({severity:'alert', acknowledged_at:db.fn.now()});
    const priority = (await source.getUnscoredEvents('a',32)).map(e=>e.id);
    assert.ok(priority.includes('440') && priority.includes('1') && priority.includes('quiet'));
    assert.ok(!priority.includes('441'));
    assert.equal(new Set(priority).size,32);
    await db('events').whereIn('id',['440','441']).update({severity:null,acknowledged_at:null});
  });
  await t.test('a live error buried beyond four pages is visible even during a high-rate burst', async()=>{
    await pg.exec(`
      INSERT INTO events(id,system_id,timestamp,message,severity,acknowledged_at)
      SELECT 'depth-'||n, 'deep', now()-interval '6 minutes'+n*interval '1 millisecond','input',
        CASE WHEN n=40 THEN 'error' WHEN n=41 THEN 'critical' WHEN n=42 THEN 'alert' ELSE NULL END,
        CASE WHEN n=42 THEN now() END
      FROM generate_series(1,1500) AS n
    `);
    const page = (await source.getUnscoredEvents('deep',32)).map(e=>e.id);
    assert.equal(new Set(page).size,32);
    assert.deepEqual(page.slice(0,8),Array.from({length:8},(_,i)=>'depth-'+(i+1)));
    assert.deepEqual(page.slice(8,10),['depth-41','depth-40']);
    assert.ok(page.includes('depth-1500') && !page.includes('depth-42'));
    await db('events').where({system_id:'deep'}).del();
  });
  await t.test('sustained failures are grouped by unit or port, never by unrelated messages', async () => {
    process.env.LOGPULSE_SCORE_MODE = 'guarded';
    await pg.exec(`
      INSERT INTO windows(id,system_id,from_ts,to_ts) VALUES
        ('burst','a',now()-interval '4 hours',now()-interval '3 hours 55 minutes');
      INSERT INTO events (id,system_id,timestamp,scored_at,severity,host,program,message)
      SELECT kind||n,'a',w.from_ts + n * interval '20 seconds',now(),'error','server-a',
        CASE WHEN kind<>'port' THEN 'systemd' END,
        CASE WHEN kind='port' THEN '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 0001.0002.0003 on port Gi1/2'
             WHEN kind='unit' THEN 'app@worker.service: Failed with result ''exit-code''.'
             ELSE 'app' || n || '.service: Failed with result ''exit-code''.' END
      FROM windows w CROSS JOIN generate_series(1,3) n CROSS JOIN unnest(array['port','unit','other']) kind WHERE w.id='burst';
      INSERT INTO event_scores(event_id,criterion_id,score)
      SELECT e.id,c,0.4 FROM events e CROSS JOIN generate_series(1,6) c WHERE e.host='server-a';
    `);
    const value=async (criterion_id:number)=>Number((await db('effective_scores').where({window_id:'burst',criterion_id}).first()).effective_value);
    await metaAnalyzeWindow(db,llm,'burst');
    near(await value(1),0.8);
    near(await value(6),0.8);
    near(await value(4),0.28);
    await recalcEffectiveScores(db,'a');
    near(await value(1),0.8);
    near(await value(6),0.8);
    await db('events').where({id:'unit3'}).update({acknowledged_at:db.fn.now()});
    await db('events').where({id:'port3'}).update({host:'server-b'});
    await recalcEffectiveScores(db,'a');
    near(await value(1),0.28);
    near(await value(6),0.28);
    await db('events').where({id:'port3'}).update({host:'server-a',timestamp:db.raw("(select timestamp from events where id='port2')")});
    await db('events').where({id:'unit3'}).update({acknowledged_at:null,timestamp:db.raw("(select timestamp + interval '1 second' from events where id='unit2')")});
    await recalcEffectiveScores(db,'a');
    near(await value(1),0.28);
    near(await value(6),0.28);
  });
  await t.test('a slow recurring port requires a fresh violation on the same device, source and port', async () => {
    await pg.exec(`
      UPDATE events SET host='server-a', acknowledged_at=NULL, log_source_id='src1',
        timestamp=(SELECT to_ts FROM windows WHERE id='burst') -
          CASE id WHEN 'port1' THEN interval '30 minutes' WHEN 'port2' THEN interval '9 minutes' ELSE interval '1 minute' END
      WHERE id IN ('port1','port2','port3');
    `);
    const value=async()=>Number((await db('effective_scores').where({window_id:'burst',criterion_id:1}).first()).effective_value);
    const recalc=async(expected:number)=>{
      await recalcEffectiveScores(db,'a');
      near(await value(),expected);
    };
    await db('meta_results').where({window_id:'burst'}).del();
    await db('effective_scores').where({window_id:'burst'}).del();
    await metaAnalyzeWindow(db,llm,'burst');
    near(await value(),0.8);
    await recalc(0.8);
    for (const [key,replacement] of Object.entries({
      log_source_id:'other', host:'other', source_ip:'192.0.2.1', acknowledged_at:db.fn.now(),
      timestamp:db.raw("timestamp-interval '1 second'"), scored_at:null,
      message:db.raw("replace(message,'Gi1/2','Gi1/3')"),
    })) {
      const original = await db('events').where({id:'port1'}).first();
      await db('events').where({id:'port1'}).update({[key]:replacement});
      await recalc(0.28);
      await db('events').where({id:'port1'}).update({[key]:original[key]});
      await recalc(0.8);
    }
    await db('events').where({id:'port3'}).update({timestamp:db.raw("timestamp-interval '5 minutes'")});
    await recalc(0.28);
  });
  await t.test('usage report prices missing tariffs per request, preserving stored zero and totals across pages', async () => {
    await pg.exec(`
      ALTER TABLE llm_usage ADD COLUMN created_at timestamptz DEFAULT now();
      INSERT INTO llm_usage (id,system_id,model,token_input,token_output,request_count,cost_estimate) VALUES
        ('long','usage-test','gpt-6.2-sol',300000,1000,1,NULL),
        ('batch','usage-test','gpt-6.2-sol',300000,1000,2,NULL),
        ('short1','usage-test','gpt-6.2-sol',200000,1000,1,NULL),
        ('short2','usage-test','gpt-6.2-sol',200000,1000,1,NULL),
        ('zero','usage-test','gpt-6.2-sol',1,1,1,0),
        ('stored','usage-test','gpt-6.2-sol',200,1000,1,1.5);
    `);
    let report: (limit: number) => Promise<any>;
    await registerScoresRoutes({
      get(path: string, _: unknown, handler: any) {
        if (path === '/api/v1/llm-usage') report = limit =>
          handler({ query: { limit, system_id: 'usage-test' } }, { send: (r: unknown) => r });
      },
    } as any);
    const all = await report!(100);
    const page = await report!(1);
    assert.equal(page.records.length,1);
    assert.equal(all.records.length,6);
    const costs = Object.fromEntries(all.records.map((r:any) => [r.id,r.cost_estimate]));
    assert.deepEqual(costs,{long:1.215,batch:0.61,short1:0.41,short2:0.41,zero:0,stored:1.5});
    near(all.totals.total_cost,4.145);
    near(page.totals.total_cost,4.145);
  });
  await t.test('systemd PID prefixes and completed runs agree across scheduled windows and ACK refresh', async () => {
    process.env.LOGPULSE_SCORE_MODE = 'guarded';
    await pg.exec(`
      INSERT INTO windows(id,system_id,from_ts,to_ts) VALUES
        ('pid','a',now()-interval '6 hours',now()-interval '5 hours 55 minutes');
      INSERT INTO events(id,system_id,timestamp,scored_at,host,log_source_id,program,message)
      SELECT 'pid'||n,'a',w.from_ts+(n-1)*interval '15 seconds',now(),'host-a','src-a',
        CASE WHEN n=3 THEN 'systemd' END,msg
      FROM windows w CROSS JOIN unnest(ARRAY[
        'systemd[1]: worker@1.service: Failed with result ''exit-code''.',
        '- - systemd[42]: worker@1.service: Failed with result ''signal''.',
        'worker@1.service: Failed with result ''timeout''.',
        'systemd[1]: worker@2.service: Failed with result ''timeout''.',
        'systemd[abc]: worker@1.service: Failed with result ''timeout''.',
        'copy: systemd[1]: worker@1.service: Failed with result ''timeout''.',
        'systemd[1]: worker@1.service: Main process exited, code=exited, status=1/FAILURE',
        'systemd[1]: Failed to start worker@1.service.'
      ]) WITH ORDINALITY AS input(msg,n) WHERE w.id='pid';
      INSERT INTO event_scores(event_id,criterion_id,score)
        SELECT id,6,0.4 FROM events WHERE log_source_id='src-a';
    `);
    const value = async () => Number((await db('effective_scores')
      .where({ window_id: 'pid', criterion_id: 6 }).first()).effective_value);
    await metaAnalyzeWindow(db, llm, 'pid');
    near(await value(), 0.8);
    await recalcEffectiveScores(db, 'a');
    near(await value(), 0.8);
    await db('events').where({ id: 'pid2' }).update({ acknowledged_at: db.fn.now() });
    await recalcEffectiveScores(db, 'a');
    near(await value(), 0.28);
    await db('events').where({ id: 'pid2' }).update({
      acknowledged_at: null, timestamp: db.raw("(select from_ts from windows where id='pid') - interval '1 second'"),
    });
    await recalcEffectiveScores(db, 'a');
    near(await value(), 0.8);
    const previous=await db('events').where({id:'pid2'}).first();
    await db('events').where({id:'pid2'}).update({acknowledged_at:db.fn.now()});
    const range={lo:previous.timestamp,hi:previous.timestamp};
    await recalcEffectiveScores(db, 'a',{range});
    near(await value(), 0.28);
    await db('events').where({id:'pid2'}).update({acknowledged_at:null});
    await recalcEffectiveScores(db, 'a',{range});
    near(await value(), 0.8);
    await db('events').insert({...previous,id:'pid-done',program:'systemd',
      timestamp:db.raw("(select from_ts from windows where id='pid') + interval '1 second'"),
      message:'Finished worker@1.service - Export files.'});
    await recalcEffectiveScores(db, 'a');
    near(await value(), 0.28);
  });
  await t.test('separate items in one HTTP 503 template count as a route, not one sampled object', async () => {
    await pg.exec(`
      ALTER TABLE findings ADD COLUMN original_severity text;
      ALTER TABLE findings ADD COLUMN resolved_at timestamptz;
      INSERT INTO windows(id,system_id,from_ts,to_ts)
      SELECT 'gw'||n,'a',now()-interval '12 hours'+n*interval '5 minutes',
        now()-interval '12 hours'+(n+1)*interval '5 minutes' FROM generate_series(1,7) n;
      INSERT INTO events (id,system_id,timestamp,scored_at,severity,host,message,template_id,program,source_ip,log_source_id)
      SELECT w.id||'-'||n,'a',w.from_ts+n*interval '5 seconds',now(),'error','host',
        'Gateway request failed http_status=503 method=GET path=/api/v1/camera-media/1b7856f5-a010-4a1a-a5bc-' ||
        lpad((right(w.id,1)::int*10+n%2)::text,12,'0') || ' reason=Internal failure detail suppressed.',
        'gw','gateway-service','192.0.2.4',case when w.id='gw4' then 'different' else 'log-source' end
        FROM windows w CROSS JOIN generate_series(1,5) n WHERE w.id LIKE 'gw%';
      INSERT INTO event_scores(event_id,criterion_id,score)
      SELECT id,6,0.45 FROM events WHERE template_id='gw';
    `);
    let issue=true;
    const adapter = { async metaAnalyze(...args:any[]) {
      const {result,usage} = await llm.metaAnalyze(...args);
      const finding = {text:'Single object with changing number ' + calls.length,
        criterion:'operational_risk',severity:'medium',event_refs:[1]};
      return {result:{...result,findings:issue?[finding,{...finding,severity:'high'}]:[]},usage};
    }} as any;
    const open = () => db('findings').whereLike('fingerprint','media503:v1:%').orderBy('created_at','asc');
    await metaAnalyzeWindow(db,adapter,'gw1');
    const input=calls.at(-1)!.events[0];
    assert.match(input.message,/2 distinct media items/);
    assert.doesNotMatch(input.message,/1b7856f5/);
    assert.equal(input.occurrenceCount,5);
    const [first]=await open();
    assert.equal(first.severity,'high');
    assert.equal(first.occurrence_count,1);
    assert.match(first.text,/multiple media items/);
    assert.equal(first.key_event_ids.length,2);
    const linked=await db('events').whereIn('id',first.key_event_ids);
    assert.equal(new Set(linked.map(e=>e.message)).size,2);
    // ACK and more recent unrelated findings must not create a duplicate.
    await db('findings').where({id:first.id}).update({status:'acknowledged',last_seen_at:new Date(0)});
    await db('findings').whereNull('last_seen_at').update({last_seen_at:db.fn.now()});
    await metaAnalyzeWindow(db,adapter,'gw2');
    assert.equal((await open()).length,1);
    assert.equal((await open())[0].occurrence_count,2);
    assert.equal((await open())[0].status,'acknowledged');
    issue=false;
    await metaAnalyzeWindow(db,adapter,'gw3');
    await metaAnalyzeWindow(db,adapter,'gw3');
    assert.equal((await open())[0].occurrence_count,3);
    assert.deepEqual((await open())[0].key_event_ids,first.key_event_ids);
    issue=true;
    await metaAnalyzeWindow(db,adapter,'gw4');
    assert.equal((await open()).length,2);
    assert.equal((await open())[0].occurrence_count,3);
    await db('findings').where({id:first.id}).update({status:'resolved'});
    await metaAnalyzeWindow(db,adapter,'gw5');
    assert.equal((await open()).length,3);
    assert.equal((await open())[0].status,'resolved');
    await metaAnalyzeWindow(db,adapter,'gw6',{historical:true});
    assert.equal((await open()).length,3);
    assert.equal((await open())[2].occurrence_count,1);
    const period=await db('windows').where({id:'gw7'}).first();
    const examples=(await source.getWindowEvidence('a',period.from_ts,period.to_ts,
      {limit:20,excludeAcknowledged:true,filterNormal:false})).examples;
    assert.equal((await verifiedGatewayGroups(db,period,examples)).size,1);
    const last=await db('events').where({id:'gw7-4'}).first();
    for(const edit of [
      {message:last.message.replace('503','502')}, {message:last.message.replace('GET','PUT')},
      {message:last.message.replace('camera-media','another-route')}, {message:last.message+' ERROR'},
      {source_ip:'192.0.2.7'},{log_source_id:'another'},{host:'other'},{program:'other'},
      {service:'other'},{scored_at:null},{severity:'critical'},{acknowledged_at:db.fn.now()},
    ]) {
      await db('events').where({id:last.id}).update(edit);
      assert.equal((await verifiedGatewayGroups(db,period,examples)).size,0,JSON.stringify(Object.keys(edit)));
      await db('events').where({id:last.id}).update(last);
    }
    await pg.exec(`
      INSERT INTO events(id,system_id,timestamp,template_id,scored_at,message)
      SELECT 'spill'||n,'a',from_ts,'other-template',now(),'other' FROM windows
        CROSS JOIN generate_series(1,1996) n WHERE id='gw7';
    `);
    assert.equal((await verifiedGatewayGroups(db,period,examples)).size,0);
    await db('events').where('id','like','spill%').delete();
    await db('events').where('id','like','gw7-%').update({message:examples[0].message});
    assert.equal((await verifiedGatewayGroups(db,period,examples)).size,0);
  });
  await t.test('redacted JSON media errors present route-level counts with distinct witnesses per format and owner', async () => {
    const owner='gateway-a';
    const peer='gateway-b';
    await db('monitored_systems').insert([owner,peer].map(id=>({id,name:id,event_source:'postgresql'})));
    const item = (n:number) => 'd4420e91-946b-4957-990f-'+String(n).padStart(12,'0');
    const json = (n:number) => 'Gateway request failed {"method":"GET","path":"/api/v1/camera-media/'+item(n)+
      '","status":503,"reason":"Internal failure detail suppressed."}';
    const flat = (n:number) => 'Gateway request failed http_status=503 method=GET path=/api/v1/camera-media/'+item(n)+
      ' reason=Internal failure detail suppressed.';
    const add = async (id:string,system_id:string,minute:number,forms:Array<(n:number)=>string>) => {
      const start = Date.UTC(2026,0,1,0,minute);
      const period = {id,system_id,from_ts:new Date(start).toISOString(),to_ts:new Date(start+300000).toISOString()};
      await db('windows').insert(period);
      const events = forms.flatMap((format,f)=>[0,1,0].map((n,i)=>({
        id:id+'-'+f+'-'+i,system_id,timestamp:new Date(start+1000*(f*3+i)).toISOString(),
        message:format(minute*10+f*2+n),severity:'error',host:'local',program:'gateway',source_ip:'192.0.2.4',
        log_source_id:'source',facility:'user',connector_id:null,service:'http',
      })));
      const templates=groupTemplateEvents(events);
      assert.equal(templates.length,forms.length);
      for(const group of templates) {
        assert.equal(group.events.length,3);
        await db('events').insert(group.events.map(e=>({...e,scored_at:db.fn.now(),template_id:group.patternHash})));
      }
      await db('event_scores').insert(events.map(e=>({event_id:e.id,criterion_id:6,score:0.45})));
      return period;
    };
    const adapter={async metaAnalyze(...args:any[]){
      const {result,usage}=await llm.metaAnalyze(...args);
      const refs=args[0].map((_:unknown,i:number)=>i+1);
      return {result:{...result,key_event_refs:refs,findings:refs.map((ref:number)=>({
        text:'Item-specific 503 '+ref,criterion:'operational_risk',severity:'medium',event_refs:[ref],
      }))},usage};
    }} as any;
    const publish = async (id:string,system:string,minute:number,forms:Array<(n:number)=>string>) => {
      await add(id,system,minute,forms);
      await metaAnalyzeWindow(db,adapter,id);
      const input=calls.at(-1)!.events;
      assert.equal(input.length,forms.length);
      for (const e of input) {
        assert.equal(e.occurrenceCount,3);
        assert.match(e.message,/2 distinct media items/);
        assert.doesNotMatch(e.message,/d4420e91/);
      }
      const meta = await db('meta_results').where({window_id:id}).first();
      assert.equal(meta.key_event_ids.length,2*forms.length);
      for (const index of forms.keys()) {
        const ids=meta.key_event_ids.filter((key:string)=>key.startsWith(id+'-'+index+'-'));
        assert.equal(new Set(await db('events').whereIn('id',ids).pluck('message')).size,2);
      }
    };
    await publish('json1',owner,0,[json]);
    const cards=()=>db('findings').whereIn('system_id',[owner,peer]).whereLike('fingerprint','media503:v1:%');
    const [first]=await cards();
    assert.equal(first.key_event_ids.length,2);
    assert.equal(new Set(await db('events').whereIn('id',first.key_event_ids).pluck('message')).size,2);
    await db('findings').where({id:first.id}).update({status:'acknowledged'});
    await publish('both',owner,5,[json,flat]);
    await publish('other',peer,0,[json]);
    const rows=await cards();
    assert.equal(rows.length,3);
    assert.equal(new Set(rows.map(r=>r.fingerprint)).size,3);
    assert.equal(rows.filter(r=>r.system_id===owner).length,2);
    const found=rows.find(r=>r.id===first.id)!;
    assert.equal(found.occurrence_count,2);
    assert.equal(found.status,'acknowledged');
    assert.deepEqual(found.key_event_ids,first.key_event_ids);
    await publish('framed',owner,15,[n=>'- - '+json(n),n=>'- - '+flat(n)]);
    assert.equal(new Set((await cards()).map(r=>r.fingerprint)).size,5);
    const both=await db('windows').where({id:'both'}).first();
    const simultaneous=await source.getWindowEvidence(owner,both.from_ts,both.to_ts,
      {limit:20,excludeAcknowledged:false,filterNormal:false});
    const split=await verifiedGatewayGroups(db,both,simultaneous.examples);
    assert.equal(split.size,2);
    assert.equal(sameGateway([1,2],split),undefined);
    const w=await add('unknown',owner,10,[json]);
    const examples=(await source.getWindowEvidence(owner,w.from_ts,w.to_ts,
      {limit:20,excludeAcknowledged:false,filterNormal:false})).examples;
    const verify=()=>verifiedGatewayGroups(db,w,examples);
    assert.equal((await verify()).size,1);
    assert.equal((await verifiedGatewayGroups(db,{...w,system_id:peer},examples)).size,0);
    assert.equal((await verifiedGatewayGroups(db,w,[{...examples[0],acknowledged:true}])).size,0);
    const template=await db('events').where({id:'unknown-0-0'}).first('template_id');
    await db('events').whereLike('id','unknown-%').update({template_id:'changed'});
    assert.equal((await verify()).get(1)?.fingerprint,first.fingerprint);
    assert.match(gatewayExample(examples[0]),/Distinct item count and cause unknown/);
    assert.doesNotMatch(gatewayExample(examples[0]),/d4420e91/);
    assert.equal(gatewayExample({...examples[0],count:1}),examples[0].message);
    await db('events').whereLike('id','unknown-%').update(template);
    const last=await db('events').where({id:'unknown-0-1'}).first();
    for(const patch of [
      {message:flat(101)}, {message:'- - '+json(101)}, {message:json(101).replace('"GET"','"PUT"')},
      {message:json(101).replace('503','502')}, {message:json(101).replace('503','"503"')},
      {message:json(101).replace('503','200,"status":503')}, {message:json(101).replace('503','503,"extra":true')},
      {message:json(101).replace('{"method":"GET",','{').replace(',"status"',',"method":"GET","status"')},
      {message:json(101).replace(item(101),'invalid-id')}, {message:json(101).replace('Gateway request failed ','')},
      {message:json(101).replace('503',' 503')}, {message:json(101)+' extra'}, {message:json(101)+'\n'},
      {message:json(101).replace(item(101),item(101)+'?token=redacted')},
      {message:json(101).replace('Internal failure detail suppressed.','Other reason')},
      {message:json(101).replace('camera-media','other')}, {message:json(100).replace(item(100),item(100).toUpperCase())},
      {template_id:'different'}, {system_id:peer}, {severity:'critical'}, {source_ip:'192.0.2.99'},
      {facility:'daemon'}, {connector_id:item(17)}, {acknowledged_at:db.fn.now()}, {scored_at:null},
    ]) {
      await db('events').where({id:last.id}).update(patch);
      assert.equal((await verify()).size,0,JSON.stringify(Object.keys(patch)));
      await db('events').where({id:last.id}).update(last);
    }
    // Simulate the exact previous production fingerprint with a populated
    // facility. Rotating template IDs should keep the original card and ACK,
    // while changing a single origin field creates a separate open finding.
    const flatCard=await cards().where({system_id:owner}).whereRaw("key_event_ids->>0 like 'both-1-%'").first();
    const oldKey=[...split.values()].find(g=>g.legacy)!.legacy!;
    assert.ok(oldKey && flatCard);
    assert.notEqual(oldKey,flatCard.fingerprint);
    await db('findings').where({id:flatCard.id}).update({fingerprint:oldKey,status:'acknowledged'});
    await add('rotated',owner,20,[flat]);
    await db('events').whereLike('id','rotated-%').update({template_id:'rotated-template'});
    await metaAnalyzeWindow(db,adapter,'rotated');
    const upgraded=await cards().where({id:flatCard.id}).first();
    assert.equal(upgraded.fingerprint,flatCard.fingerprint);
    assert.equal(upgraded.status,'acknowledged');
    assert.equal(upgraded.occurrence_count,flatCard.occurrence_count+1);
    assert.deepEqual(upgraded.key_event_ids,flatCard.key_event_ids);
    assert.equal((await cards()).length,5);
    await db('findings').where({id:flatCard.id}).update({fingerprint:oldKey});
    await add('facility',owner,25,[flat]);
    await db('events').whereLike('id','facility-%').update({facility:'daemon'});
    await metaAnalyzeWindow(db,adapter,'facility');
    assert.equal((await cards()).length,6);
    const untouched=await cards().where({id:flatCard.id}).first();
    assert.equal(untouched.fingerprint,oldKey);
    assert.equal(untouched.status,'acknowledged');
    assert.equal(untouched.occurrence_count,upgraded.occurrence_count);
    assert.equal((await cards().where({status:'open'}).whereRaw("key_event_ids->>0 like 'facility-%'")).length,1);
    // Concurrent evidence changes invalidate the paid snapshot, including
    // a substitution with equal counts and the same pair of distinct items.
    for(const [i,id] of ['raceAck','raceSwap','raceLate'].entries()) {
      const minute=30+i*5;
      await add(id,owner,minute,[json]);
      const race={async metaAnalyze(...args:any[]) {
        const response=await adapter.metaAnalyze(...args);
        const third=id+'-0-2';
        if(!i) await db('events').where({id:third}).update({acknowledged_at:db.fn.now()});
        if(i===1) await db('events').where({id:third}).update({message:json(minute*10+1)});
        if(i===2) {
          const late=await db('events').where({id:third}).first();
          await db('events').insert({...late,id:third+'new'});
        }
        return response;
      }} as any;
      await assert.rejects(metaAnalyzeWindow(db,race,id),/Gateway witnesses changed/);
      assert.equal((await db('llm_usage').where({window_id:id})).length,1);
      assert.equal((await db('meta_results').where({window_id:id})).length,0);
      assert.equal((await db('effective_scores').where({window_id:id})).length,0);
      assert.equal((await cards()).length,6);
    }
  });
  await t.test('new privacy settings protect previous summaries and finding text without rewriting recovery state', async () => {
    await pg.exec(`
      ALTER TABLE monitored_systems ADD COLUMN IF NOT EXISTS description text;
      INSERT INTO monitored_systems(id,name,event_source,description) VALUES ('masked','broker','postgresql','login=exampleAdmin');
      ALTER TABLE log_sources ADD COLUMN description text;
      INSERT INTO log_sources(id,system_id,label,description) VALUES
        ('channel','masked','account=exampleSource','uid=exampleNote'),
        ('absent','masked','same site','unrelated role');
      INSERT INTO app_config VALUES('privacy_config','{"llm_filter_enabled":true,"strip_program_field":true}');
      INSERT INTO windows(id,system_id,from_ts,to_ts)
        VALUES('prior','masked',now()-interval '10 min',now()-interval '5 min'),
              ('recent','masked',now()-interval '5 min',now());
      INSERT INTO meta_results(id,window_id,summary) VALUES('basis','prior','user=examplePrior');
      INSERT INTO findings(id,system_id,status,severity,consecutive_misses,text)
        VALUES('open-mask','masked','open','low',0,'uid=exampleFinding');
      INSERT INTO events(id,system_id,timestamp,message,scored_at,severity,program)
        VALUES ('mqtt','masked',now()-interval '1 minute',$$New bridge connected from 192.0.2.2:44111 as bridge-A (p4, c1, k60, u'exampleLogin').$$,now(),'warning','mosquitto');
      UPDATE events SET log_source_id='channel' WHERE id='mqtt';
      INSERT INTO event_scores(event_id,criterion_id,score) VALUES ('mqtt',6,0.25);
    `);
    invalidatePrivacyFilterCache();
    try {
      const count = calls.length;
      await metaAnalyzeWindow(db,llm,'recent');
      assert.equal(calls.length,count+1);
      const call = calls[count];
      assert.ok(!JSON.stringify(call).includes('example'));
      assert.ok(call.events[0].message.includes("u'<USERNAME>'"));
      assert.equal(call.events[0].program,undefined);
      assert.ok(call.description.startsWith('login=<USERNAME>'));
      assert.deepEqual(call.labels,['account=<USERNAME>']);
      assert.deepEqual(call.scope,{refs:['S1'],entries:[{
        ref:'S1',label:'account=<USERNAME>',description:'uid=<USERNAME>',
      }]});
      assert.equal(call.context.previousSummaries[0].summary,'user=<USERNAME>');
      assert.equal(call.context.openFindings[0].text,'uid=<USERNAME>');
      assert.equal(call.context.openFindings[0].index,0);
      assert.equal((await db('findings').where({id:'open-mask'}).first()).text,'uid=exampleFinding');
      assert.equal((await db('meta_results').where({id:'basis'}).first()).summary,'user=examplePrior');
    } finally { invalidatePrivacyFilterCache(); }
  });
});
