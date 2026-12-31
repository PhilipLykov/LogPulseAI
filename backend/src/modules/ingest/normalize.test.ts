import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { IngestEntry } from '../../types/index.js';
import { computeNormalizedHash, expandStructuredLogs, makeSyslogTimeCorrection, normalizeEntry } from './normalize.js';
import { applyProfileExtraction, getParseProfile } from './parseProfiles.js';

const stamp = '2026-09-18T00:00:00Z';
function normalize(fields: Record<string, unknown>, profile?: string) {
  const event = normalizeEntry({ timestamp: stamp, message: 'connection closed', ...fields });
  assert.ok(event);
  if (profile) {
    const settings = getParseProfile(profile);
    assert.ok(settings);
    applyProfileExtraction(event, settings);
  }
  return event;
}


describe('host names in source rules', () => {
  it('keeps Unicode names and still rejects punctuation, dates and sequence numbers', () => {
    const source_ip = '192.0.2.1';
    for (const host of ['Сервер-Печати', '印刷', 'Étape', 'тест.рф', '::1']) {
      assert.equal(normalize({host, source_ip}).host, host);
    }
    for (const host of ['---','🖨️','１２３','1123','2026-12-20T13:00:00Z','10:00:01']) {
      assert.equal(normalize({host, source_ip}).host, source_ip);
    }
  });
});

describe('structured multiline delivery', () => {
  const time = '2026-12-19T17:03:34.123Z';
  const envelope = '2026-12-13T22:35:39.235Z';
  const line = (level: string, path: string, at = time) => JSON.stringify({
    time: at, level, message: 'Gateway request failed', method: 'GET', path, status: level === 'warn' ? 404 : 503,
  });
  const pair = line('warn', '/one?token=ignored') + '\r\n' + line('error', '/two');
  const item = {message: pair, host: 'docker', timestamp: envelope, severity: 'error'};
  function parse(input: unknown) {
    return expandStructuredLogs([input], time, 32).map(row => {
      const n = normalizeEntry(row as IngestEntry);
      assert.ok(n);
      return n;
    });
  }
  it('recovers time, ownership, status and independent levels from the stale wrapper', () => {
    const rows = parse(item);
    assert.deepEqual(rows.map(r => r.severity), ['warning', 'error']);
    assert.ok(rows.every(r => r.timestamp === time && r._timestampHadTzInfo && r.host === 'docker'));
    assert.match(rows[0].message, /http_status=404 method=GET path=\/one$/);
    assert.match(rows[1].message, /http_status=503/);
    assert.deepEqual(parse({...item, pri: 10}).map(r => r.severity), ['critical', 'critical']);
    assert.deepEqual(parse({...item, severity: 'alert'}).map(r => r.severity), ['alert', 'alert']);
  });
  it('keeps different simultaneous requests distinct and retries deterministic', () => {
    const input = {...item, message: line('error', '/a') + '\n' + line('error', '/b')};
    const ids = () => parse(input).map(n => computeNormalizedHash(n));
    assert.notEqual(ids()[0], ids()[1]);
    assert.deepEqual(ids(), ids());
    const singles = ['/a','/b'].map(path => parse({
      ...item, timestamp: '2026-12-19T17:03:35.000Z', message: line('error', path),
    })[0]);
    assert.deepEqual(singles.map(n => computeNormalizedHash(n)), ids());
    assert.equal(parse({...item, message: line('error', '/a')})[0].timestamp, time);
  });
  it('never promotes a successful request based on text inside its URL', () => {
    const message = JSON.stringify({time, level: 'info', message: 'complete', method: 'GET',
      path: '/panic:probe?password=ignored', status: 200});
    const [row] = parse({timestamp: time, message});
    assert.equal(row.severity, 'info');
    assert.ok(row.message.endsWith('path=/panic:probe'));
  });
  it('does not fragment a trace, external record, bad date, oversized envelope or mixed payload', () => {
    for (const alt of [{external_id: '1'}, {extras:'x'.repeat(2050)}, {message:pair+'\n    at test'},
      {message:pair+'\n{}'}, {message:pair+'\n'+line('error','/x','2026-02-30T11:00:00.012Z')},
      {message:pair+'\n'+line('error','/x','2030-01-01T00:00:00.000Z')},
      {message:Array(33).fill(line('warn','/a')).join('\n')}]) {
      const row = {...item, ...alt};
      assert.deepEqual(expandStructuredLogs([row], time, 50), [row]);
    }
    assert.deepEqual(expandStructuredLogs([item, item], time, 1).slice(2), [item]);
    assert.equal(parse({...item, message: line('error', '/z',envelope)})[0].timestamp, envelope);
  });
});

