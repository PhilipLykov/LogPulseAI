import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { billedUsage, OpenAiAdapter } from './adapter.js';
import { classifyLlmException, LlmRequestError } from './llmErrors.js';
import { CRITERIA_SLUGS } from '../../types/index.js';

const secret = 'private-provider-and-event-content';
const usage = { prompt_tokens: 220, completion_tokens: 31, prompt_tokens_details: { cached_tokens: 100 } };
const expected = { model: 'override', token_input: 220, token_output: 31, token_cached: 100, request_count: 1 };
const scores = Object.fromEntries(CRITERIA_SLUGS.map(key => [key, 0.1]));
const events = [{ message: secret }, { message: 'example' }];
const options = { modelOverride: ' override ' };
const adapter = new OpenAiAdapter({ apiKey: secret, baseUrl: 'https://test.invalid', model: 'default' });
const score = () => adapter.scoreEvents(events, '', [], options);
const meta = () => adapter.metaAnalyze(events, '', [], undefined, options);
const reply = (content: string) => ({ choices: [{ finish_reason: 'stop', message: { content } }], usage });

function provider(t: TestContext) {
  let response: unknown;
  let status = 200;
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(response, { status }));
  return {
    send(data: unknown, code = 200) { response = data; status = code; },
    calls: () => mock.mock.callCount(),
  };
}

async function reject(call: () => Promise<unknown>) {
  const error = await call().then(() => assert.fail('unexpected valid assessment'), (e: unknown) => e);
  assert.ok(error instanceof LlmRequestError);
  assert.equal(classifyLlmException(error), error);
  assert.ok(!inspect(error, { showHidden: true }).includes(secret));
  assert.ok(!JSON.stringify(error).includes(secret));
  return error;
}

test('rejected completions retain reported costs for both tasks without logging provider content', async t => {
  const api = provider(t);
  const invalid = [
    { choices: [], usage },
    reply('   '),
    { choices: [{ finish_reason: 'length', message: { content: secret } }], usage },
    { choices: [{ finish_reason: 'stop', message: { refusal: secret, content: '{}' } }], usage },
    reply('{' + secret),
    reply(JSON.stringify({ scores: [{ event_id: 1, ...scores }, { event_id: 1, ...scores }], meta_scores: {} })),
  ];
  for (const data of invalid) {
    api.send(data);
    for (const call of [score, meta]) {
      const error = await reject(call);
      assert.equal(error.kind, 'unknown');
      assert.equal(error.retryable, false);
      const billed = billedUsage(error);
      assert.deepEqual(billed, expected);
      billed.token_input = 0;
      assert.deepEqual(billedUsage(error), expected);
    }
  }
  assert.equal(api.calls(), invalid.length * 2);
});

test('absent, partial and malformed counters do not produce a billed failure', async t => {
  const api = provider(t);
  for (const reported of [undefined, {}, null, { total_tokens: 90 }, { prompt_tokens: 20 },
    { prompt_tokens: 0, completion_tokens: 0 }, { ...usage, completion_tokens: -1 },
    { ...usage, completion_tokens: 1.5 }, { ...usage, completion_tokens: '20' },
    { ...usage, prompt_tokens: 1 }, { ...usage, prompt_tokens: true },
    { ...usage, prompt_tokens: Number.MAX_SAFE_INTEGER }]) {
    api.send({ ...reply('[]'), usage: reported });
    assert.equal(billedUsage(await reject(score)), undefined);
  }
  assert.equal(billedUsage({ usage }), undefined);
  assert.equal(billedUsage(null), undefined);
  api.send({ choices: [], usage: { input_tokens: 5, output_tokens: 0 } });
  assert.deepEqual(billedUsage(await reject(meta)),
    { model: 'override', token_input: 5, token_output: 0, token_cached: 0, request_count: 1 });
});

test('HTTP classification survives redaction, and an explicitly metered attempt is not retried internally', async t => {
  const api = provider(t);
  api.send({ error: { code: 'insufficient_quota', message: secret } }, 429);
  const quota = await reject(meta);
  assert.equal(quota.kind, 'quota');
  assert.equal(quota.status, 429);
  assert.equal(billedUsage(quota), undefined);
  api.send({ error: { message: secret }, usage }, 503);
  const transient = await reject(score);
  assert.equal(transient.kind, 'transient');
  assert.equal(transient.status, 503);
  assert.equal(transient.retryable, true);
  assert.deepEqual(billedUsage(transient), expected);
  assert.equal(api.calls(), 2);
});

test('successful responses use only the usual result path', async t => {
  const api = provider(t);
  api.send(reply(JSON.stringify({ scores: [1,2].map(event_id => ({ event_id, ...scores })), meta_scores: scores })));
  for (const call of [score, meta]) {
    const result = await call();
    assert.deepEqual(result.usage, expected);
    assert.equal(billedUsage(result), undefined);
    assert.equal('reported' in result, false);
  }
});
