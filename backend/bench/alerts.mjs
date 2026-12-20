// Run from backend with node bench/alerts.mjs. Requires the original git commit,
// backend npm ci, and @electric-sql/pglite@0.3.14 in backend or an ancestor.
// Inputs are anonymized numeric scores, never log text. No external sends. Optional --pg16 uses a fresh local Docker container.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import ts from 'typescript';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const sha = text => createHash('sha256').update(text).digest('hex');
const originalCommit = '4bde678a692246bfd3f4547b0085cd9954307bcd';
const evaluatorPath = 'src/modules/alerting/evaluator.ts';
const oldSource = execFileSync('git', ['show', originalCommit + ':backend/' + evaluatorPath],
  { cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8' });
const newSource = read('../' + evaluatorPath);
const fixture = read('./criterion6.json').trim();
assert.equal(sha(fixture), '95d149c1b17480a8b35db5daffc7110e2cbf653dc3cd90a5b8d12d55da7e25b8');
const data = JSON.parse(fixture);
assert.equal(data.length, 1030);
const cutoff = '2026-12-19T11:32:00Z';
const threshold = 0.8;
const systems = [...new Set(data.map(row => row[0]))];
const uuid = n => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');

// The two exports pseudonymize owners differently. Require a bijection, not
// just a matching timestamp, before using the six original score inputs.
const compressed = readFileSync(new URL('./windows.json.gz',import.meta.url));
assert.equal(sha(compressed),'a79b6902477680dc7b5bca795a4a08cc6ebe93b52cef29006526ecc8e6c74a2a');
const expanded = JSON.parse(gunzipSync(compressed).toString())
  .filter(r=>r[3]!==null && r[3]>=-86_400_000 && r[3]<=0).sort((a,b)=>a[3]-b[3]);
assert.equal(expanded.length,data.length);
const owners = new Map();
const all = data.map(([id,end,stored,done],seq)=>{
  assert.ok(!seq || done > data[seq-1][3]);
  const [other,until,,completed,scores]=expanded[seq];
  assert.equal(completed,done);
  assert.equal(until,end);
  if (!owners.has(other)) owners.set(other,id);
  assert.equal(owners.get(other),id);
  assert.deepEqual(scores.map(s=>s[0]).sort(),[1,2,3,4,5,6]);
  for (const score of scores) {
    assert.equal(score.length,4);
    assert.ok(score.slice(1).every(v=>Number.isFinite(v) && v>=0 && v<=1));
  }
  assert.equal(scores.find(s=>s[0]===6)[1],stored);
  return {seq,id,end,scores};
});
assert.equal(owners.size,systems.length);
const operational = all.map(r=>({...r,scores:r.scores.filter(s=>s[0]===6)}));

// Independent oracle. No access to evaluator state, DB values, or the actual
// aggregation function. There is no raw port or repeated-unit evidence here.
function referenceScore([criterion,stored,max,meta], guarded) {
  if (!guarded) return stored;
  const blend = .7 * meta + .3 * max;
  const direct = criterion === 1 || criterion === 6;
  return direct && Math.fround(max)>=Math.fround(.9) && meta>=.5 ? Math.max(.8,blend) : blend;
}

function oracle(records, guarded) {
  const latest=new Map(), trace=[];
  let stale=0, held=0;
  for (const {seq,id,end,scores} of records) {
    for (const input of scores) {
      const [criterion,,max,meta]=input;
      const key=id+'/'+criterion;
      const prior=latest.get(key);
      if (prior?.end >= end) { stale++; continue; }
      const above=Math.fround(referenceScore(input,guarded))>=Math.fround(threshold);
      const retain=guarded && prior?.high && !above && (criterion===1 || criterion===6)
        && Math.fround(max)>=Math.fround(.9) && Math.fround(meta)>=Math.fround(.4);
      if (retain) held++;
      const high=Boolean(above || retain);
      if (high !== (prior?.high ?? false)) trace.push([seq,high?'firing':'resolved',id,id,criterion]);
      latest.set(key,{id,criterion,end,high});
    }
  }
  return {trace,latest,stale,held};
}

const messages = [];
function forbidden() { throw new Error('No network or credentials in this replay'); }
const mocks = {
  uuid: { v4: randomUUID },
  'node:crypto': { createHash },
  '../../config/logger.js': { logger: { debug() {}, warn(...args) { assert.fail(args.join(' ')); },
    error(...args) { throw new Error(args.join(' ')); } } },
  '../../config/index.js': { localTimestamp: () => '' },
  '../connectors/envRef.js': {resolveEnvRef:forbidden},
  '../connectors/urlValidation.js': {validateUrl:forbidden},
};

// Use the same compiler, clock, logger and successful in-memory channel for both versions.
function load(source) {
  const exports = {};
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } });
  new Function('exports', 'require', 'process', 'fetch', outputText)(exports, key => {
    if (!Object.hasOwn(mocks, key)) throw new Error('Unmocked dependency ' + key);
    return mocks[key];
  }, { env: {} }, forbidden);
  return exports;
}

