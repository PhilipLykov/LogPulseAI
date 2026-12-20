import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeModelId,
  resolveModelPricing,
  estimateCost,
  parseTokenUsage,
} from './pricing.js';

describe('normalizeModelId', () => {
  it('strips OpenRouter prefixes and snapshot dates', () => {
    assert.equal(normalizeModelId('openai/gpt-5-mini-2025-08-07'), 'gpt-5-mini');
    assert.equal(normalizeModelId('GPT-5.4-mini'), 'gpt-5.4-mini');
  });
});

describe('resolveModelPricing', () => {
  it('prices exact catalog ids', () => {
    const mini = resolveModelPricing('gpt-5-mini');
    assert.equal(mini?.input, 0.25);
    assert.equal(mini?.output, 2.00);
  });

  it('prices prefixed and dated ids that previously stored null cost', () => {
    const dated = resolveModelPricing('openai/gpt-5-mini-2025-08-07');
    assert.equal(dated?.input, 0.25);
    const four = resolveModelPricing('gpt-5.4-mini');
    assert.equal(four?.input, 0.75);
    assert.equal(four?.output, 4.50);
  });

  it('prices gpt-5.6 as Sol and does not price Luna as Sol', () => {
    const alias = resolveModelPricing('gpt-5.6');
    const sol = resolveModelPricing('gpt-5.6-sol');
    const luna = resolveModelPricing('gpt-5.6-luna');
    const terra = resolveModelPricing('gpt-5.6-terra');
    assert.equal(alias?.input, 5.00);
    assert.equal(alias?.output, 30.00);
    assert.equal(sol?.input, 5.00);
    assert.equal(sol?.cachedInput, 0.50);
    assert.deepEqual(sol, alias);
    assert.equal(luna?.input, 0.20);
    assert.equal(terra?.input, 2.00);
    assert.notEqual(luna?.input, sol?.input);
  });

  it('does not price gpt-5.4 at gpt-5 rates', () => {
    const p54 = resolveModelPricing('gpt-5.4');
    const p5 = resolveModelPricing('gpt-5');
    assert.equal(p54?.input, 2.50);
    assert.equal(p5?.input, 1.25);
    assert.notEqual(p54?.input, p5?.input);
  });

  it('returns null for unknown ids', () => {
    assert.equal(resolveModelPricing('llama3.1:8b'), null);
    assert.equal(resolveModelPricing(''), null);
  });
});

describe('estimateCost', () => {
  it('uses USD per million tokens', () => {
    const cost = estimateCost(1_000_000, 1_000_000, 'gpt-5-mini');
    assert.equal(cost, 0.25 + 2.00);
  });

  it('applies cached input at the catalog cached rate', () => {
    const full = estimateCost(1_000_000, 0, 'gpt-5-mini', 0);
    const cached = estimateCost(1_000_000, 0, 'gpt-5-mini', 1_000_000);
    assert.equal(full, 0.25);
    assert.equal(cached, 0.025);
  });

  it('returns null when the model is not in the catalog', () => {
    assert.equal(estimateCost(100, 100, 'local-ollama'), null);
  });
});

describe('parseTokenUsage', () => {
  it('reads Chat Completions prompt_tokens and completion_tokens', () => {
    const u = parseTokenUsage({ prompt_tokens: 10, completion_tokens: 20 });
    assert.deepEqual(u, { tokenInput: 10, tokenOutput: 20, tokenCached: 0 });
  });

  it('reads Responses API input_tokens and output_tokens', () => {
    const u = parseTokenUsage({ input_tokens: 3, output_tokens: 4 });
    assert.equal(u.tokenInput, 3);
    assert.equal(u.tokenOutput, 4);
  });

  it('adds reasoning tokens when they exceed completion_tokens', () => {
    const u = parseTokenUsage({
      prompt_tokens: 8,
      completion_tokens: 2,
      completion_tokens_details: { reasoning_tokens: 40 },
    });
    assert.equal(u.tokenOutput, 42);
  });

  it('does not double-count OpenAI reasoning already inside completion_tokens', () => {
    const u = parseTokenUsage({
      prompt_tokens: 8,
      completion_tokens: 50,
      completion_tokens_details: { reasoning_tokens: 40 },
    });
    assert.equal(u.tokenOutput, 50);
  });

  it('reads cached input tokens', () => {
    const u = parseTokenUsage({
      prompt_tokens: 100,
      completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 80 },
    });
    assert.equal(u.tokenCached, 80);
  });
});

describe('Standard text tariffs, 2026-12-19', () => {
  const rates: [string, number, number, number][] = [
    ['gpt-6-luna',0.10,0.01,0.50], ['gpt-6.1-terra',1,0.05,5],
    ['gpt-6-sol',2,0.20,10], ['gpt-6.1-sol',2,0.10,10], ['gpt-6.2-sol',2,0.10,10],
    ['gpt-6-astra',10,1,50], ['gpt-6.2-astra',8,0.40,40], ['gpt-6.3-astra',8,0.40,40],
    ['gpt-6-cyber',20,2,100], ['gpt-6-rosalind',10,1,50],
    ['gpt-6.2-astra-law',8,0.40,40], ['gpt-6.2-astra-healthcare',8,0.40,40],
    ['gpt-6.3-astra-healthcare',8,0.40,40],
    ['gpt-5.6-luna',0.20,0.02,1.20], ['gpt-5.6-sol',5,0.50,30], ['gpt-5.6-terra',2,0.20,12],
  ];
  for (const [name, input, cached, output] of rates) {
    it(name + ' prices the entire request on either side of the threshold', () => {
      const id = 'openai/' + name + '-2026-12-19';
      for(const n of [272000,272001]) {
        const factor = n > 272000 ? 2 : 1;
        const outputFactor = n > 272000 ? 1.5 : 1;
        const expected = ((n-200000)*input*factor + 200000*cached*factor + 5000*output*outputFactor)/1e6;
        assert.ok(Math.abs(estimateCost(n,5000,id,200000,true)! - expected) < 1e-10);
      }
      assert.equal(estimateCost(1e6,0,name,1e6),cached);
    });
  }
  it('preserves the actual chat-latest id and normalizes other latest snapshots', () => {
    assert.equal(estimateCost(10000,1000,'chat-latest'),0.08);
    assert.equal(estimateCost(10000,1000,'gpt-6.2-sol-latest'),0.03);
    assert.equal(estimateCost(10000,1000,'gpt-6.1-terra'),0.015);
    assert.equal(estimateCost(1e6,0,'gpt-5.4-nano'),0.20);
    assert.equal(estimateCost(1e6,0,'gpt-5.4-pro'),30);
  });
});
