import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CRITERIA_SLUGS } from '../../types/index.js';
import { buildScoringPrompt, decodeEventScores, OpenAiAdapter } from './adapter.js';

const values = [0.8, 0.1, 0, 0.3, 0.7, 1];
const named = Object.fromEntries(CRITERIA_SLUGS.map((slug, index) => [slug, values[index]]));
const tuple = [1, ...values];
const object = { event_id: 1, ...named };

test('compact rows follow criterion order and map by event_id, with explicit object fallback', () => {
  const result = decodeEventScores({ scores: [[2, 1, 0, 0, 0, 0, 0], tuple] }, 2, true);
  assert.deepEqual(result[0], named);
  assert.equal(result[1].it_security, 1);
  assert.equal(result[1].operational_risk, 0);
  assert.deepEqual(decodeEventScores({ scores: [object] }, 1, true), [named]);
  assert.throws(() => decodeEventScores({ scores: [tuple] }, 1));
  assert.deepEqual(decodeEventScores(named, 1), [named]);
});

test('reject missing, ambiguous or malformed compact rows, including single-event responses', () => {
  for (const id of ['1', 1.1, 2, 0, -1, null, true, undefined]) {
    assert.throws(() => decodeEventScores({ scores: [[id, ...values]] }, 1, true));
    assert.throws(() => decodeEventScores({ scores: [{ ...object, event_id: id }] }, 1, true));
  }
  for (const v of [0.01 - 0.02, 80, Infinity, NaN, true, null, '0.8', undefined]) {
    assert.throws(() => decodeEventScores({ scores: [[1, v, ...values.slice(1)]] }, 1, true));
  }
  for (const scores of [[values], [[...tuple, 0]], [named], []]) {
    assert.throws(() => decodeEventScores({ scores }, 1, true));
  }
  for (const scores of [[tuple, tuple], [tuple], [tuple, { ...object, event_id: 2 }]]) {
    assert.throws(() => decodeEventScores({ scores }, 2, true));
  }
  assert.throws(() => decodeEventScores([tuple], 1, true));
});

test('only explicitly enabled Luna scoring changes format, preserving custom guidance', async t => {
  const previous = process.env.LOGPULSE_COMPACT_SCORES;
  t.after(() => {
    if (previous === undefined) delete process.env.LOGPULSE_COMPACT_SCORES;
    else process.env.LOGPULSE_COMPACT_SCORES = previous;
  });
  let prompt = '';
  let row: unknown = object;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    prompt = body.messages[0].content;
    const content = JSON.stringify({ scores: [row] });
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  });
  const adapter = new OpenAiAdapter({ apiKey: 'mock', model: 'gpt-6-luna', baseUrl: 'https://test.invalid' });
  const run = async (systemPrompt?: string, modelOverride?: string) => {
    const { scores } = await adapter.scoreEvents([{ message: 'example' }], '', [], { systemPrompt, modelOverride });
    assert.deepEqual(scores, [named]);
    return prompt;
  };
  delete process.env.LOGPULSE_COMPACT_SCORES;
  const legacy = await run();
  assert.match(legacy, /array of objects/);
  process.env.LOGPULSE_COMPACT_SCORES = 'true';
  assert.equal(await run(), legacy);
  process.env.LOGPULSE_COMPACT_SCORES = '1';
  assert.equal(await run(undefined, 'gpt-6.1-terra'), legacy);
  row = tuple;
  const compact = await run(buildScoringPrompt({ anomaly: 'My anomaly policy.' }));
  assert.match(compact, /My anomaly policy\./);
  assert.doesNotMatch(compact, /array of objects|Each object must contain|"event_id":/);
  assert.ok(compact.includes('[event_id, ' + CRITERIA_SLUGS.join(', ') + ']'));
  assert.match(compact, /from 0 to 1 inclusive/);
  const example = JSON.parse(compact.split('\n').at(-1)!);
  assert.equal(decodeEventScores(example, 2, true)[0].it_security, 0.8);
  adapter.updateConfig({ model: 'gpt-6.1-terra' });
  row = object;
  const custom = await run('My custom scoring policy.', ' gpt-6-luna ');
  assert.ok(custom.startsWith('My custom scoring policy.'));
  assert.match(custom, /overrides any earlier format/);
  assert.ok(custom.includes('{"scores":[['));
});