// Run current policy/config reads, percentage formatting and bounded storage
// evidence SQL. Replace only the outbound transport with a local recorder.
const source = name => load(read('../src/modules/'+name+'.ts'));
const {CRITERIA}=mocks['../../types/index.js']=load(read('../src/types/index.ts'));
mocks['./normalBehavior.js']=mocks['../pipeline/normalBehavior.js']=source('pipeline/normalBehavior');
mocks['./normalSkip.js']=mocks['../pipeline/normalSkip.js']=source('pipeline/normalSkip');
mocks['./repeatedFailures.js']=source('pipeline/repeatedFailures');
mocks['../ingest/storageFailure.js']=source('ingest/storageFailure');
mocks['./storageEvidence.js']=source('alerting/storageEvidence');
const {calculateEffectiveScore}=mocks['../pipeline/systemScore.js']=source('pipeline/systemScore');
mocks['./channels.js']={...source('alerting/channels'),sendNotification:async (channel,_config,payload)=>{
  assert.equal(channel,'mock');
  const criterion=CRITERIA.find(c=>c.name===payload.criterion);
  assert.ok(criterion);
  messages.push([payload.variant,Number(payload.system_name),criterion.id]);
}};

const original = load(oldSource).evaluateAlerts;
const current = load(newSource).evaluateAlerts;
const harness = process.argv.includes('--pg16') ? await import('./pg16.mjs') : null;
const pg = harness ? await harness.temporaryDatabase() : new PGlite();
const db = harness ? pg.db : knex({ client: 'pg', connection: {}, pool: { min: 0, max: 1 } });
let statements = 0, control = 0;
if (harness) {
  db.on('query', ({sql}) => {
    statements++;
    if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql.trim())) control++;
  });
} else {
db.client.acquireRawConnection = async () => ({
  query({ text, values }, cb) {
    statements++;
    const command = text.trim().split(/[\s;]/)[0].toUpperCase();
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(command)) control++;
    pg.query(text, values).then(result =>
      cb(null, { ...result, command, rowCount: result.affectedRows }), cb);
  },
});
db.client.destroyRawConnection = async () => {};

}
let integration;
const windowRow = ({seq,id,end}) => ({
  ...(harness ? {trigger:'time'} : {}),
  from_ts:new Date(Date.parse(cutoff)+end-300_000),
  id:uuid(seq),system_id:uuid(id),to_ts:new Date(Date.parse(cutoff)+end),seq,
});

async function writeScores(records,guarded) {
  const changes=[];
  const rows=records.flatMap(({id,seq,scores})=>scores.map(input=>{
    const [criterion,stored,max,meta]=input;
    const actual=guarded ? calculateEffectiveScore(meta,max,{
      mode:'guarded',criterion:CRITERIA.find(c=>c.id===criterion).slug,
    }) : stored;
    assert.ok(Math.abs(actual-referenceScore(input,guarded))<1e-12, 'score mismatch at '+seq+'/'+criterion);
    if (Math.abs(actual-stored)>1e-5) changes.push({i:seq,old:stored,value:actual});
    return {window_id:uuid(seq),system_id:uuid(id),criterion_id:criterion,
      effective_value:actual,max_event_score:max,meta_score:meta};
  }));
  await db('app_config').insert({key:'pipeline_config',value:{
    effective_score_mode:guarded?'guarded':'blend',effective_score_meta_weight:.7,
  }}).onConflict('key').merge();
  await db('effective_scores').del();
  await db.batchInsert('effective_scores',rows,500);
  assert.equal(Number((await db('effective_scores').count('* as n').first()).n),rows.length);
  return changes;
}

