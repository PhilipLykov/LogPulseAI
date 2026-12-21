import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { closeDb, getDb } from '../../db/index.js';
import { systemScores } from './systemScores.js';

test('impact details belong to the exact winner, omit private evidence and disappear on a reset', async t => {
  const pg = new PGlite();
  const db = getDb();
  t.after(async () => { await closeDb(); await pg.close(); });
  db.client.acquireConnection = async () => ({
    query({text, values}: {text: string; values: unknown[]}, cb: (error: unknown, result?: unknown) => void) {
      pg.query(text, values).then(r => cb(null, { ...r, command: 'SELECT', rowCount: r.affectedRows }), cb);
    },
  });
  db.client.releaseConnection = async () => {};
  await pg.exec(`
    CREATE TABLE monitored_systems(id text PRIMARY KEY, name text, event_source text);
    INSERT INTO monitored_systems VALUES ('a','Alpha','postgresql');
    CREATE TABLE windows(id text PRIMARY KEY, system_id text, from_ts timestamptz, to_ts timestamptz,
      trigger text, created_at timestamptz DEFAULT now());
    INSERT INTO windows VALUES
      ('old','a',now()-interval '20 min',now()-interval '10 min','time'),
      ('latest','a',now()-interval '10 min',now(),'time');
    CREATE TABLE events(id text, system_id text, timestamp timestamptz, scored_at timestamptz,
      acknowledged_at timestamptz, message text, host text, program text);
    INSERT INTO events VALUES ('row','a',now()-interval '5 min',now());
    CREATE TABLE event_scores(event_id text,criterion_id int,score real,score_type text,reason_codes jsonb,created_at timestamptz);
    CREATE TABLE normal_behavior_templates(system_id text,enabled boolean,pattern_regex text,host_pattern text,program_pattern text);
    CREATE TABLE meta_results(window_id text,meta_scores jsonb);
    INSERT INTO meta_results VALUES ('latest','{"operational_risk":0.45}');
    CREATE TABLE effective_scores(window_id text,system_id text,criterion_id int,
      meta_score real,max_event_score real,effective_value real,impact jsonb);
  `);
  const evidence = {version:1,kind:'operation',base:.45,floor:.7,failures:9,successes:0,
    subjects:5,instants:7,span_seconds:120,rate:null,reason:'Failures on distinct items.'};
  const earlier = {...evidence, floor:.8,subjects:7,failures:24,successes:16,rate:.6};
  for (const [window,id,proof] of [['latest',6,evidence],['old',6,earlier],['latest',1,evidence]] as const) {
    await pg.query("INSERT INTO effective_scores VALUES ($1,'a',$2,.45,.45,$3,$4::jsonb)",
      [window,id,proof.floor,JSON.stringify({...proof,refs:['hidden'],fingerprint:'sensitive',nested:{raw:'private'}})]);
  }
  const read = async () => (await systemScores(db,'2020-01-01','2100-01-01'))[0];
  const first = await read();
  assert.deepEqual(first.scores.operational_risk.impact,evidence);
  assert.equal(first.peak_scores.operational_risk.window_id,'old');
  assert.deepEqual(first.peak_scores.operational_risk.impact,earlier);
  assert.equal(first.scores.it_security.impact,undefined);
  assert.equal(first.peak_scores.it_security.impact,undefined);
  assert.doesNotMatch(JSON.stringify(first),/hidden|sensitive|private/);

  await pg.exec('DELETE FROM effective_scores WHERE criterion_id=1');
  const criteria = ['it_security', 'performance_degradation', 'failure_prediction', 'anomaly', 'compliance_audit'];
  const reports = criteria.map((slug, i) => {
    const axis = i + 1;
    const now = {...evidence, kind:'criterion', axis, basis:'objects', floor:i === 0 ? .75 : .65, failures:12+i,
      reason:'Several related observations on different objects.'};
    const past = {...now, basis:i === 2 ? 'pattern' : 'emitters', subjects:i === 2 ? 1 : 4,
      floor:i === 0 ? .65 : .70, failures:45+i, reason:'Repeated observations in the same window.'};
    return {slug, now, past};
  });
  for (const {now,past} of reports) {
    for (const [window,proof] of [['latest',now],['old',past]] as const) {
      await pg.query("INSERT INTO effective_scores VALUES ($1,'a',$2,.45,.45,$3,$4::jsonb)",
        [window,proof.axis,proof.floor,JSON.stringify({...proof,refs:['hidden'],fingerprint:'sensitive'})]);
    }
  }
  const all = await read();
  for (const {slug,now,past} of reports) {
    assert.deepEqual(all.scores[slug].impact, now);
    assert.equal(all.peak_scores[slug].window_id, now.floor > past.floor ? 'latest' : 'old');
    assert.deepEqual(all.peak_scores[slug].impact, now.floor > past.floor ? now : past);
  }
  assert.deepEqual(all.scores.operational_risk.impact,evidence);
  assert.deepEqual(all.peak_scores.operational_risk.impact,earlier);
  assert.doesNotMatch(JSON.stringify(all),/hidden|sensitive/);

  const invalid = [{axis:2},{floor:.80},{basis:'pattern',subjects:2},{basis:'other'},{rate:.5}];
  for (const [i,bad] of invalid.entries()) {
    const proof = {...reports[i].now,...bad};
    await pg.query("UPDATE effective_scores SET impact=$1::jsonb, effective_value=$2 WHERE window_id='latest' AND criterion_id=$3",
      [JSON.stringify(proof),proof.floor,i+1]);
  }
  const mismatched = await read();
  for (const slug of criteria) assert.equal(mismatched.scores[slug].impact,undefined);
  assert.deepEqual(mismatched.peak_scores.anomaly.impact,reports[3].past);
  assert.deepEqual(mismatched.scores.operational_risk.impact,evidence);

  await pg.exec("UPDATE events SET scored_at=NULL");
  assert.deepEqual((await read()).scores,{});
  await pg.exec(`UPDATE events SET scored_at=now();
    UPDATE effective_scores SET effective_value=.5 WHERE window_id='latest';
    UPDATE effective_scores SET impact=jsonb_set(impact,'{subjects}','-1') WHERE window_id='old'`);
  const cleared = await read();
  assert.equal(cleared.scores.operational_risk.impact,undefined);
  assert.equal(cleared.peak_scores.operational_risk.impact,undefined);
  await pg.exec("ALTER TABLE effective_scores DROP COLUMN impact");
  assert.equal((await read()).scores.operational_risk.impact,undefined);
});
