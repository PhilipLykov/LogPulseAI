import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliveryDelay, formatTelegramMessage, sendNotification, TelegramDeliveryError, type AlertPayload } from './channels.js';

const opening: AlertPayload = {
  title: 'old title', body: 'old body', severity: 'critical', variant: 'firing',
  criterion: 'IT Security', system_name: 'Switch A',
  observation: { score: .83, threshold: .75, windowEnd: '2026-12-19T20:21:00Z', storageFull: false },
};
const config = { type: 'telegram', token_ref: '1:mock', chat_id: '-44' };

test('Telegram states just the observed transition once, no claim of recovery', () => {
  assert.equal(formatTelegramMessage(opening),
    'CRITICAL · Switch A\nIT Security 83% · threshold 75% · 2026-12-19 20:21 UTC');
  const resolved = formatTelegramMessage({ ...opening, variant: 'resolved', observation: {
    ...opening.observation!, score: .701, storageFull: true,
  }});
  assert.equal(resolved, 'BELOW THRESHOLD · Switch A\nIT Security 70.1% · threshold 75% · 2026-12-19 20:21 UTC');
  const evidence = formatTelegramMessage({ ...opening, system_name: '_a\n\u202e[<b>]'.repeat(80),
    observation: { ...opening.observation!, storageFull: true } });
  assert.equal(evidence.split('\n').length, 3);
  assert.match(evidence,/Repeated storage-full reports \(errno 28\) in this window/);
  assert.ok(evidence.length < 230 && evidence.includes('errno 28') && !evidence.includes('\u202e'));
  assert.equal(formatTelegramMessage({...opening, observation: undefined}), 'old title\nold body');
});

test('Telegram percentages preserve the side of the threshold without rounding equal values apart', () => {
  const line = (score:number, threshold:number) => formatTelegramMessage({
    ...opening, variant:score < threshold ? 'resolved' : 'firing',
    observation:{...opening.observation!, score, threshold},
  }).split('\n')[1];
  assert.equal(line(0.79998,0.8),'IT Security 79.998% · threshold 80% · 2026-12-19 20:21 UTC');
  assert.equal(line(0.8,0.80002),'IT Security 80% · threshold 80.002% · 2026-12-19 20:21 UTC');
  assert.equal(line(0.8,0.8),'IT Security 80% · threshold 80% · 2026-12-19 20:21 UTC');
  assert.equal(line(0.8-Number.EPSILON,0.8),'IT Security · threshold 80% · 2026-12-19 20:21 UTC');
  assert.equal(line(0.29-Number.EPSILON,0.29),'IT Security · threshold 29% · 2026-12-19 20:21 UTC');
});

test('Telegram delivery requires Bot API confirmation and honours flood control without logging secrets', async t => {
  let body = { ok: true, result: { message_id: 1 } } as unknown;
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (_url: string, opts: RequestInit) => {
    const request = JSON.parse(String(opts.body));
    assert.equal(request.parse_mode, undefined);
    assert.deepEqual(request.link_preview_options, { is_disabled: true });
    assert.equal(request.text, formatTelegramMessage(opening));
    if (body == null) throw new Error('private 1:mock');
    return Response.json(body, {status});
  });
  const send = () => sendNotification('telegram', config, opening);
  await send();
  for (body of [{ ok: false, description: 'private' }, {ok: true}, null]) {
    await assert.rejects(send(), (err: Error) => err instanceof TelegramDeliveryError && !/private|mock/.test(err.message));
  }
  status = 429;
  body = {ok: false, parameters:{retry_after:138}};
  await assert.rejects(send(), (err: Error) => deliveryDelay(1, err) === 138 && deliveryDelay(6, err) === 320);
  assert.equal(deliveryDelay(99, new Error()), 900);
});