describe('Fluent Bit RFC 3164 clock', () => {
  const winter = '2026-12-19T19:25:11.000Z';
  const input = { collector:'fluent-bit', pri:'14', time:'Dec 19 19:25:11', message:'hello',
    timestamp:'2026-12-19T19:25:11.000000Z' };
  const correct = makeSyslogTimeCorrection('2026-12-19T17:25:13.128Z');
  it('uses configured time in winter, summer and just after local midnight', () => {
    assert.equal(correct(input,winter,'Europe/Chisinau'),'2026-12-19T17:25:11.000Z');
    assert.equal(correct(input,winter,undefined,120),'2026-12-19T17:25:11.000Z');
    // Moldova's DST transition hour changed in tzdata 2026a. Use a
    // stable EU zone for the fold on developer runtimes with older data.
    for (const [stamp,clock,want,zone='Europe/Chisinau'] of [
      ['2026-07-02T12:15:42.000Z','Jul  2 12:15:42','2026-07-02T09:15:42.000Z'],
      ['2026-12-17T00:20:12.000Z','Dec 17 00:20:12','2026-12-16T22:20:12.000Z'],
      ['2026-10-25T03:05:12.000Z','Oct 25 03:05:12','2026-10-25T00:05:12.000Z','Europe/Bucharest'],
      ['2026-10-25T03:05:12.000Z','Oct 25 03:05:12','2026-10-25T01:05:12.000Z','Europe/Bucharest'],
    ]) {
      assert.equal(makeSyslogTimeCorrection(want)({...input,timestamp:stamp,time:clock},stamp,zone),want);
    }
  });
  it('repairs yearless times across UTC New Year in both directions before hashing', () => {
    for (const [wrapper,time,zone,expected] of [
      ['2026-01-01T01:40:30.000Z','Jan  1 01:40:30','Europe/Chisinau','2026-12-31T23:40:30.000Z'],
      ['2025-12-31T19:00:01.000Z','Dec 31 19:00:01','America/New_York','2025-01-01T00:00:01.000Z'],
      ['2024-01-01T05:44:59.000Z','Jan 1 05:44:59','Asia/Kathmandu','2024-12-31T23:59:59.000Z'],
    ]) {
      const row = { ...input, time, timestamp:wrapper.replace('.000Z','.000000Z') };
      const event = normalizeEntry(row)!;
      assert.equal(event.timestamp,wrapper);
      const key = (received: string) => {
        const timestamp=makeSyslogTimeCorrection(received)(row,event.timestamp,zone);
        assert.equal(timestamp,expected);
        return computeNormalizedHash({...event,timestamp});
      };
      assert.equal(key(expected),key(new Date(Date.parse(expected)+60_000).toISOString()));
    }
  });
  it('never infers a year for explicit dates, unsupported zones, distant replays or unrelated skew', () => {
    const jan = '2026-01-01T01:40:30.000Z';
    const row = { ...input,time:'Jan  1 01:40:30', timestamp:jan };
    const fix = makeSyslogTimeCorrection('2026-12-31T23:40:31Z');
    assert.equal(fix(row,jan,undefined,120),'2026-12-31T23:40:30.000Z');
    for (const override of [{time:'Jan 1 2026 01:40:30'},{time:'Jan  1 01:40:29'},
      {collector:'other'},{time:undefined},{timestamp:jan.replace('Z','+00:00')}]) {
      assert.equal(fix({...row,...override},jan,undefined,120),jan);
    }
    assert.equal(fix(row,jan,'Unknown/Zone'),jan);
    assert.equal(fix(row,jan),jan);
    assert.equal(makeSyslogTimeCorrection('2027-01-01T00:01:00Z')(row,jan,undefined,120),jan);
    const noon = '2026-01-01T12:00:00.000Z';
    assert.equal(makeSyslogTimeCorrection('2027-01-01T10:00:00Z')(
      {...row,timestamp:noon,time:'Jan  1 12:00:00'},noon,undefined,120),noon);
    assert.equal(makeSyslogTimeCorrection('2028-12-31T23:40:31Z')(row,jan,undefined,120),jan);
  });
  it('keeps explicit timestamps, corrected sources, unrelated drift and unknown zones intact', () => {
    for(const override of [{collector:'other'},{time:'Dec 19 18:25:11'},{time:'Dec 20 19:25:11'},
      {time:winter},{time:undefined},{timestamp:'2026-12-19T21:25:11+02:00'}]) {
      assert.equal(correct({...input,...override},winter,'Europe/Chisinau'),winter);
    }
    assert.equal(correct(input,winter,'UTC'),winter);
    assert.equal(correct(input,winter,'Europe/Unknown'),winter);
    assert.equal(correct(input,winter,undefined,180),winter);
    const good='2026-12-19T17:25:11.000Z';
    assert.equal(correct({...input,timestamp:good},good,'Europe/Chisinau'),good);
  });
});

