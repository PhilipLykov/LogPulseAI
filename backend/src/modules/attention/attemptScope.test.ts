import assert from 'node:assert/strict';
import {test} from 'node:test';
import {groundAttempt, scopedAttempt} from './attemptScope.js';
import type {WindowEvidence} from '../../services/EventSource.js';
import type {MetaAnalysisResult} from '../llm/adapter.js';
import {calculateEffectiveScore} from '../pipeline/systemScore.js';

const scores={performance_degradation:.8,operational_risk:.5,anomaly:0,failure_prediction:0,it_security:0,compliance_audit:0};
const meta=():MetaAnalysisResult=>({meta_scores:{...scores},summary:'Unavailable',findings:[],findingsFlat:[],
  resolvedFindingIndices:[],resolvedFindings:[],stillActiveFindingIndices:[]});
const job=(id:string)=>JSON.stringify({queue:'batch',job_id:id,target:'cloud',status:'retrying'});
const mail='AF500C32: to=<agent@example.invalid>, relay=none, delay=132966, dsn=4.4.1, status=deferred (timeout)';
const sample=(message:string,program='batch'):WindowEvidence=>({active:1,pending:0,allRoutineLevels:true,
  maxima:{...scores},examples:[{message,program,id:'one',count:1,originIndex:1,sourceId:'s',acknowledged:false,scores:{...scores}}]});

test('queue age is not system duration. Independent formats have the same effect without modifying event scores',()=>{
  for(const data of [sample(mail,'postfix/smtp'),sample(job('one'))]) {
    const proof=scopedAttempt(data)!;
    const result=meta();
    assert.equal(groundAttempt(result,proof,data.examples),true);
    assert.equal(result.meta_scores.performance_degradation,.6);
    assert.equal(data.maxima.performance_degradation,.8);
    assert.equal(calculateEffectiveScore(result.meta_scores.performance_degradation,.8,{mode:'guarded',wMeta:.7}),.66);
    assert.match(result.summary,/one operation/);
    assert.deepEqual(result.key_event_ids,['one']);
    const urgent=meta();
    urgent.meta_scores.failure_prediction=.95;
    assert.equal(groundAttempt(urgent,proof,data.examples),false);
    assert.equal(urgent.meta_scores.performance_degradation,.8);
    const independent=meta();
    independent.findings=[{text:'Security incident',severity:'critical',event_refs:[1]}];
    assert.equal(groundAttempt(independent,proof,data.examples),false);
  }
});
test('scope requires full coverage, confirmed identity and a single task across all elevated records',()=>{
  const data=sample(job('one'));
  const row=data.examples[0];
  assert.equal(scopedAttempt({...data,active:2}),undefined);
  assert.equal(scopedAttempt({...data,active:2,examples:[{...row,count:2}]}),undefined);
  assert.equal(scopedAttempt({...data,allRoutineLevels:false}),undefined);
  assert.equal(scopedAttempt({...data,maxima:{...scores,it_security:.9}}),undefined);
  assert.equal(scopedAttempt({...data,unassessed:1}),undefined);
  assert.equal(scopedAttempt(sample('Status: retrying')),undefined);
  assert.equal(scopedAttempt(sample(job('one').replace('retrying','failed'))),undefined);
  for(const other of [{originIndex:2},{sourceId:'other'},{message:job('two')},{message:'Service disabled'}]) {
    assert.equal(scopedAttempt({...data,active:2,examples:[row,{...row,id:'two',...other}]}),undefined);
  }
  assert.equal(scopedAttempt({...data,active:2,examples:[row,{...row,id:'two'}]})!.size,2);
});
