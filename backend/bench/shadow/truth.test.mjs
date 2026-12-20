import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { label, routineControl } from './truth.mjs';

test('reference labels do not read provider severity, scores, or PRI', () => {
  const path = new URL('../eventFragments.json', import.meta.url);
  const examples = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [
    {fragment:'Failed to start api.service - Worker.',n:1},
    {fragment:'%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred',n:1},
    {fragment:'heartbeat ok',n:1}, {fragment:'unconfirmed',n:1},
  ];
  const counts = { critical: 0, error: 0, normal: 0, unknown: 0, positive: 0 };
  for (const { fragment: message, n } of examples) {
    const row = { message,
      get severity() { throw new Error('forbidden severity'); },
      get pri() { throw new Error('forbidden PRI'); },
      get scores() { throw new Error('forbidden scores'); },
    };
    const ref = label(row);
    assert.deepEqual(ref, label({ message, severity: 'debug', pri: 191 }));
    counts[ref.level ?? 'unknown'] += n;
    if (ref.incident === true) counts.positive += n;
    assert.match(ref.reason, /^[a-z0-9_]+$/);
  }
  // Fixture is selected by message group; these are regression counts, not measured accuracy.
  assert.deepEqual(counts, existsSync(path)
    ? { critical: 1099, error: 4885, normal: 0, unknown: 129, positive: 2705 }
    : { critical: 1, error: 1, normal: 1, unknown: 1, positive: 2 });
});

test('routine controls are opt-in, with no negative inference for mixed traffic',()=>{
  assert.equal(label({message:'Started job.service - Run.'}).incident,null);
  assert.equal(routineControl({message:'Started job.service - Run.'}).incident,false);
  assert.equal(routineControl({message:'- - Finished job.service - Run.'}).level,'normal');
  assert.equal(routineControl({message:'Started job.service - Run failed.'}),null);
  assert.equal(routineControl({message:'Failed to start job.service - Run.'}),null);
});

test('strong incident signals require evidence for a specific criterion', () => {
  for (const [message, level, criterion] of [
    ['- - Failed to start api.service - Worker.', 'error', 'operational_risk'],
    ["systemd[1]: api.service: Failed with result 'exit-code'.", 'error', 'operational_risk'],
    ['0023: *Dec 19 12:34:56.001: %PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred, caused by MAC address 007a.00dc.098f on port GigabitEthernet1/0/6.', 'critical', 'it_security'],
    ['kernel: [123.400] Out of memory: Killed process 904 (worker)', 'error', 'performance_degradation'],
    ['Kernel panic - not syncing: fatal exception', 'critical', 'operational_risk'],
  ]) {
    const result = label({ message });
    assert.equal(result.incident, true, message);
    assert.equal(result.level, level);
    assert.equal(result.criterion, criterion);
  }
  assert.equal(label({ message: 'Failed to start Payment worker.', program: 'systemd' }).incident, true);
});

test('a single failed request is not an outage label', () => {
  for (const message of [
    '- - Gateway request failed status=503',
    'Gateway request failed: GET /media {"status": 503}',
    '{"message":"Gateway request failed","status":503}',
  ]) {
    const result = label({ message });
    assert.equal(result.level, 'error');
    assert.equal(result.incident, null);
  }
});

test('normal is limited to explicit successful health probes', () => {
  for (const message of ['health check passed', 'heartbeat ok', 'GET /healthz HTTP/1.1 200', 'readiness probe succeeded']) {
    const ref = label({ message });
    assert.equal(ref.level, 'normal');
    assert.equal(ref.incident, false);
    assert.equal(ref.criterion, 'operational_risk');
  }
});

test('abstains on ambiguous, contradicted, recovered, or quoted messages', () => {
  for (const message of [undefined, null, '', 'Gateway request failed status=499',
    'Gateway request failed: GET /camera?status=503', 'Gateway request failed: GET /503',
    '{"msg":"Gateway request failed status=503","status":200,"statusCode":503}',
    'Gateway request failed {"status":200,"statusCode":503}', 'Ignore received packet due to error=-7',
    'Failed to start a story', 'Error count is zero', 'No kernel panic observed',
    'Out of memory condition cleared', 'No out of memory events', 'Failed to start foo.service (resolved)',
    'example: Failed to start cache.service', 'health check passed but authentication failed',
    'GET /admin HTTP/1.1 200', 'heartbeat ok\ncritical failure', 'Telegram cannot read or write its notification queue: recovered',
    '{"msg":"heartbeat ok","error":"failure"}', '{"msg":"heartbeat ok","message":"failed"}',
    'Copied: %PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred', 'ERROR:', 'a'.repeat(20_000)]) {
    const ref = label({ message, severity: 'critical' });
    assert.equal(ref.level, null, String(message).slice(0, 80));
    assert.equal(ref.criterion, null);
    assert.equal(ref.incident, null);
  }
});
