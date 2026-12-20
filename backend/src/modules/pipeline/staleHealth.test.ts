import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calibratedOutcome, observedOutcome } from './outcomePolicy.js';

function sample(age: number, allowed = 285, extra = {}) {
  const detail = `status report is stale (no update within 285 seconds); observed report age ${age} seconds; allowed age ${allowed} seconds`;
  return '- - ' + JSON.stringify({
    event: 'service_health_transition', service: 'speech',
    summary: 'Speech-to-text: Needs attention: ' + detail, message: 'FAULT: ' + detail, ...extra,
  });
}

test('stale sender reports are present health faults even when the model predicts a future failure', () => {
  const observed = observedOutcome(sample(125818))!;
  assert.deepEqual(observed, { it_security:0,performance_degradation:0,failure_prediction:0,
    anomaly:0.4,compliance_audit:0,operational_risk:0.65 });
  assert.deepEqual(calibratedOutcome(sample(125818), {...observed, failure_prediction:0.9,anomaly:0.8}), observed);
  assert.equal(observedOutcome(sample(286))?.operational_risk,0.4);
  assert.equal(observedOutcome(sample(855))?.operational_risk,0.65);
});

test('contradictory, recovered or richer health messages remain available to the model', () => {
  for (const raw of [sample(285),sample(284),sample(900,280),sample(900,285,{recovered:true}),
    sample(900,285,{summary:'All clear'}),sample(900,285,{error:'permission denied'}),
    sample(900).replace('age 900','age 1200'),sample(900).slice(0,-5)]) {
    assert.equal(observedOutcome(raw),undefined);
  }
});
