import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCriteria, decodeEventScores } from './adapter.js';
import { CRITERIA_SLUGS } from '../../types/index.js';

const zero = Object.fromEntries(CRITERIA_SLUGS.map(slug => [slug, 0]));
const row = { ...zero, event_id: 1 };
test('scores map by explicit local ID, never by reply order', () => {
  const scores = decodeEventScores({scores: [{...row, event_id: 2, operational_risk: 0.88}, row]}, 2);
  assert.deepEqual(scores[0], zero);
  assert.equal(scores[1].operational_risk, 0.88);
  assert.deepEqual(decodeEventScores(zero, 1), [zero]);
});
test('partial responses, ambiguous IDs and malformed criteria do not become healthy scores', () => {
  for (const payload of [{}, null, [], [row], [row,row], [zero,zero], [row, {...row,event_id:3}], [row, {...row,event_id:2},row]]) {
    assert.throws(() => decodeEventScores(payload, 2));
  }
  for (const value of [NaN,Infinity,null,undefined,'0',true,-0.001,1.1]) {
    assert.throws(() => decodeCriteria({...zero, it_security:value}));
  }
  assert.throws(() => decodeCriteria({it_security:0.5}));
  assert.deepEqual(decodeCriteria(zero), zero);
});
