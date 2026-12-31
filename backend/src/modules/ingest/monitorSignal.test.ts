import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEntry, normalizeSeverity } from './normalize.js';
import { adaptSyslog } from './syslogWire.js';
import { matchesSelector } from './sourceMatch.js';
import { observe, reduceWindow } from '../attention/incidents.js';
import { decideAlert } from '../alerting/evaluator.js';
import type { IngestEntry } from '../../types/index.js';

test('syslog monitors retain issuer and PRI, notification requires policy and a scoped return', () => {
  const timestamp = '2026-12-31T10:00:00Z';
  for (const [host, program] of [
    ['DB', 'itsc-db-alerts'],
    ['worker', 'queue-monitor'],
  ]) {
    const parse = (pri: number, message: string) =>
      normalizeEntry(
        adaptSyslog(
          {
            collector: 'fluent-bit',
            syslog_time: timestamp,
            timestamp,
            pri: String(pri),
            host,
            program,
            pid: '123',
            msgid: '-',
            extradata: '-',
            message,
          },
          60000,
        ) as IngestEntry,
      );
    const warn = parse(12, 'check=space remaining=12%');
    const critical = parse(10, 'check=space remaining=3%');
    assert.equal(warn.severity, 'warning');
    assert.equal(critical.severity, 'critical');
    assert.equal(normalizeSeverity('crit'), 'critical');
    const selector = { host: '^' + host + '$', program: '^' + program + '$' };
    assert.ok(matchesSelector(critical, selector));
    assert.ok(!matchesSelector({ ...critical, program: 'logpulse' }, selector));
    const fact = {
      id: 'a',
      system_id: 's',
      log_source_id: 'src',
      host,
      program,
      timestamp,
      axis: 6,
      score: 0.95,
    };
    const failure = observe({ ...fact, message: 'Resource data-volume down' });
    const returned = observe({
      ...fact,
      id: 'b',
      timestamp: '2026-12-31T10:02:00Z',
      score: 0,
      message: 'Resource data-volume restored',
    });
    assert.ok(failure && !failure.recovery && returned?.recovery && failure.key === returned.key);
    assert.notEqual(
      observe({ ...fact, host: 'other', message: 'Resource data-volume restored' })?.key,
      failure.key,
    );
    const bare = parse(14, 'RESOLVED');
    assert.equal(bare.severity, 'info');
    const recovery = { ...fact, id: 'c', message: bare.message, score: 0, timestamp: '2026-12-31T10:01:00Z' };
    assert.ok(!observe(recovery)?.recovery);
    const [open] = reduceWindow(
      [],
      [failure.fact, recovery, { ...returned.fact, host: 'other' }],
      'first',
      Date.parse('2026-12-31T10:03:00Z'),
    );
    assert.equal(open.state, 'open');
    const [closed] = reduceWindow(
      [open],
      [{ ...returned.fact, id: 'd', timestamp: '2026-12-31T10:04:00Z' }],
      'next',
      Date.parse('2026-12-31T10:05:00Z'),
    );
    assert.equal(closed.state, 'resolved');
    assert.match(closed.data.ended ?? '', /^Matching return/);
    const rule = {
      rule_id: 'rule',
      channel_id: 'channel',
      system_id: 's',
      criterion_id: 6,
      trigger_config: { min_score: 0.8 },
      filters: null,
      notify_only_on_state_change: true,
      throttle_interval_seconds: 0,
      send_recovery: true,
      window_end: timestamp,
      last_firing_at: null,
      state: null,
      silenced: false,
      pending: false,
      observed_at: new Date(timestamp),
      effective_value: 0.9,
    };
    assert.equal(decideAlert(rule)?.enqueue, true);
    assert.equal(decideAlert({ ...rule, effective_value: 0.6 })?.enqueue, false);
    assert.equal(decideAlert({ ...rule, state: 'firing', last_firing_at: rule.observed_at })?.enqueue, false);
  }
});
