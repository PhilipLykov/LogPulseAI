import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { getDb, closeDb } from '../../db/index.js';
import type { WindowEvidence } from '../../services/EventSource.js';
import { CRITERIA } from '../../types/index.js';
import { archiveCandidate, SeriesCalibration, verifyArchiveSeries } from './archiveSeries.js';
import { metaAnalyzeWindow } from './metaAnalyze.js';
import type { LlmAdapter } from '../llm/adapter.js';

const port = '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 0011.2233.4455 on port GigabitEthernet1/0/8.';
const lease = 'offering lease 192.0.2.8 for 00:11:22:33:44:55 without success';
const guarded = { mode: 'guarded', repeatedPort: true, repeatedUnit: false } as const;
const profile = [0.7, 0, 0, 0.6, 0.5, 0.3];
const dhcp = [0, 0, 0.1, 0.1, 0, 0.3];

function evidence(values = profile, message = port, severity = 'critical', count = 3): WindowEvidence {
  const maxima = Object.fromEntries(CRITERIA.map(c => [c.slug, values[c.id - 1]]));
  return { active: count, pending: 0, confirmedPortSecurity: values[0] >= 0.8, maxima, examples: [
    { id: 'p1', message, severity, acknowledged: false, count, scores: maxima },
  ] };
}

test('only bounded source profiles with consistent flags, complete counts and a valid message', () => {
  for (const scores of [profile, [0.8,0,0.1,0.7,0.6,0.4], [0.7,0,0,0.7,0.5,0.2],
    [0.8,0,0,0.7,0.6,0.2], [0.75,0,0.1,0.65,0.55,0.4]]) {
    assert.ok(archiveCandidate(evidence(scores.map(Math.fround)), guarded));
  }
  const sample = evidence();
  const row = sample.examples[0];
  for (const data of [
    evidence([0.8,0.1,0.1,0.7,0.6,0.6]),
    evidence([0.8,0,0.1,0.7,0.6,0.6]), evidence([0.8,0.1,0.1,0.7,0.6,0.4]),
    evidence([0.8,0,0,0.8,0.6,0.3]),
    evidence([0.9,0,0,0.6,0.5,0.3]), evidence([0.7,0.1,0,0.6,0.5,0.3]),
    evidence(profile, port + ' recovered'), evidence(profile, port, 'error'),
    evidence(profile, port.replace('0011.', 'XXXX.')), evidence(profile, port, 'critical', 65),
    { ...sample, active: 2 }, { ...sample, pending: 1 }, { ...sample, confirmedPortSecurity: true },
    { ...sample, examples: [row,row] }, { ...sample, examples: [{ ...row, acknowledged: true }] },
  ]) assert.equal(archiveCandidate(data, guarded), undefined);
  for (const policy of [{ ...guarded, mode: 'blend' as const }, { ...guarded, repeatedPort: false },
    { ...guarded, repeatedUnit: true }]) assert.equal(archiveCandidate(sample, policy), undefined);
  const single = evidence(dhcp, lease, 'warning', 1);
  const plain = { ...guarded, repeatedPort: false };
  assert.ok(archiveCandidate(single, plain));
  assert.equal(archiveCandidate(single, guarded), undefined);
  assert.equal(archiveCandidate(evidence(dhcp, lease.replace('192.', '999.'), 'warning'), plain), undefined);
  assert.equal(archiveCandidate(evidence(dhcp, lease + ' resolved', 'warning'), plain), undefined);
  assert.equal(archiveCandidate(evidence([0,0,0.1,0.2,0,0.3], lease, 'warning'), plain), undefined);
});