describe('severity normalization', () => {
  it('promotes an explicit failed service exit and leaves success and quoted history alone', () => {
    const failure='worker@unit.service: Main process exited, code=exited, status=1/FAILURE';
    for (const message of [failure, '- - '+failure, 'systemd[1]: '+failure]) {
      assert.equal(normalize({ message, severity:'notice' }).severity,'error');
      assert.equal(normalize({ message, severity:'critical' }).severity,'critical');
    }
    for (const message of [failure.replace('1/FAILURE','0/SUCCESS'),failure.replace('1/','0/'), failure.replace('1/','256/'),
      'Documentation: '+failure, failure+' was resolved', 'worker.service: Deactivated successfully.']) {
      assert.equal(normalize({ message, severity:'notice' }).severity,'notice');
    }
  });
  it('uses explicit outcomes only if the sender gave no usable level', () => {
    const stopped = 'batch@5.service: Deactivated successfully.';
    const fault = {event:'telegram_storage_fault', error_errno:28, summary:'Notification storage is full'};
    const envelope = (changes: Record<string, unknown> = {}) => '- - ' + JSON.stringify({...fault, ...changes});
    for (const message of ['- - ' + stopped, 'systemd[1]: ' + stopped, 'session-7.scope: Deactivated successfully.']) {
      assert.equal(normalize({message}).severity,'info');
      assert.equal(normalize({message,severity:'critical'}).severity,'critical');
    }
    assert.equal(normalize({message:envelope()}).severity,'error');
    assert.equal(normalize({message:envelope(),severity:'alert'}).severity,'alert');
    for (const message of ['Documentation: ' + stopped, stopped+' Simulation', 'unknown', envelope({recovered:true}),
      envelope({error_errno:5}), envelope({event:'sample'}), envelope({state:'healthy'})]) {
      assert.equal(normalize({message}).severity,undefined);
    }
  });
  it('separates syslog, logger and OTel numeric scales', () => {
    const syslog = ['emergency', 'alert', 'critical', 'error', 'warning', 'notice', 'info', 'debug'];
    syslog.forEach((name, n) => {
      assert.equal(normalize({ severity: n }).severity, name);
      assert.equal(normalize({ pri: String(184 + n) }).severity, name);
    });
    for (const level of [50, '50']) {
      assert.equal(normalize({ level }).severity, 'error');
      const message = JSON.stringify({ level, msg: 'connection closed' });
      assert.equal(normalize({ message }).severity, 'error');
      const event = normalize({ message, pri: 14 });
      assert.equal(event.severity, 'error');
      assert.equal(event.facility, 'user');
      assert.ok(event.raw?.logpulse_severity);
    }
    for (let n = 1; n <= 24; n++) {
      const level = ['debug', 'debug', 'info', 'warning', 'error', 'critical'][Math.floor((n - 1) / 4)];
      assert.equal(normalize({ severity_number: String(n) }).severity, level);
    }
    assert.equal(normalize({ severity_text: 'ERROR2', severity_number: 18 }).severity, 'error');
    assert.equal(normalize({ severity: 'warn', pri: 10 }).severity, 'critical');
  });

  it('keeps structured numeric evidence without copying unrelated JSON fields', () => {
    const message = JSON.stringify({ msg: 'done', res: { statusCode: 503 }, responseTime: 91.2, token: 'sensitive' });
    assert.equal(normalize({ message }).message, 'done http_status=503 responseTime=91.2');
    assert.equal(normalize({ message: 'done', status_code: 200, duration_ms: '8' }).message, 'done http_status=200 duration_ms=8');
    assert.equal(normalize({ message: 'done', status: 'normal', duration_ms: 'other' }).message, 'done');
  });

  it('rejects unsupported numeric codes without manufacturing emergencies or info', () => {
    for (const severity_number of [0, 25, 99, 2.5, '', null, false, 'NaN']) {
      assert.equal(normalize({ severity_number }).severity, undefined);
    }
    for (const pri of [-1, ' ', 192, 1.5, true, Infinity]) {
      assert.equal(normalize({ pri }).severity, undefined);
    }
    assert.equal(normalize({ severity: 99 }).severity, undefined);
    assert.equal(normalize({ severity: '__proto__', pri: 11 }).severity, 'error');
  });

  it('does not upgrade a negative memory report, but recognizes a real OOM', () => {
    for (const message of ['No out of memory events', 'Out of memory condition cleared',
      'OOM alarm has been resolved', 'last error: none', 'ERROR: 0', 'HTTP/2 200']) {
      assert.equal(normalize({ severity: 'info', message }).severity, 'info', message);
    }
    for (const message of ['Gateway request failed status=503', 'HTTP/1.1 502', 'Failed to start foo.service']) {
      assert.equal(normalize({ severity: 'info', message }).severity, 'error', message);
    }
    assert.equal(normalize({ message: 'HTTP/2 499' }).severity, 'warning');
    assert.equal(normalize({ severity: 'info', message: 'OOM' }).severity, 'critical');
    assert.equal(normalize({ severity: 'info', message: 'kernel: Out of memory: killed process 1' }).severity, 'critical');
  });

  it('rejects local negation, explicit zero counts and recovery without downgrading a sender', () => {
    for (const message of [
      'No segmentation fault detected', 'No kernel panic: all healthy', 'Segfault not observed',
      'No error: healthy', 'Not deprecated', 'Without any segfault', 'OOM-killer disabled',
      'OOM kill count = 0', 'OOM events: none detected', 'Not a kernel panic: all fine',
      "worker.service: Failed with result 'exit-code' (resolved)", 'Failed to start worker.service, now resolved',
      'OOM: not detected', 'Out of memory = false', 'OOM events: 0', 'Kernel panic: none',
      'ERROR: none.', 'Last error: 0 (success)', 'ALERT: resolved', 'WARNING: cleared',
      'HTTP/1.1 503 resolved', "worker.service: Failed with result 'success'.",
    ]) {
      assert.equal(normalize({ message, pri: 14 }).severity, 'info', message);
      assert.equal(normalize({ message, pri: 10 }).severity, 'critical', message);
    }
  });

  it('ignores quoted examples, history, and levels inside payloads', () => {
    for (const message of [
      "Documentation: worker.service: Failed with result 'exit-code'.", 'Example: "ERROR: disk full"',
      'previous message="panic: disk full"', 'last message="panic: old"', 'payload={"level":"error","msg":"old"}',
      'configured filter «level=critical»', 'sample="ALERT: failure"', "last response 'HTTP/2 503'",
      'previous error: disk full', 'copied "nested \\"ERROR: old\\""',
    ]) {
      assert.equal(normalize({ message, severity: 'info' }).severity, 'info', message);
    }
    assert.equal(normalize({ message: '{"level":"error","msg":"ERROR: none"}' }).severity, 'error');
    assert.equal(normalize({ message: 'level="error" msg="cannot write"' }).severity, 'error');
    assert.equal(normalize({ message: 'level=critical resolved' }).severity, 'critical');
    assert.equal(normalize({ message: 'msg="panic: nil pointer"' }).severity, 'critical');
  });

  it('recognizes response status fields, not a query parameter or part of another number', () => {
    for (const message of [
      'Gateway request failed: GET /camera?status=503', 'Gateway request failed: GET /camera?a=1&status=499',
      'GET /?http_status=503 HTTP/2 200', 'GET /?level=alert HTTP/2 200',
      'HTTP/1.1 503.8', 'HTTP/2 4990', 'http_status=5032',
    ]) {
      assert.equal(normalize({ message, severity: 'info' }).severity, 'info', message);
    }
    assert.equal(normalize({ message: 'Gateway request failed: GET /camera?status=503 {"status": 499}' }).severity, 'warning');
    assert.equal(normalize({ message: 'Gateway request failed: GET /camera?status=499 {"status": 503}' }).severity, 'error');
    assert.equal(normalize({ message: 'GET /?http_status=499', statusCode: 503 }).severity, 'error');
    assert.equal(normalize({ message: 'Gateway request failed status=499', pri: 11 }).severity, 'error');
    assert.equal(normalize({ message: 'HTTP/2 503', pri: 8 }).severity, 'emergency');
  });

  it('keeps independent failures on mixed lines, including a second hit of the same rule', () => {
    for (const message of [
      'No segmentation fault detected; segmentation fault in worker',
      '"ERROR: earlier"; ERROR: disk full', 'No error: healthy, ERROR: write failed',
      'ALERT: resolved; worker.service: Failed with result \'exit-code\'.',
      'ERROR: 0 bytes written, disk full', 'ERROR: no space left on device',
      'HTTP/2 503 0', 'ERROR: 0.5% requests failed', 'ERROR: cleared marker, disk full',
      'OOM condition cleared; HTTP/1.1 503', 'kernel panic: none\nERROR: disk full',
      'GET /?http_status=499 HTTP/2 503', 'No segmentation fault; core dumped',
    ]) {
      assert.equal(normalize({ message, severity: 'info' }).severity, 'error', message);
    }
    for (const message of [
      'Kernel panic - not syncing: hung', 'panic: runtime error: index out of range',
      'OOM-kill:constraint=CONSTRAINT_NONE', 'No kernel panic: none\nkernel: Out of memory: killed process 1',
      'reported "panic: old" then panic: new', 'ERROR: none; panic: disk unavailable',
    ]) {
      assert.equal(normalize({ message, severity: 'info' }).severity, 'critical', message);
    }
  });

  it('uses declared device fields and preserves stronger transport signals', () => {
    const message = '%LINK-2-DOWN: Port down';
    assert.equal(normalize({ message, pri: 14 }, 'cisco_ios').severity, 'critical');
    assert.equal(normalize({ message, pri: 8 }, 'cisco_ios').severity, 'emergency');
    assert.equal(normalize({ message: 'E 12/19/26 12:19:20 chassis: Fan stopped' }, 'procurve').severity, 'error');
    assert.equal(normalize({ message: '[2026-01-01] ERROR[101]: module.c:123 bad channel' }, 'asterisk').severity, 'error');
    assert.equal(normalize({ message: 'level=50 closed', pri: 14 }, 'docker').severity, 'error');
  });
});

describe('delivery identity', () => {
  it('distinguishes severity, origin and correlation IDs, and is stable on replay', () => {
    const route = { system_id: 'prod', log_source_id: 'audit' };
    const event = normalize({ severity: 'info' });
    const key = computeNormalizedHash(event, route);
    assert.equal(computeNormalizedHash({ ...event }, { ...route }), key);
    for (const delta of [{ severity: 'critical' }, { external_id: 'event' }, { trace_id: 'trace' },
      { connector_id: 'conn' }, { span_id: 'span' }]) {
      assert.notEqual(computeNormalizedHash({ ...event, ...delta }, route), key);
    }
    assert.notEqual(computeNormalizedHash(event, { ...route, system_id: 'dev' }), key);
    assert.notEqual(computeNormalizedHash(event, { ...route, log_source_id: 'other' }), key);
  });
});
