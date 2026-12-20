import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEntry } from './normalize.js';
import { logOutcomeLevel } from './logOutcome.js';

const combined=(status:number) =>
  '192.0.2.8 - - [19/Dec/2026:20:14:35 +0200] "GET /error:500?q=critical HTTP/2.0" '+status+' 503 "-" "kernel panic: OOM"';

test('access log uses the real response status despite error text in three other fields', () => {
  for (const [code,want] of [[200,'info'],[304,'info'],[404,'notice'],[429,'warning'],[499,'warning'],[502,'error']] as const) {
    assert.equal(normalizeEntry({message:combined(code)})?.severity,want);
  }
  assert.equal(normalizeEntry({message:combined(200),pri:10})?.severity,'critical');
  assert.equal(normalizeEntry({message:combined(503),pri:14})?.severity,'error');
  for(const bad of [combined(800),combined(502)+' other', 'explainer '+combined(201),combined(502)+'\nnext']) {
    assert.equal(logOutcomeLevel(bad),undefined);
  }
});

test('MQTT connection notices are bounded to exact Mosquitto lifecycle messages', () => {
  for (const msg of ['New connection from 192.0.2.1:51205 on port 1883.',
    "New client connected from 192.0.2.1:51205 as monitor (p2, c1, k60, u'monitor').",
    'Client worker [192.0.2.2:1401] disconnected.']) {
    const message='1797700000: '+msg;
    assert.equal(normalizeEntry({program:'mosquitto',message})?.severity,'notice');
    assert.equal(logOutcomeLevel(message,'other'),undefined);
  }
  assert.equal(logOutcomeLevel('Client x disconnected: not authorised.','mosquitto'),undefined);
  assert.equal(logOutcomeLevel('Client x disconnected. Failed','mosquitto'),undefined);
});

test('BuildKit probe warnings preserve the emitting level and never hide a fatal session error', () => {
  const program = 'dockerd';
  const probe = 'time="2026-12-20T10:32:58.145875119Z" level=warning msg="healthcheck failed" '+
    'actualDuration="12.4µs" error="Unavailable: connection error: desc = \\"transport: Error while dialing: closed\\"" timeout=30s';
  const fatal = probe.replace('level=warning', 'level=error').replace('healthcheck failed', 'healthcheck failed fatally');
  for (const message of [probe,'- - '+probe,probe.replace('"12.4µs"', '100ms')]) {
    assert.equal(normalizeEntry({message,program,pri:14})?.severity,'warning');
    assert.equal(normalizeEntry({message,program,pri:11})?.severity,'error');
    assert.equal(normalizeEntry({message,program,pri:10})?.severity,'critical');
  }
  assert.equal(normalizeEntry({message:fatal,program,pri:14})?.severity,'error');
  assert.equal(normalizeEntry({message:probe,program:'other',pri:14})?.severity,'error');
  for (const message of [fatal, probe+' level=error', probe+'\nerror: new failure',
    probe.replace('failed"', 'failed fatally"'), 'example: '+probe, probe.replace(' timeout=30s',''),
    probe.replace('connection error:', 'connection error: "extra"')]) {
    assert.equal(logOutcomeLevel(message,program),undefined);
  }
  assert.equal(normalizeEntry({message:probe+'\ncritical: fatal error',program,pri:10})?.severity,'critical');
});
