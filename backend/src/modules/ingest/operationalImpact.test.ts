import test from 'node:test';
import assert from 'node:assert/strict';
import { measuredReturn, operationalImpact } from './operationalImpact.js';
import { normalizeEntry } from './normalize.js';
import { observedOutcome } from '../pipeline/outcomePolicy.js';

const replicas = { resource: 'store-primary', available_replicas: 2, required_replicas: 2, total_replicas: 3 };
const capacity = { resource: 'queue:alpha', remaining_units: 601, consumption_per_second: 2, response_seconds: 300 };
const program = 'monitor[326]';

test('measurements survive normalization and preserve scope through scoring and recovery', () => {
  const cases = [
    [{ ...replicas, available_replicas: 0 }, 'service_unavailable', undefined],
    [{ ...replicas, available_replicas: 1 }, 'quorum_lost', undefined],
    [replicas, undefined, ['service_unavailable', 'quorum_lost']],
    [{ ...replicas, available_replicas: 3 }, undefined, ['service_unavailable', 'quorum_lost']],
    [{ ...capacity, remaining_units: 600 }, 'capacity_deadline', undefined],
    [{ ...capacity, remaining_units: 0 }, 'capacity_deadline', undefined],
    [capacity, undefined, ['capacity_deadline']],
  ] as const;
  for (const [record, kind, kinds] of cases) {
    const raw = JSON.stringify(record);
    const event = normalizeEntry({ message: ' ' + raw + ' ', program, severity:'info', host:'monitoring' })!;
    assert.equal(event.message, raw);
    assert.equal(event.program, program);
    const impact = operationalImpact(event.message, event.program);
    const outcome = observedOutcome(event.message, event.program);
    assert.equal(impact?.kind, kind);
    if (impact) {
      assert.equal(impact.resource, record.resource);
      assert.equal(outcome?.[impact.criterion], impact.score);
    } else assert.equal(outcome, undefined);
    assert.deepEqual(measuredReturn(event.message, event.program),
      kinds ? { resource:record.resource, kinds } : undefined);
  }
});

test('only an explicit current valid report can resolve the measured condition', () => {
  const bad = [
    {...replicas, required_replicas:0},
    {...replicas, available_replicas:4},
    {...replicas, required_replicas:4},
    {...replicas, simulated:true},
    {...replicas, resource:'../bad'},
    {...capacity, response_seconds:0},
    {...capacity, remaining_units:-1},
    {...capacity, consumption_per_second:0},
    {...capacity, consumption_per_second:'2'},
    {...capacity, consumption_per_second:-1},
    {...capacity, remaining_units:1e15},
    {...capacity, response_seconds:0.5},
    {...capacity, status:'ok'},
    {...capacity, available_replicas:3},
  ];
  const raw = JSON.stringify(capacity);
  for (const message of [
    ...bad.map(e => JSON.stringify(e)),
    raw.replace('remaining_units','consumption_per_second'),
    raw.replace('remaining_units','resource'),
    raw.replace('601','0601'),
    raw.replace('601','6e3'),
    raw.slice(0,-1) + ',"response_seconds":20}',
    raw.slice(0,-1),
    '[replay] ' + raw,
    raw + '\n' + raw,
    'INFO: everything recovered',
  ]) {
    assert.equal(measuredReturn(message, program), undefined, message);
    assert.equal(operationalImpact(message, program), undefined, message);
  }
  for (const sender of [null,undefined,'','-','unknown','unknown[3]','replay','simulator','monitor-demo','echo[0]']) {
    assert.equal(measuredReturn(raw,sender), undefined);
  }
  assert.equal(measuredReturn(raw.replace('queue:alpha', 'unknown'),program), undefined);
  const spaced = '{ "total_replicas": 3, "resource": "edge", "available_replicas": 2, "required_replicas": 2 }';
  assert.deepEqual(measuredReturn(spaced, program), {resource:'edge',kinds:['service_unavailable','quorum_lost']});
});
