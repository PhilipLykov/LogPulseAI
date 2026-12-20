// Run with node --import tsx bench/model-costs.ts. Only reads numeric aggregates.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {estimateCost,resolveModelPricing} from '../src/modules/llm/pricing.js';
import {DEFAULT_MODEL,QUESTION_MODEL,SUMMARY_ALTERNATIVE} from '../src/modules/llm/modelProfiles.js';

type Sample = {task:'per_event'|'meta';input:number;output:number;calls:number;estimatedUsd:number};
const data: {periodDays:number;model:string;rows:Sample[]} =
  JSON.parse(readFileSync(new URL('./usage-week.json',import.meta.url),'utf8'));
assert.equal(data.periodDays,7);
assert.equal(data.model,'gpt-5.6-luna');
assert.deepEqual(data.rows.map(row=>row.task),['per_event','meta']);
const previous=resolveModelPricing(data.model)!;
const round=(n:number)=>+n.toFixed(5);
const period=30/data.periodDays;
const sum=(list:number[])=>list.reduce((x,y)=>x+y,0);
function project(row:Sample) {
  const {input,output,estimatedUsd}=row;
  const price=(model:string,cached=0)=>estimateCost(input,output,model,cached)!;
  // Recover a possible cached count only if all cost differences came from
  // cached reads at the listed rate. This is explicitly not an observed count.
  const impliedCached=(price(data.model)-estimatedUsd)*1e6/(previous.input-previous.cachedInput!);
  assert.ok(impliedCached>=0 && impliedCached<=input);
  return {
    ...row,impliedCached:Math.round(impliedCached),
    oldUncached:price(data.model),newUncached:price(DEFAULT_MODEL),
    newSameCacheScenario:price(DEFAULT_MODEL,impliedCached),
    higherTierUncached:price(SUMMARY_ALTERNATIVE),
  };
}
const rows=data.rows.map(project);
const month=(key:'oldUncached'|'newUncached'|'estimatedUsd'|'newSameCacheScenario')=>
  sum(rows.map(row=>row[key]))*period;
const old=month('oldUncached'),current=month('newUncached');
const manual=(model:string)=>estimateCost(10000,1000,model)!;
console.log(JSON.stringify({
  assumptions:'Standard short text rates. Reprice the same seven-day input/output totals at 30/7, with no model output or throughput change. Excludes Ask AI, discovery, dedicated cache writes, fees, failed work and backlog drain. Stored estimates are not invoices. No provider requests.',
  sourceModel:data.model,currentModel:DEFAULT_MODEL,rows,
  cost30days:{
    previousNoCache:round(old),currentNoCache:round(current),savingsPct:round(100*(1-current/old)),
    priorStoredEstimate:round(month('estimatedUsd')),
    ifOnlyCacheExplainedPriorDiscount:round(month('newSameCacheScenario')),
    terraWindowsLunaEventsNoCache:round(period*sum(rows.map(r=>r.task==='meta'?r.higherTierUncached:r.newUncached))),
    uniformVolumeFactorAtBreakEvenNoCache:round(old/current),
  },
  manualExample:{observed:false,input:10000,output:1000,previousModel:'gpt-5.6-sol',nextModel:QUESTION_MODEL,
    previousUsd:manual('gpt-5.6-sol'),intermediateModel:SUMMARY_ALTERNATIVE,
    intermediateUsd:manual(SUMMARY_ALTERNATIVE),nextUsd:manual(QUESTION_MODEL)},
},null,2));
