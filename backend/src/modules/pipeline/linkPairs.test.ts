import test from 'node:test';
import assert from 'node:assert/strict';
import { linkPairs, linkObservations } from './linkPairs.js';

const line = '%LINK-3-UPDOWN: Interface GigabitEthernet1/0/7, changed state to ';
const down = { id: 'a', host: 'access', sourceId: 's', originIndex: 1, message: line + 'down',
  timestamp: '2026-01-02T00:00:00Z', acknowledged: false, count: 1, scores: {} };
const up = { ...down, id: 'b', message: line + 'up', timestamp: '2026-01-02T00:02:00Z' };

test('a single short pair is evidence of two transitions, including when the prompt is reordered', () => {
  const pairs = linkPairs([up, down]);
  assert.deepEqual(linkObservations([up,down], pairs), [{ start: 2, end: 1, elapsedMs: 120000 }]);
  assert.deepEqual(linkObservations([down], pairs), []);
});

test('never infer a recovery across devices, directions, administrative states, layers or duplicate groups', () => {
  for (const patch of [
    { host: 'other' }, { host: '' }, { sourceId: 'other' }, { originIndex: 2 }, { count: 2 },
    { acknowledged: true }, { timestamp: down.timestamp }, { timestamp: '2026-01-02T00:02:01Z' },
    { timestamp: '2026-01-01T23:59:59Z' }, { message: up.message.replace('/7', '/8') },
    { message: line + 'administratively down' }, { message: line + 'down' },
    { message: up.message.replace('LINK-3', 'LINEPROTO-5') },
    { message: '%PORT_SECURITY-2-PSECURE_VIOLATION: Security violation occurred' },
  ]) assert.deepEqual(linkPairs([down,{ ...up,...patch }]), []);
  assert.deepEqual(linkPairs([down,up,down]), []);
});
