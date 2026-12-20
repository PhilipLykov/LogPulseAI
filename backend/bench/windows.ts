// Offline counterfactual. No service calls, cloud requests or real notifications.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import type { Knex } from 'knex';
import { calculateEffectiveScore } from '../src/modules/pipeline/systemScore.js';
import { claimAnalysisJob } from '../src/modules/pipeline/analysisQueue.js';
import { up } from '../src/db/migrations/036_analysis_queue.js';
import { up as addDeferral } from '../src/db/migrations/038_analysis_deferral.js';
import { CRITERIA_SLUGS } from '../src/types/index.js';

type Score = [number,number,number,number];
type Row = [number,number,number,number|null,Score[]|null];
const fixture = readFileSync(new URL('./windows.json.gz',import.meta.url));
const sha = createHash('sha256').update(fixture).digest('hex');
assert.equal(sha,'a79b6902477680dc7b5bca795a4a08cc6ebe93b52cef29006526ecc8e6c74a2a');
const data: Row[] = JSON.parse(gunzipSync(fixture).toString());
const day=86_400_000;
const actual=data.filter(r=>r[3]!==null && r[3]>=-day).sort((x,y)=>x[3]!-y[3]!);
assert.equal(actual.length,1030);
let unscopedHigh=0;
let n=0,storedHigh=0,blendHigh=0,guardHigh=0,different=0,guardChanges=0,dropped=0,missing=0;
const byCriterion=CRITERIA_SLUGS.map(name=>({name,added:0}));
for(const [,,, ,scores] of actual){
  if(!scores){missing++;continue;}
  for(const [id,stored,max,meta] of scores){
    const blend=calculateEffectiveScore(meta,max,{wMeta:0.7, mode:'blend'})!;
    const guarded=calculateEffectiveScore(meta,max,{wMeta:0.7,mode:'guarded',criterion:CRITERIA_SLUGS[id-1]})!;
    n++;
    if(stored>=0.8)storedHigh++;
    if(blend>=0.8 || max>=Math.fround(0.90))unscopedHigh++;
    if(blend>=0.8)blendHigh++;
    if(guarded>=0.8)guardHigh++;
    if(Math.abs(stored-blend)>1e-5)different++;
    if(guarded>=0.8 && blend<0.8){guardChanges++;byCriterion[id-1].added++;}
    if(guarded<0.8 && blend>=0.8)dropped++;
  }
}
const cisco = actual.filter(r=>r[0]===2 && r[1]>=-6*3600000+300000)
  .map(row=>row[4]?.find(v=>v[0]===1)).filter((v):v is Score=>!!v);
const withEvidence = cisco.map(([,,max,meta])=>calculateEffectiveScore(meta,max,{
  criterion:'it_security',securityEvidence:'cisco_port_security',mode:'guarded'})!);