async function prepare() {
  if (harness) {
    integration = {version: pg.version, ...await harness.integration(db)};
  } else {
    await pg.exec(`
      CREATE TABLE monitored_systems(id uuid PRIMARY KEY, name text NOT NULL);
      CREATE TABLE criteria(id integer PRIMARY KEY);
      CREATE TABLE windows(id uuid PRIMARY KEY, system_id uuid REFERENCES monitored_systems,
                           from_ts timestamptz NOT NULL, to_ts timestamptz NOT NULL, seq integer UNIQUE);
      INSERT INTO criteria SELECT generate_series(1,6);
      CREATE TABLE app_config(key text PRIMARY KEY, value jsonb NOT NULL);
      CREATE TABLE events(id serial, system_id uuid, timestamp timestamptz, log_source_id uuid, host text,
        source_ip text, message text, program text, scored_at timestamptz, acknowledged_at timestamptz, connector_id uuid);
      CREATE TABLE normal_behavior_templates(enabled boolean,system_id uuid,pattern_regex text,
        program_pattern text,host_pattern text);
    `);
    for (const migration of ['003_phase3_effective_scores', '004_phase5_alerting', '035_alert_state']) {
      await db.transaction(load(read('../src/db/migrations/' + migration + '.ts')).up);
    }
  }
  await db('notification_channels').insert({ id: uuid(1), name: 'mock', type: 'mock', config: {} });
  await db('notification_rules').insert({ id: uuid(1), channel_id: uuid(1), trigger_type: 'threshold',
    trigger_config: { min_score: threshold }, filters: {}, notify_only_on_state_change: true,
    send_recovery: true, throttle_interval_seconds: 300 });
  await db('monitored_systems').insert(systems.map(id => ({ id: uuid(id), name: String(id) })));
  await db('windows').insert(all.map(windowRow));
  await writeScores(operational,false);
}

async function replay(evaluate, records=operational, guarded=false, multi=false) {
  const expected = oracle(records,guarded);
  await pg.exec('TRUNCATE alert_history, alert_state, alert_outbox');
  messages.length = 0;
  statements = control = 0;
  let sent = 0;
  const start = performance.now();
  for (const {seq} of records) sent += await evaluate(db,uuid(seq));
  const elapsed = performance.now() - start;
  const sql = { total: statements, transactionControl: control, other: statements - control };
  const { rows } = await pg.query(`
    SELECT w.seq, h.state, h.criterion_id, s.name::int AS notified, owner.name::int AS owner
    FROM alert_history h JOIN windows w ON w.id = h.window_id
    JOIN monitored_systems s ON s.id = h.system_id JOIN monitored_systems owner ON owner.id = w.system_id
    ORDER BY h.created_at, h.ctid`);
  assert.equal(sent, messages.length);
  assert.deepEqual(rows.map(r => [r.state,r.notified,r.criterion_id]), messages);
  assert.equal((await pg.query('SELECT id FROM alert_outbox LIMIT 1')).rows.length, 0);
  const trace = rows.map(r => [r.seq,r.state,r.notified,r.owner,r.criterion_id]);
  if (evaluate === current) {
    assert.deepEqual(trace,expected.trace);
    const state=await db('alert_state').select('*');
    assert.equal(state.length,expected.latest.size);
    for (const {id,criterion,end,high} of expected.latest.values()) {
      const row=state.find(r=>r.system_id===uuid(id) && r.criterion_id===criterion && r.rule_id===uuid(1));
      assert.ok(row);
      assert.equal(new Date(row.observed_until).getTime(),Date.parse(cutoff)+end);
      assert.equal(row.state,high?'firing':'resolved');
      assert.equal(row.last_firing_at!==null,high);
    }
  }
  return {
    elapsedMs: Number(elapsed.toFixed(2)), sql,
    firing: rows.filter(r => r.state === 'firing').length,
    resolved: rows.filter(r => r.state === 'resolved').length,
    wrongOwner: rows.filter(r => r.notified !== r.owner).length,
    trace: multi ? trace : trace.map(t=>t.slice(0,4)),
    ...(evaluate===current ? {validatedStates:expected.latest.size,held:expected.held} : {}),
  };
}