test('PGlite verifies the whole source interval and preserves the guarded score formula', async t => {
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
  let checks = 0;
  let exposed = false;
  db.client.acquireConnection = async () => ({
    query({ text, values }: any, cb: any) {
      pg.query(text, values).then((res: any) => {
        if (text.includes('WITH source_rows AS MATERIALIZED')) {
          checks++;
          exposed ||= JSON.stringify([text,values,res.rows]).includes('archive-fixture-secret');
        }
        cb(null, { ...res, command: text.trim().split(/\s/)[0].toUpperCase(), rowCount: res.affectedRows });
      }, cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE app_config(key text PRIMARY KEY,value jsonb);
    CREATE TABLE monitored_systems(id text PRIMARY KEY, name text, event_source text);
    INSERT INTO monitored_systems VALUES ('a','A','postgresql');
    CREATE TABLE log_sources(id text,system_id text,label text);
    INSERT INTO log_sources VALUES ('src','a','lab');
    CREATE TABLE normal_behavior_templates(id text,system_id text,enabled boolean,pattern text,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE windows(id text PRIMARY KEY,system_id text,from_ts timestamptz,to_ts timestamptz,trigger text);
    INSERT INTO windows VALUES ('w','a','2025-01-01T00:00Z','2025-01-01T00:05Z','time');
    CREATE TABLE analysis_jobs(window_id text,system_id text,to_ts timestamptz,historical boolean,held boolean,lease_id text,available_at timestamptz);
    INSERT INTO analysis_jobs SELECT id,system_id,to_ts,true,false,'lease',now()+interval '10 minutes' FROM windows;
    CREATE TABLE events(id text PRIMARY KEY,system_id text,timestamp timestamptz,message text,severity text,template_id text,
      acknowledged_at timestamptz,scored_at timestamptz,host text,program text,service text,source_ip text,log_source_id text,
      facility text,connector_id text);
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text DEFAULT 'event',reason_codes jsonb,created_at timestamptz DEFAULT now());
    CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,meta_score real,max_event_score real,
      effective_value real,updated_at timestamptz,PRIMARY KEY(window_id,system_id,criterion_id));
    CREATE TABLE meta_results(id text,window_id text UNIQUE,meta_scores jsonb,analysis_confidence real,summary text,
      findings jsonb,recommended_action text,key_event_ids jsonb);
    CREATE TABLE llm_usage(id text,run_type text,model text,system_id text,window_id text,event_count int,token_input int,
      token_output int,request_count int,cost_estimate real);
    CREATE TABLE findings(id text,system_id text,status text,severity text,text text,criterion_slug text,confidence real,
      mitre_techniques jsonb,fingerprint text,occurrence_count int,consecutive_misses int,created_at timestamptz,last_seen_at timestamptz,
      reopen_count int,is_flapping bool,meta_result_id text,key_event_ids jsonb);
    INSERT INTO events(id,system_id,timestamp) VALUES ('boundary','a','2025-01-01T00:05Z'),('foreign','b','2025-01-01T00:01Z');
  `);
  const install = async (data: WindowEvidence) => {
    await pg.exec("DELETE FROM events WHERE id LIKE 'p%'; TRUNCATE event_scores, meta_results, effective_scores");
    const { message, severity } = data.examples[0];
    for (let i = 1; i <= data.active; i++) {
      const id = 'p' + i;
      await db('events').insert({ id, system_id:'a', host:'switch', program:'syslog', source_ip:'192.0.2.3',
        template_id:'one', log_source_id:'src', timestamp:new Date(Date.UTC(2025,0,1) + Math.floor(i * 240_000 / data.active)).toISOString(),
        scored_at: db.fn.now(), message, severity });
      await db('event_scores').insert(CRITERIA.filter(c => data.maxima[c.slug] > 0)
        .map(c => ({ event_id:id, criterion_id:c.id, score:data.maxima[c.slug] })));
    }
  };
  await install(evidence());
  const window = { id:'w', system_id:'a', trigger:'time', from_ts:'2025-01-01T00:00Z', to_ts:'2025-01-01T00:05Z' };
  const candidate = archiveCandidate(evidence(), guarded)!;
  const verify = (bounds = window, input = candidate) => db.transaction(trx => verifyArchiveSeries(trx, bounds, input));
  const signature = await verify();
  assert.match(signature!, /^[0-9a-f]{64}$/);
  await db('app_config').insert({key:'task_model_config',value:JSON.stringify({meta_model:'test'})});
  assert.notEqual(await verify(),signature);
  await db('app_config').where({key:'task_model_config'}).del();
  await t.test('calibration follows the effective gateway without transferring secrets', async () => {
    const before = process.env.OPENAI_BASE_URL;
    const endpoint = 'https://example.invalid/archive-fixture-secret/v1';
    try {
      process.env.OPENAI_BASE_URL = endpoint + '/';
      const original = await verify();
      assert.ok(original);
      process.env.OPENAI_BASE_URL = endpoint + '-other';
      const changed = await verify();
      assert.ok(changed);
      assert.notEqual(changed, original);
      await db('app_config').insert([
        { key:'openai_base_url', value:JSON.stringify(endpoint) },
        { key:'openai_api_key', value:JSON.stringify('archive-fixture-secret') },
      ]);
      assert.equal(await verify(), original);
      await db('app_config').where({key:'openai_base_url'}).update({value:JSON.stringify(endpoint + '-other/')});
      assert.equal(await verify(), changed);
      assert.equal(exposed, false);
    } finally {
      if (before === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = before;
      await db('app_config').whereIn('key',['openai_base_url','openai_api_key']).del();
    }
  });
  await t.test('calibration distinguishes one microsecond of duration, independent of absolute time', async () => {
    const shift = async (from_ts: string, to_ts: string) => {
      await db('windows').update({from_ts,to_ts});
      await db('analysis_jobs').update({to_ts});
      return verify({...window,from_ts,to_ts});
    };
    const shorter = await shift('2025-01-01T00:00:00.000001Z',window.to_ts);
    assert.ok(shorter);
    assert.notEqual(shorter, signature);
    assert.equal(await shift('2024-12-31T23:59:59.999999Z','2025-01-01T00:04:59.999999Z'),signature);
    assert.equal(await shift(window.from_ts,window.to_ts),signature);
  });
  await t.test('calibration stays within a volume band and never spans a doubling', async () => {
    const scores = {...evidence().maxima,anomaly:0,failure_prediction:0};
    const memo = new SeriesCalibration();
    const seen = new Set<string>();
    for (const counts of [[1],[2],[3,4],[5,8],[9,15,16],[17,32],[33,64]]) {
      const keys = new Set<string>();
      for (const count of counts) {
        const data = evidence(profile,port,'critical',count);
        await install(data);
        const key = await verify(window,archiveCandidate(data,guarded)!);
        assert.ok(key);
        assert.equal(seen.has(key),false);
        keys.add(key);
        assert.equal(memo.take(key,'next'),count===16);
        if (count === 15) {
          memo.observe(key,'a',scores,scores);
          memo.observe(key,'b',scores,scores);
        }
      }
      assert.equal(keys.size,1);
      for (const key of keys) seen.add(key);
    }
    await install(evidence());
  });
  for (const statement of [
    "UPDATE events SET host='other' WHERE id='p3'", "UPDATE events SET source_ip='192.0.2.5' WHERE id='p2'",
    "UPDATE events SET program='other' WHERE id='p2'", "UPDATE events SET log_source_id=NULL WHERE id='p2'",
    "UPDATE events SET connector_id='other' WHERE id='p2'", "UPDATE events SET facility='other' WHERE id='p2'",
    "UPDATE monitored_systems SET event_source='elasticsearch'", "UPDATE log_sources SET system_id='other'",
    "UPDATE events SET message=message||' updated' WHERE id='p3'", "UPDATE events SET severity=NULL WHERE id='p2'",
    "UPDATE events SET scored_at=NULL WHERE id='p2'", "UPDATE events SET acknowledged_at=now() WHERE id='p2'",
    "UPDATE events SET template_id=NULL WHERE id='p2'", "DELETE FROM events WHERE id='p2'",
    "INSERT INTO events(id,system_id,timestamp) VALUES ('late','a','2025-01-01T00:00Z')",
    "UPDATE event_scores SET score=0.4 WHERE event_id='p3' AND criterion_id=1",
    "DELETE FROM event_scores WHERE event_id='p3'", "INSERT INTO event_scores VALUES ('p2',2,0.8,'event')",
    "UPDATE analysis_jobs SET historical=false", "UPDATE analysis_jobs SET held=true",
    "UPDATE analysis_jobs SET lease_id=NULL", "UPDATE windows SET trigger='manual'",
    ...['criterion_guide_anomaly','scoring_system_prompt','meta_system_prompt','rag_system_prompt']
      .map(key => `INSERT INTO app_config VALUES ('${key}','"custom"')`),
  ]) {
    await pg.exec('BEGIN; ' + statement);
    try { assert.equal(await verifyArchiveSeries(db as any,window,candidate), undefined, statement); }
    finally { await pg.exec('ROLLBACK'); }
  }
  const calls: string[] = [];
  let modelScores = { ...evidence().maxima, anomaly:0, failure_prediction:0 };
  const llm = { async metaAnalyze() {
    calls.push('meta');
    return { result: { meta_scores: modelScores, summary:'model', findings:[], findingsFlat:[],
      resolvedFindingIndices:[], resolvedFindings:[], stillActiveFindingIndices:[] },
      usage: { model:'', token_input:2, token_output:1, request_count:1 } };
  } } as unknown as LlmAdapter;
  const analyze = (historical = true) => metaAnalyzeWindow(db, llm, 'w', { historical, wMeta: 0.7 });
  const train = async (data:WindowEvidence,prefix:string) => {
    modelScores={...data.maxima,anomaly:0,failure_prediction:0};
    const before=calls.length;
    for(let i=0;i<2;i++){
      const id=prefix+i;
      await db('windows').update({id});
      await db('analysis_jobs').update({window_id:id});
      await metaAnalyzeWindow(db,llm,id,{historical:true,wMeta:0.7});
      assert.equal(calls.length,before+i+1);
      await install(data);
    }
    await db('windows').update({id:'w'});
    await db('analysis_jobs').update({window_id:'w'});
  };
  await train(evidence(),'port');
  checks = 0;
  const initial = await db('event_scores').orderBy(['event_id','criterion_id']);
  assert.deepEqual(await analyze(), { active: 3 });
  assert.equal(checks, 1);
  assert.equal(calls.length, 2);
  const saved = await db('meta_results').first();
  assert.match(saved.summary, /^Historical aggregate\..*3 violation records on GigabitEthernet1\/0\/8/);
  assert.ok(!saved.summary.includes('0011'));
  assert.equal(saved.meta_scores.anomaly, 0);
  assert.equal(saved.meta_scores.it_security, 0.7);
  assert.deepEqual(saved.key_event_ids, ['p1']);
  const read = (id: number) => db('effective_scores').where({ criterion_id:id }).first();
  assert.ok(Math.abs((await read(1)).effective_value - 0.8) < 1e-6);
  assert.ok(Math.abs((await read(4)).effective_value - 0.18) < 1e-6);
  assert.deepEqual(await db('event_scores').orderBy(['event_id','criterion_id']), initial);
  assert.equal(await analyze(), undefined);
  const offer=evidence(dhcp,lease,'warning',1);
  await install(offer);
  await train(offer,'dhcp');
  await analyze();
  assert.equal(calls.length, 4);
  assert.equal(checks, 4);
  assert.match((await db('meta_results').first()).summary, /^Historical aggregate\. 1 unsuccessful DHCP lease offer /);
  assert.ok(Math.abs((await read(3)).effective_value - 0.03) < 1e-6);
  assert.equal((await db('llm_usage')).length, 4);
  assert.equal((await db('findings')).length, 0);
  await install(evidence());
  await db('events').where({ id:'p3' }).update({ program:'other' });
  await analyze();
  assert.equal(calls.length, 5);
  assert.equal((await db('meta_results').first()).summary, 'model');
  await install(evidence());
  await db('windows').update({ trigger: 'manual' });
  await analyze();
  assert.equal(calls.length, 6);
  await install(evidence());
  await db('windows').update({ trigger: 'time' });
  await db('analysis_jobs').update({ historical:false });
  await analyze(false);
  assert.equal(calls.length, 7);
  assert.equal(checks, 5);
});

test('archive reuse needs two distinct matches, resamples and fails closed on any axis mismatch',()=>{
  const memo=new SeriesCalibration();
  const score={...evidence().maxima,anomaly:0,failure_prediction:0};
  memo.observe('case','w1',score,score,0);
  memo.observe('case','w1',score,score,1);
  assert.equal(memo.take('case','next',2),false);
  memo.observe('case','w2',score,score,3);
  assert.equal(memo.take('other','x',4),false);
  assert.equal(memo.take('case','w2',5),false);
  for(let i=0;i<8;i++)assert.equal(memo.take('case','next'+i,6+i),true);
  assert.equal(memo.take('case','sample',20),false);
  memo.observe('case','sample',{...score,operational_risk:0.2},score,21);
  memo.observe('case','z1',score,score,22);
  assert.equal(memo.take('case','z2',23),false);
  memo.observe('case','z2',score,score,24);
  assert.equal(memo.take('case','z3',25),true);
  assert.equal(memo.take('case','z4',30*60_000+24),false);
  memo.observe('case','z4',score,score,30*60_000+25);
  memo.observe('case','z5',{},score,30*60_000+26);
  assert.equal(memo.take('case','z6',30*60_000+27),false);
});
