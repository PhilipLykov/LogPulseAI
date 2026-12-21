import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareDistance } from './distance.js';

// Plain row DP for differential tests. No word arithmetic, bounds or trimming.
function reference(a: string, b: string, threshold: number) {
  const left = [...a], right = [...b];
  let row = Array.from({ length: left.length + 1 }, (_, i) => i);
  for (const ch of right) {
    const next = [row[0] + 1];
    for (let i = 1; i <= left.length; i++) {
      next[i] = Math.min(row[i] + 1, next[i-1] + 1, row[i-1] + Number(left[i-1] !== ch));
    }
    row = next;
  }
  const changes = row[left.length];
  const size = Math.max(1, left.length, right.length);
  return changes * 100 / size <= threshold
    ? { changes, percent: Math.round(changes * 10000 / size) / 100 }
    : null;
}

test('thresholds use the longer Unicode message, including case and whitespace', () => {
  for (const invalid of [NaN, -1, 20.001, Infinity]) {
    assert.throws(() => prepareDistance('anchor', invalid), RangeError);
  }
  const zero = { changes: 0, percent: 0 };
  const one = { changes: 1, percent: 20 };
  assert.deepEqual(prepareDistance('', 20)(''), zero);
  assert.equal(prepareDistance('', 20)('a'), null);
  assert.equal(prepareDistance('aa', 20)(''), null);
  assert.deepEqual(prepareDistance('Ab Cd', 0)('Ab Cd'), zero);
  assert.equal(prepareDistance('Ab Cd', 0)('ab Cd'), null);
  assert.equal(prepareDistance('Ab Cd', 0)('Ab\tCd'), null);
  assert.equal(prepareDistance('Ab Cd', 19.99)('ab Cd'), null);
  assert.deepEqual(prepareDistance('Ab Cd', 20)('ab Cd'), one);
  assert.deepEqual(prepareDistance('🙂Ж🎓🎥Л', 20)('😃Ж🎓🎥Л'), one);
  assert.deepEqual(prepareDistance('порт', 20)('порт1'), one);
  assert.deepEqual(prepareDistance('порт1', 20)('порт'), one);
  assert.equal(prepareDistance('🎓🎓🎓🎓', 20)('🎓🎓🎓🎥'), null);
  assert.equal(prepareDistance('abcdé', 20)('abcde\u0301'), null);
  assert.equal(prepareDistance('abcdе', 20)('abcdЕ '), null);
});

test('numbers, users, states and arbitrary punctuation remain literal', () => {
  const log = '☁ NODE-7: interface/05 changed state to down. owner=Мария (abc?) [a-z]*';
  const compare = prepareDistance(log, 20);
  for (const other of [
    log.replace('/05','/87'), log.replace('Мария','Ava'), log.replace('down','up'),
    log.replace('NODE-7', 'node#15').replace('☁','⚡'), log.replace(' (abc?) [a-z]*', ''),
    'A completely different observation', log, log + '   ', log.replace('owner=', 'owner=🧐'),
  ]) {
    assert.deepEqual(compare(other), reference(log, other, 20));
  }
});

test('the displayed 20.00% must never admit a change over budget at the length cap', () => {
  // 819 / 4094 rounds to 20.00% but exceeds the inclusive 20% cutoff.
  for (const n of [4094, 4095, 4096]) {
    const compare = prepareDistance('a'.repeat(n), 20);
    const different = 'baaaa'.repeat(818) + 'b' + 'a'.repeat(n - 4091);
    const expected = n === 4094 ? null : { changes: 819, percent: 20 };
    assert.deepEqual(compare(different), expected);
    assert.deepEqual(compare('a'.repeat(n - 819)), expected);
    assert.equal(compare('a'.repeat(n + 1100)), null);
  }
});

test('word boundaries, edits at both ends and reused buffers agree with row DP', () => {
  let state = 8934221;
  const random = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state * limit / 4294967296);
  };
  const alphabet = [...'ababc123 4💡🤔Порт:'];
  const token = () => alphabet[random(alphabet.length)];
  for (const length of [4, 5, 10, 20, 31, 32, 33, 62, 63, 64, 65, 95, 96, 97, 129, 199, 256, 321]) {
    const a = Array.from({ length }, token).join('');
    for (const threshold of [5, 10, 15, 20]) {
      const compare = prepareDistance(a, threshold);
      for (let trial = 0; trial < 18; trial++) {
        const candidate = [...a];
        const edits = 1 + random(Math.ceil(length * (threshold + 6) / 100));
        for (let j = 0; j < edits; j++) {
          const pos = random(candidate.length + 1);
          const op = random(3);
          candidate.splice(pos, op === 0 ? 0 : 1, ...(op === 1 ? [] : [token()]));
        }
        const b = candidate.join('');
        assert.deepEqual(compare(b), reference(a, b, threshold), JSON.stringify({ a, b, threshold }));
      }
      assert.deepEqual(compare(a), { changes: 0, percent: 0 });
    }
  }
});