const stats=(rows:Row[])=>{
  const percentile=(values:number[],q:number)=>+(values.sort((x,y)=>x-y)[Math.ceil(values.length*q)-1]/60_000).toFixed(2);
  const delays=rows.map(r=>r[3]!-r[1]);
  const afterCreate=rows.map(r=>r[3]!-r[2]);
  const bySystem:Record<string,number>={};
  for (const [sid] of rows)bySystem[sid]=(bySystem[sid]??0)+1;
  return {count:rows.length,createdToday:rows.filter(r=>r[2]>=-day).length,
    completedWithinHour:delays.filter(ms=>ms<=3600000).length,
    ageAtCompletionMins:{p50:percentile(delays,0.5),p95:percentile(delays,0.95)},
    waitAfterCreationMins:{p50:percentile(afterCreate,0.5),p95:percentile(afterCreate,0.95)},bySystem};
};
const cutoff='2026-12-19T11:32:00Z';
const pg=new PGlite();
const epoch=Date.parse(cutoff);
const uuid=(n:number)=>'00000000-0000-4000-8000-'+String(n+1).padStart(12,'0');
let virtual=-day;
const clock=()=>`to_timestamp(${(epoch+virtual)/1000}::double precision)`;
const db={
  raw:(sql:string,args?:unknown[])=>{
    const timed=sql.replaceAll('now()',clock()).replaceAll('clock_timestamp()',clock());
    return args?pg.query(timed.replace('?::uuid','$1::uuid'),args):pg.exec(timed);
  },
} as unknown as Knex;
try {
  await pg.exec(`
    CREATE TABLE monitored_systems(id uuid PRIMARY KEY);
    CREATE TABLE windows(id uuid PRIMARY KEY,system_id uuid REFERENCES monitored_systems,to_ts timestamptz,trigger text);
    CREATE INDEX ON windows(system_id,to_ts DESC);
    CREATE TABLE meta_results(window_id uuid PRIMARY KEY);
    CREATE TEMP TABLE input(id uuid,sid uuid,ended timestamptz,opened timestamptz,finished timestamptz);
  `);
  const source=data.map(([sid,win,opened,done],i)=>[uuid(i),uuid(sid),epoch+win,epoch+opened,done===null?null:epoch+done]);
  await pg.query(`INSERT INTO input SELECT (v->>0)::uuid,(v->>1)::uuid,to_timestamp((v->>2)::bigint/1000.0),
      to_timestamp((v->>3)::bigint/1000.0),to_timestamp((v->>4)::bigint/1000.0)
      FROM jsonb_array_elements($1::jsonb) v`,[JSON.stringify(source)]);
  await pg.exec(`INSERT INTO monitored_systems SELECT DISTINCT sid FROM input;
    INSERT INTO windows SELECT id,sid,ended,'time' FROM input;
    INSERT INTO meta_results SELECT id FROM input WHERE finished < ${clock()};`);
  await up(db);
  await addDeferral(db);
  // Windows appear only at their real creation time. Old backlog is history-only.
  await pg.exec(`UPDATE analysis_jobs j SET historical=(i.opened<${clock()}),available_at=i.opened
    FROM input i WHERE i.id=j.window_id; ANALYZE;`);
  const sizeSql="SELECT pg_total_relation_size('analysis_jobs')::int+pg_total_relation_size('analysis_turns')::int AS bytes, count(*)::int AS jobs FROM analysis_jobs";
  const initial=(await pg.query(sizeSql)).rows[0];
  const selected:Row[]=[];
  const seen=new Set();
  let historical=0;
  const start=performance.now();
  for (const [i,slot] of actual.entries()){
    virtual=slot[3]!;
    const recent=i%4!==3;
    const job=await claimAnalysisJob(db,recent)??(recent?await claimAnalysisJob(db,false):undefined);
    assert.ok(job && !seen.has(job.window_id));
    seen.add(job.window_id);
    const [sid,end,created]=data[Number(job.window_id.slice(-12))-1];
    assert.ok(created<=virtual);
    selected.push([sid,end,created,virtual,null]);
    if(job.historical)historical++;
    await pg.query(`WITH d AS (DELETE FROM analysis_jobs WHERE window_id=$1 AND lease_id=$2 RETURNING window_id)
      INSERT INTO meta_results SELECT window_id FROM d`,[job.window_id,job.lease_id]);
  }
  const elapsed=performance.now()-start;
  const after=(await pg.query(sizeSql)).rows[0];
  console.log(JSON.stringify({cutoff,sha,records:data.length,created24h:data.filter(r=>r[2]>=-day).length,
    score:{n,missing,storedHigh,blendHigh,unscopedHigh,guardHigh,guardChanges,dropped,different,byCriterion,
      evidenceScenario:{scope:'Only if all matching Cisco security maxima came from eligible, unacknowledged port violations; no per-row proof in this export.',
        considered:cisco.length,storedHigh:cisco.filter(v=>v[1]>=0.8).length,withEvidence:withEvidence.filter(v=>v>=0.8).length}},
    queue:{note:'Actual completions versus new SQL selection at the same 1030 times. Assumes ready inputs and equal service cost. No AI timing simulation.',
      actual:stats(actual),simulated:stats(selected),historical,initial,after,selectionAndFinalizationMs:+elapsed.toFixed(1)}},null,2));
} finally {await pg.close()}