function combine(a, b) {
  const { elapsedMs: t1, ...one } = a;
  const { elapsedMs: t2, ...two } = b;
  assert.deepEqual(one, two);
  return { ...one, elapsedMs: [t1, t2], meanMs: Number(((t1 + t2) / 2).toFixed(2)) };
}

try {
  await prepare();
  for (const fn of [original, current]) await replay(fn, operational.slice(0,150));
  const first = await replay(original);
  const second = await replay(current);
  const third = await replay(current);
  const fourth = await replay(original);
  const before = combine(first, fourth);
  const after = combine(second, third);
  assert.equal(before.wrongOwner, 10);
  assert.equal(after.wrongOwner, 0);
  const {stale}=oracle(operational,false);
  assert.deepEqual([stale,before.firing,before.resolved,after.firing,after.resolved],[375,11,11,3,2]);
  const reweighted=await writeScores(operational,true);
  assert.deepEqual(reweighted.map(change=>change.i),[432,520]);
  const adjusted=await replay(current,operational,true);
  const allChanges=await writeScores(all,true);
  assert.deepEqual(allChanges,reweighted);
  const six=await replay(current,all,true,true);
  assert.deepEqual(six.trace,[[22,'firing',0,0,6]]);
  assert.equal(six.validatedStates,66);

  // Distinct from all historical passes: one high on two axes, a lower
  // contextual score with a sustained peak, a gap, an older low and a fresh
  // low. Only IT Security can retain the high through the 0.40 observation.
  const sample=[
    [0,[[1,.9,.9,.9],[4,.9,.9,.9]]],
    [2,[[1,.55,.9,.4],[4,.55,.9,.4]]],
    [3,[]],
    [1,[[1,0,0,0]]],
    [4,[[1,.48,.9,.3]]],
  ].map(([slot,scores],i)=>({seq:all.length+i,id:systems[0],
    end:Math.max(...all.map(r=>r.end))+(slot+1)*300_000,scores}));
  await db('windows').insert(sample.map(windowRow));
  await writeScores(sample,true);
  const isolation=await replay(current,sample,true,true);
  assert.equal(isolation.held,1);
  assert.deepEqual(isolation.trace.map(([i,state,,,criterion])=>[i-all.length,state,criterion]),[
    [0,'firing',1],[0,'firing',4],[1,'resolved',4],[4,'resolved',1],
  ]);
  console.log(JSON.stringify({
    node: process.version, originalCommit, currentSourceSha256: sha(newSource.replaceAll('\r\n', '\n')),
    dataset: { sha256: sha(fixture), expandedSha256: sha(compressed), cutoff, criterion: 6, windows: data.length, systems: systems.length,
      staleOrEqualWindows: stale, order: 'meta completion time', threshold, notifyOnlyOnStateChange: true,
      sendRecovery: true, throttleSeconds: 300, silences: false },
    integration,
    measurement: (harness ? 'PostgreSQL 16, local Docker, migrated schema.' : 'One in-memory PGlite connection.') + ' Empty history per pass. 150 warmup windows per version, then original/current/current/original. Only evaluator calls timed. SQL includes transaction control. No HTTP.',
    traceFields: ['zeroBasedWindow', 'state', 'notifiedSystem', 'windowOwner'],
    original: before, current: after, guarded: {reweighted,adjusted},
    additional: {
      traceFields:['zeroBasedWindow','state','notifiedSystem','windowOwner','criterion'],
      scope:'Guarded scores from recorded maxima and meta scores. No raw events to establish additional floors.',
      historicalAllCriteria:{scores:all.reduce((n,r)=>n+r.scores.length,0),...six},
      syntheticIsolation:{windows:sample.length,...isolation},
    },
  }, null, 2));
} finally {
  if (!harness) await db.destroy();
  await pg.close();
}
