import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IngestEntry } from '../../types/index.js';
import { adaptFluentOtlp } from './fluentOtlp.js';
import { flattenECS, normalizeEntry } from './normalize.js';

function envelope(otlp: unknown, fields: Record<string, unknown> = {}) {
  return {
    timestamp: '2026-12-19T18:01:14.353982Z', log: 'fixture-otlp',
    collector: 'fluent-bit', collector_host: 'fixture-collector',
    __internal__: { log_metadata: { otlp } }, ...fields,
  };
}

function normalized(entry: unknown) {
  const row = adaptFluentOtlp(entry) as Record<string, unknown>;
  const event = normalizeEntry(flattenECS(row) as IngestEntry);
  assert.ok(event);
  return event;
}

// The two synthetic wire shapes captured by docker/fluent-bit/test-full-config.py on 5.2.2.
test('HTTP JSON keeps the level and excludes damaged binary IDs and arbitrary attributes', () => {
  const row = envelope({
    severity_number: 17, severity_text: 'ERROR', attributes: { example: 'fixture-attribute' },
    trace_id: '\u0001#Eg\ue089\ue0ab\ue0cd\ue0ef\u0001#Eg\ue089\ue0ab\ue0cd',
    span_id: '\u0001#Eg\ue089\ue0ab\ue0cd',
  });
  const event = normalized(Object.freeze(row));
  assert.equal(event.message, row.log);
  assert.equal(event.severity, 'error');
  assert.equal(event.trace_id, undefined);
  assert.equal(event.span_id, undefined);
  assert.equal(event.service, undefined);
  assert.equal(event.raw, undefined);
});

test('gRPC keeps the precise outer clock and avoids a duplicate raw log', () => {
  const row = envelope({
    timestamp: 1797703275662362160, severity_number: 17, severity_text: 'ERROR', trace_flags: 0,
  }, { timestamp: '2026-12-19T18:01:15.662362Z', log: 'fixture-grpc' });
  const adapted = adaptFluentOtlp(row) as Record<string, unknown>;
  assert.equal(adapted.timestamp, row.timestamp);
  assert.ok(adaptFluentOtlp(adapted) === adapted);
  const event = normalized(row);
  assert.equal(event.message, row.log);
  assert.equal(event.severity, 'error');
  assert.equal(event.timestamp, '2026-12-19T18:01:15.662Z');
  assert.equal(event.raw, undefined);
});

test('only nonzero fixed-width hex IDs and a bounded service.name are promoted', () => {
  const trace = '0123456789abcdef'.repeat(2);
  const span = '0123456789abcdef';
  const row = envelope({
    trace_id: trace.toUpperCase(), span_id: span, severity_number: 17,
    attributes: { 'service.name': 'orders-api.v2', host: 'untrusted', source_ip: 'untrusted' },
  });
  const event = normalized(row);
  assert.equal(event.trace_id, trace);
  assert.equal(event.span_id, span);
  assert.equal(event.service, 'orders-api.v2');
  assert.equal(event.severity, 'error');
  assert.equal(event.source_ip, undefined);
  assert.equal(event.host, undefined);
  for (const bad of ['', 'a'.repeat(256), 'orders\napi', 'orders api', 42, ['orders'], {}]) {
    assert.equal(normalized(envelope({ attributes: { 'service.name': bad } })).service, undefined);
  }
  for (const bad of ['0'.repeat(32), '0'.repeat(16), 'x'.repeat(32), 'x'.repeat(16), 'ab', 1]) {
    const invalid = normalized(envelope({ trace_id: bad, span_id: bad }));
    assert.equal(invalid.trace_id, undefined);
    assert.equal(invalid.span_id, undefined);
  }
});

test('existing fields and aliases win, invalid nested levels stay unknown', () => {
  const event = normalized(envelope({
    trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), attributes: { 'service.name': 'other' },
    severity_number: 17, severity_text: 'ERROR',
  }, {
    msg: 'original', traceId: 'c'.repeat(32), span_id: 'd'.repeat(16), service_name: 'original',
    severity_number: 9, severity_text: 'INFO',
  }));
  assert.equal(event.message, 'original');
  assert.equal(event.service, 'original');
  assert.equal(event.trace_id, 'c'.repeat(32));
  assert.equal(event.span_id, 'd'.repeat(16));
  assert.equal(event.severity, 'info');
  for (const bad of [0, 25, 17.1, NaN, '17', {}, [17]]) {
    assert.equal(normalized(envelope({ severity_number: bad, severity_text: ['ERROR'] })).severity, undefined);
  }
});

test('leaves ordinary ECS, unrelated shippers and malformed envelopes unchanged', () => {
  for (const row of [null, [], 'entry', { log: { level: 'warn' } }, { log: 'plain' },
    envelope(null), envelope([]), envelope({}, { __internal__: [] }),
    envelope({}, { collector: 'custom' }), envelope({}, { log: { level: 'warn' } })]) {
    assert.ok(adaptFluentOtlp(row) === row);
  }
});
