"""Offline full-config smoke test. Run python docker/fluent-bit/test-full-config.py.
Requires the pinned images in the local Docker Desktop Linux cache. No pulls,
published ports, real logs, credentials, host network or Docker socket mounts.

The default checks a cold start with 5.2.2. Legacy images require compatible
configuration. Add --require-flat-otlp to require message and severity
fields directly usable by the original LogPulse normalizer (no backend run).
"""
import http.client
import json
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import NamedTuple, Optional

IMAGES = {
    '4.2.2': 'fluent/fluent-bit@sha256:7d727245767ae632eb296c2ff4d206bf2e205b5f244c1f37b8fdd61f9fb33985',
    '5.2.2': 'fluent/fluent-bit@sha256:eea52a2acac36efb36a1c19b14adce3b739ac2fe75aaa1a2cb6947a314db4caa',
}
PYTHON = 'python@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89'
ENV = dict(SYSLOG_UDP_PORT='5140', SYSLOG_TCP_PORT='5140', SYSLOG_RFC5424_PORT='5141',
           OTEL_PORT='4318', INGEST_HOST='127.0.0.1', INGEST_PORT='3000', INGEST_API_KEY='fixture-only',
           LOG_LEVEL='info', TZ='Europe/Chisinau', HOSTNAME='fixture-collector')
NAMES = {'a' * 64: 'fixture-app', 'b' * 64: 'docker-log-collector-1', 'c' * 64: 'billing-backend-1'}
LOOP = '127.0.0.1'
OWNER_LABEL = 'io.logpulse.full-config-test.owner'


class RFC5424(NamedTuple):
    message: str
    wall: str
    utc: Optional[str]
    pid: str = '-'
    msgid: str = '-'
    extradata: str = '-'
    host: str = 'device'
    program: str = 'app'
    pri: str = '14'
    transport: str = 'udp'
    port: int = 5140

    def wire(self):
        return (f'<{self.pri}>1 {self.wall} {self.host} {self.program} {self.pid} '
                f'{self.msgid} {self.extradata} {self.message}')


# Exercise both formats on port 5140. Keep distinct bodies even for
# otherwise identical records to detect loss/replay.
MODERN = (
    RFC5424('fixture-mixed-udp', '2026-12-19T19:25:11.521215+02:00', '2026-12-19T17:25:11.521215Z',
            pid='123', host='fixture-host', program='fixture-svc'),
    RFC5424('fixture-mixed-tcp', '2026-12-19T19:25:11.521216+02:00', '2026-12-19T17:25:11.521216Z',
            pid='124', msgid='test', host='fixture-host', program='fixture-svc', pri='11', transport='tcp'),
    RFC5424('fixture-rfc5424', '2026-12-19T12:15:42.432+02:00', '2026-12-19T10:15:42.432000Z',
            pid='789', msgid='event', pri='11', transport='tcp', port=5141),
    RFC5424('sample-201', '2026-12-19T19:25:11Z', '2026-12-19T19:25:11.000000Z'),
    RFC5424('sample-202', '2026-12-19T19:25:11.185Z', '2026-12-19T19:25:11.185000Z', pid='app-3'),
    RFC5424('sample-203', '2026-12-19T19:25:11.185Z', '2026-12-19T19:25:11.185000Z',
            pid='124', msgid='test', extradata='[example@32473 iut="3"]'),
    RFC5424('sample-204', '2026-12-19T19:25:11.185Z', '2026-12-19T19:25:11.185000Z'),
    RFC5424('sample-205', '2026-12-19T19:25:11+02:00', '2026-12-19T17:25:11.000000Z'),
    RFC5424('sample-206', '2026-12-19T19:25:11.185Z', '2026-12-19T19:25:11.185000Z', pid='124'),
    RFC5424('sample-207', '-', None, pid='124'),
)
MALFORMED = '<14>invalid-header sample-208'
# Include both calendar layouts. The previous BSD expression swallowed
# the first token of the date or made the hour look like a program.
NETWORK = (
    ('udp', '4521', 'Dec 31 22:59:23.698', '%STACK-4-REDUNDANCY_LOSS: first'),
    ('tcp', '4522', 'Jan  1 00:00:23.699', '%STACK-4-REDUNDANCY_LOSS: second'),
    ('udp', '123', '*Feb  9 09:12:01', '%LINK-3-UPDOWN: interface changed'),
    ('tcp', '124', '.Oct 10 11:00:00.123456 UTC', '%LINK-3-UPDOWN: state changed'),
    ('udp', None, 'Jul 17 11:00:00.123', '%MODULE-5-EDGE: no sequence'),
    ('tcp', '1', 'Mar  1 12:00:00', '%SVC-4-WARN: count 1'),
)
# Padded device headers can have a blank hostname. The five-digit
# value is an event code and must stay in the message, not a sequence.
PADDED = (
    ('udp', 'Jan  1 02:40:14', '192.0.2.1', 'ports', '00001 ports:  first'),
    ('tcp', 'Feb 14 23:59:59', '', 'mgr', '12345 mgr:  second'),
    ('udp', 'Mar  9 09:02:03', '', 'links', '00012 links:  third'),
)
# A device restart can emit several lines with the same sequence.
# They have neither a clock nor a component header.
CONTINUATIONS = (
    ('udp', '12', 'Software version for fixture platform, build 17'),
    ('tcp', '12', 'Includes various components by Example Inc.'),
    ('udp', '12', 'Compiled on Thursday 13 by fixture'),
    ('tcp', '12', 'Support: https://example.invalid/fixture'),
    ('udp', '0', 'Dec 31 status pending'),
    ('udp', '123456789', 'Jan  1 00:00:00.123: diagnostic without a facility'),
)
SYSLOG_INPUTS = (23, 8, 1)  # UDP/5140, TCP/5140, TCP/5141
EXPECTED = sum(SYSLOG_INPUTS) + 6 + 2  # Docker after filtering, OTLP HTTP and gRPC


def request(port, path, data=None):
    conn = http.client.HTTPConnection(LOOP, port, timeout=3)
    try:
        conn.request('POST' if data else 'GET', path, json.dumps(data) if data else None,
                     {'Content-Type': 'application/json'})
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()


def grpc():
    """One OTLP LogsService request with uncompressed protobuf over cleartext HTTP/2."""
    def short(value):
        assert len(value) < 127
        return bytes([len(value)]) + value

    def field(number, data):
        return bytes([number * 8 + 2]) + short(data)

    def frame(kind, flags, stream, data=b''):
        return len(data).to_bytes(3, 'big') + bytes([kind, flags]) + stream.to_bytes(4, 'big') + data

    # ExportLogsServiceRequest.resource_logs.scope_logs.log_records.body.string_value.
    record = (b'\x09' + time.time_ns().to_bytes(8, 'little') + b'\x10\x11' + field(3, b'ERROR')
              + field(5, field(1, b'fixture-grpc')))
    attrs = field(1, field(1, b'service.name') + field(2, field(1, b'grpc-app')))
    payload = field(1, field(1, attrs) + field(2, field(2, record)))
    headers = (b'\x83\x86\x04' + short(b'/opentelemetry.proto.collector.logs.v1.LogsService/Export')
               + b'\x01' + short(b'localhost:4318') + b'\x0f\x10' + short(b'application/grpc')
               + b'\x00' + short(b'te') + short(b'trailers'))
    with socket.create_connection((LOOP, 4318), 3) as client:
        client.sendall(b'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n' + frame(4, 0, 0)
                       + frame(1, 4, 1, headers) + frame(0, 1, 1, b'\0' + len(payload).to_bytes(4, 'big') + payload))
        stream = client.makefile('rb')
        for _ in range(12):
            header = stream.read(9)
            if not header:
                break
            stream.read(int.from_bytes(header[:3], 'big'))
            if header[3:5] == b'\x04\x00':
                client.sendall(frame(4, 1, 0))
            if header[3] in (0, 1) and header[4] & 1:
                break


def logfile(root, cid):
    return root / cid / (cid + '-json.log')


def append(root, cid, messages):
    with logfile(root, cid).open('a', encoding='utf-8', newline='\n') as file:
        for i, msg in enumerate(messages):
            row = {'time': '2026-12-19T12:15:42.%03dZ' % i, 'stream': 'stderr' if msg == 'fallback' else 'stdout',
                   'log': msg + '\n'}
            file.write(json.dumps(row) + '\n')


def probe(resume):
    """Runs in the network-none helper. The collector shares its loopback."""
    rows, failures = [], []
    result = {'failures': failures, 'resume': resume}

    class Receiver(BaseHTTPRequestHandler):
        # Match the backend's persistent HTTP connections. With the default
        # HTTP/1.0, the fixture closes between two consecutive flushes.
        protocol_version = 'HTTP/1.1'

        def log_message(self, *_):
            pass

        def do_POST(self):
            try:
                assert self.path == '/api/v1/ingest'
                assert self.headers.get('X-API-Key') == ENV['INGEST_API_KEY']
                assert self.headers.get_content_type() == 'application/json'
                batch = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                assert isinstance(batch, list) and all(isinstance(item, dict) for item in batch)
                rows.extend(batch)
                self.send_response(200)
            except Exception as exc:
                failures.append('invalid ingest request: ' + type(exc).__name__)
                self.send_response(400)
            self.send_header('Content-Length', '0')
            self.end_headers()

    server = ThreadingHTTPServer((LOOP, 3000), Receiver)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for _ in range(100):
        try:
            status, body = request(2020, '/api/v1/metrics')
            if status == 200:
                json.loads(body)['input']
                break
        except OSError:
            pass
        time.sleep(0.2)
    else:
        raise TimeoutError('collector did not start')
    time.sleep(1)
    sent_at = time.time()
    frames = [('udp', 5140, '<14>Dec 19 19:25:11 device app[123]: fixture-udp'),
              ('tcp', 5140, '<11>Jul  2 12:15:42 device app[456]: fixture-tcp')]
    for transport, seq, clock, body in NETWORK:
        prefix = (seq + ': ') if seq else ''
        frames.append((transport, 5140, '<188>' + prefix + clock + ': ' + body))
    for transport, clock, host, _, body in PADDED:
        frames.append((transport, 5140, f'<188> {clock} {host} {body}'))
    for transport, seq, body in CONTINUATIONS:
        frames.append((transport, 5140, f'<189>{seq}: {body}'))
    frames.extend((case.transport, case.port, case.wire()) for case in MODERN)
    frames.append(('udp', 5140, MALFORMED))
    frames.extend(('udp', 5140, raw) for raw in (
        '<14>1 - empty-host agent 456 - [meta@1 x="fixture-only"]',
        '<30>1 2026-12-19T19:25:11.521218Z zero-host agent 457 - - ',
        '<999>1 - invalid-host not-an-app 456 - - fixture-only',
        '<14>1 - ' + 'a' * 256 + ' app 456 - [meta@1 x="fixture-only"] arbitrary',
    ))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        for transport, port, wire in frames:
            if transport == 'udp':
                udp.sendto(wire.encode('ascii'), (LOOP, port))
            else:
                with socket.create_connection((LOOP, port), 3) as tcp:
                    tcp.sendall(wire.encode('ascii') + b'\n')
    append(Path('/fixtures'), 'a' * 64, [
        '{"time":"2026-12-19T12:15:42.100Z","level":"error","message":"first","status":503,"path":"/a"}',
        '{"time":"2026-12-19T12:15:42.200Z","level":"warn","message":"second","status":404,"path":"/b"}',
        'ERROR: failure', '  at sample:1', 'INFO: exit', 'fallback'])
    append(Path('/fixtures'), 'b' * 64, ['ERROR: self-log'])
    append(Path('/fixtures'), 'c' * 64, ['INFO: long ' + 'x' * 98304 + ' end'])
    log = {'timeUnixNano': str(time.time_ns()), 'severityNumber': 17, 'severityText': 'ERROR',
           'traceId': '0123456789abcdef0123456789abcdef', 'spanId': '0123456789abcdef',
           'attributes': [{'key': 'example', 'value': {'stringValue': 'fixture-attribute'}}],
           'body': {'stringValue': 'fixture-otlp'}}
    resource = {'attributes': [{'key': 'service.name', 'value': {'stringValue': 'http-app'}}]}
    request_body = {'resourceLogs': [{'resource': resource, 'scopeLogs': [{'logRecords': [log]}]}]}
    result['otlp_http'] = request(4318, '/v1/logs', request_body)[0]
    time.sleep(1.3)  # Different HTTP output flushes for OTLP/HTTP and OTLP/gRPC.
    try:
        grpc()
    except OSError as exc:
        failures.append('gRPC: ' + type(exc).__name__)
    deadline = time.monotonic() + 22
    while time.monotonic() < deadline:
        metrics = json.loads(request(2020, '/api/v1/metrics')[1])
        dropped = metrics['output']['http.0']['dropped_records']
        if len(rows) + dropped >= EXPECTED + resume:
            break
        time.sleep(.4)
    time.sleep(1.5)
    metrics = json.loads(request(2020, '/api/v1/metrics')[1])
    result['counts'] = {k: v['records'] for k, v in metrics['input'].items()}
    result['output'] = metrics['output']['http.0']
    server.shutdown()
    result['syslog_interval'] = [sent_at, time.time()]
    result['rows'] = rows
    print(json.dumps(result), flush=True)


def docker(*args, timeout=25):
    r = subprocess.run(['docker', '--context', 'desktop-linux', *args], timeout=timeout,
                       capture_output=True, text=True, encoding='utf-8', errors='replace')
    if r.returncode:
        raise RuntimeError(r.stderr[-1300:])
    return (r.stdout + (r.stderr if args[0] == 'logs' else '')).strip()


def bind(src, dst, writable=False):
    return ['--mount', f'type=bind,src={src},dst={dst}' + ('' if writable else ',readonly')]


def owned_container(cid, owner, *, running=False):
    """Recheck the full immutable ID and this run's role label before each mutation."""
    if not re.fullmatch('[0-9a-f]{64}', cid):
        raise RuntimeError('refusing to use an invalid container ID')
    fmt = '{{.Id}} {{index .Config.Labels "' + OWNER_LABEL + '"}} {{.State.Running}}'
    state = docker('inspect', '--type=container', '--format', fmt, cid)
    if state not in (f'{cid} {owner} true', f'{cid} {owner} false'):
        raise RuntimeError('refusing to operate on a container not owned by this test')
    if running and not state.endswith(' true'):
        raise RuntimeError('test container exited before the probe completed')
    return cid


def clean_probe(cid, owner):
    current = owned_container(cid, owner)
    if docker('inspect', '--format', '{{.State.Running}}', current) == 'true':
        docker('stop', '--time=12', owned_container(cid, owner, running=True))
    docker('rm', owned_container(cid, owner))


def replay(version, folder, resume):
    here = Path(__file__).resolve()
    db = folder / 'db'
    logs = folder / 'containers'
    if resume:
        # The old version was stopped. The new version must resume at the saved
        # offset and deliver the line written offline exactly once.
        append(logs, 'a' * 64, ['INFO: written offline'])
    else:
        db.mkdir(parents=True)
        for cid, name in NAMES.items():
            (logs / cid).mkdir(parents=True)
            (logs / cid / 'config.v2.json').write_text(json.dumps({'Name': '/' + name}, separators=(',', ':')))
            append(logs, cid, ['ERROR: pre-existing line'])
    opts = ['run', '--detach', '--pull=never', '--read-only', '--cap-drop=ALL',
            '--security-opt=no-new-privileges', '--memory=256m', '--pids-limit=96']
    run_id = secrets.token_hex(16)
    fixture_owner, collector_owner = run_id + '-fixture', run_id + '-collector'
    fixture = docker(*opts, '--label', f'{OWNER_LABEL}={fixture_owner}', '--network=none',
                     *bind(here, '/probe.py'), *bind(logs, '/fixtures', True),
                     PYTHON, 'python', '-B', '/probe.py', '--probe', str(int(resume)))
    try:
        mounts = []
        for name in ('fluent-bit.conf', 'parsers.conf', 'docker-enrich.lua'):
            mounts += bind(here.parent / name, '/fluent-bit/etc/' + name)
        env = [part for k, v in ENV.items() for part in ('--env', f'{k}={v}')]
        owned_container(fixture, fixture_owner, running=True)
        collector = docker(*opts, '--label', f'{OWNER_LABEL}={collector_owner}',
                           '--network=container:' + fixture, *mounts, *env,
                           *bind(logs, '/var/lib/docker/containers'), *bind(db, '/fluent-bit/tail-db', True),
                           IMAGES[version])
        try:
            owned_container(collector, collector_owner)
            rc = docker('wait', fixture, timeout=55)
            if rc == '0':
                docker('stop', '--time=12', owned_container(collector, collector_owner, running=True))
            diag = docker('logs', collector)
            print(version, '\n'.join(s for s in diag.splitlines() if '[fluent bit] version=' in s or
                  '[error]' in s or '[warn]' in s), flush=True)
            if rc != '0':
                raise RuntimeError('probe exited: ' + docker('logs', fixture)[-1200:] + '\n' + diag[-600:])
            result = json.loads(docker('logs', fixture))
            if f'[fluent bit] version={version},' not in diag:
                result['failures'].append('version mismatch')
            if docker('inspect', '--format', '{{.State.ExitCode}}', collector) != '0':
                result['failures'].append('unclean shutdown')
            if any(x in diag.lower() for x in ('invalid time format','cannot parse','invalid time string','time string length')):
                result['failures'].append('clock parser diagnostic')
            result['errors'] = [line.split('[error]', 1)[1] for line in diag.splitlines() if '[error]' in line]
            return result
        finally:
            clean_probe(collector, collector_owner)
    finally:
        clean_probe(fixture, fixture_owner)


def verify(version, result, require_flat):
    rows, errors, resume = result['rows'], result['failures'], result['resume']
    counts, output = result['counts'], result['output']

    def check(ok, what):
        if not ok:
            errors.append(what)

    def find(text):
        matches = [row for row in rows if text in (row.get('message'), row.get('log'), row.get('body'))]
        if len(matches) != 1:
            errors.append(f'{text}: expected one row, received {len(matches)}')
            return {}
        return matches[0]

    def syslog(text, transport):
        row = find(text)
        check(row.get('message') == text and 'syslog_wire' not in row, text + ' message')
        check(row.get('source_ip', '').startswith(transport + '://127.0.0.1:'), text + ' transport')
        return row

    def check_receipt_time(row, text):
        # NIL timestamp and unparsed frames have no event time. The helper
        # and collector use the same clock. Never compare with the host TZ.
        start, end = result['syslog_interval']
        try:
            stamp = datetime.strptime(row.get('timestamp', ''), '%Y-%m-%dT%H:%M:%S.%fZ')
            received = stamp.replace(tzinfo=timezone.utc).timestamp()
        except (TypeError, ValueError):
            errors.append(text + ' invalid receipt time')
            return
        check('time' not in row and start <= received <= end, text + ' receipt time')

    check(all(r.get('collector') == 'fluent-bit' and r.get('collector_host') == ENV['HOSTNAME']
              and r.get('timestamp', '').endswith('Z') for r in rows), 'metadata or timestamp')
    for i, expected in enumerate(SYSLOG_INPUTS):
        check(counts.get(f'syslog.{i}') == expected, f'syslog.{i} counter')
    # Preserve the existing RFC 3164 wall-clock baseline for this test.
    for transport, pri, pid, wall, utc in [
            ('udp', '14', '123', 'Dec 19 19:25:11', '12-19T19:25:11'),
            ('tcp', '11', '456', 'Jul  2 12:15:42', '07-02T12:15:42')]:
        row = syslog('fixture-' + transport, transport)
        check(row.get('program') == 'app' and row.get('host') == 'device' and row.get('pri') == pri
              and row.get('pid') == pid and row.get('time') == wall
              and row.get('timestamp', '')[5:].startswith(utc), transport + ' RFC 3164 fields')

    for transport, seq, clock, text in NETWORK:
        item = syslog(text, transport)
        check_receipt_time(item, text)
        check(item.get('pri') == '188' and item.get('seq') == seq, text + ' sequence')
        check(item.get('device_clock') == clock, text + ' clock')
        check('program' not in item and 'host' not in item, text + ' spurious identity')
    for transport, clock, host, topic, text in PADDED:
        item = syslog(text, transport)
        check_receipt_time(item, text)
        check(item.get('pri') == '188' and 'seq' not in item, text + ' event code')
        check(item.get('device_clock') == clock, text + ' padded clock')
        check(item.get('host', '') == host and item.get('program') == topic, text + ' padded header')
    for transport, seq, text in CONTINUATIONS:
        item = syslog(text, transport)
        check_receipt_time(item, text)
        check(item.get('pri') == '189' and item.get('seq') == seq, text + ' continuation')
        check(not any(key in item for key in ('device_clock', 'host', 'program')), text + ' invented fields')
    for case in MODERN:
        row = syslog(case.message, case.transport)
        for field in ('pri', 'host', 'program', 'pid', 'msgid', 'extradata'):
            check(row.get(field) == getattr(case, field), f'{case.message} {field}')
        check_receipt_time(row, case.message)
        check(row.get('syslog_time') == case.wall, case.message + ' sender time')
        check(row.get('syslog_mixed') == ('1' if case.port == 5140 else None), case.message + ' listener')
        if case.utc:
            actual = datetime.fromisoformat(row['syslog_time'].replace('Z', '+00:00'))
            check(actual.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%fZ') == case.utc,
                  case.message + ' UTC from sender')
    # RFC 5424 allows both absence of MSG and a separator plus zero octets.
    empty = [r for r in rows if r.get('message') == 'syslog.empty_message']
    check(len(empty) == 2 and all(r.get('source_ip', '').startswith('udp://127.0.0.1:') for r in empty),
          'empty and absent MSG must remain separate')
    check(any(r.get('host') == 'empty-host' and r.get('extradata') == '[meta@1 x="fixture-only"]'
              for r in empty), 'missing MSG still has a header')
    check(any(r.get('host') == 'zero-host' and r.get('program') == 'agent' and r.get('pid') == '457'
              and r.get('extradata') == '-' and r.get('syslog_mixed') == '1'
              and r.get('syslog_time') == '2026-12-19T19:25:11.521218Z' for r in empty),
          'empty MSG with an explicit separator lost its header')
    invalid = [row for row in rows if row.get('message') == 'syslog.invalid_header']
    check(len(invalid) == 2 and all('host' not in row and 'program' not in row
                                    and row.get('syslog_invalid') == '1' for row in invalid),
          'invalid header must not be interpreted as a BSD event')
    malformed = syslog(MALFORMED, 'udp')
    check_receipt_time(malformed, MALFORMED)
    check(not {'pri', 'host', 'program', 'pid', 'msgid', 'extradata'}.intersection(malformed),
          'unparsed frame acquired header fields')

    app = [r for r in rows if r.get('program') == 'fixture-app']
    long = [r for r in rows if r.get('program') == 'billing-backend-1']
    check(len(long)==1 and long[0].get('message') == 'INFO: long ' + 'x' * 98304 + ' end',
          'long line from another Compose backend')
    check(counts.get('tail.4') == 8 + resume and len(app) == 5 + resume, 'Docker line count / DB offset')
    check(all(r.get('facility') == 'daemon' and r.get('source_ip') == LOOP
              and r.get('host') == ENV['HOSTNAME'] and not {'stream', 'log_path', 'log'}.intersection(r)
              for r in app), 'Lua enrichment')
    structured = [(json.loads(r['message']), r.get('severity')) for r in app if r.get('message', '').startswith('{')]
    check([(obj.get('message'), obj.get('status'), obj.get('path'), severity) for obj, severity in structured]
          == [('first', 503, '/a', 'error'), ('second', 404, '/b', 'warning')], 'structured fields or severity')
    find('ERROR: failure\n  at sample:1')
    find('INFO: exit')
    check(find('fallback').get('severity') == 'error', 'stderr severity')
    if resume:
        find('INFO: written offline')

    check(200 <= result['otlp_http'] < 300, 'OTLP HTTP request')
    check(counts.get('opentelemetry.3', 0) >= 2, 'OTLP input')
    # 4.2.2 sometimes drops the entire OTLP batch rather than just its HTTP
    # record. Report the defect explicitly, only tolerating its known signature.
    shape = {}
    for key, service in [('fixture-otlp', 'http-app'), ('fixture-grpc', 'grpc-app')]:
        hits = [r for r in rows if key in (r.get('message'), r.get('log'), r.get('body'))]
        if not hits:
            continue
        check(len(hits) == 1, key + ' duplicated')
        row = hits[0]
        if require_flat:
            print(json.dumps(row))
        nested = row.get('__internal__', {}).get('log_metadata', {}).get('otlp', {})
        flat = row.get('severity_number') == 17 or row.get('severity_text') == 'ERROR'
        check(flat or nested.get('severity_number') == 17, key + ' severity lost')
        alias = any(row.get(k) == key for k in ('message', 'body', 'short_message', 'msg'))
        shape[key] = dict(text='alias' if alias else 'log', severity='flat' if flat else 'nested',
                          service_retained=service in json.dumps(row))
        check(not require_flat or (alias and flat), key + ' needs log / nested severity adapter')
    missing = 2 - len(shape)
    baseline = (version == '4.2.2' and missing and output['errors'] > 0
                and result['errors'] and all('failed to convert json' in e for e in result['errors']))
    check(baseline or not (result['errors'] or output['errors']), 'collector errors')
    check(not missing or (baseline and not require_flat), 'missing OTLP samples')
    check(output['dropped_records'] == missing and len(rows) == EXPECTED + resume - missing
          and output['proc_records'] == len(rows), 'missing/duplicate rows')
    print(json.dumps(dict(version=version, received=len(rows), expected=EXPECTED + resume, resume=resume,
                          inputs=counts, dropped=output['dropped_records'], otlp=shape,
                          known_baseline_loss=bool(baseline), failures=errors)))
    return not errors


def main():
    if docker('context', 'show') != 'desktop-linux' or docker(
            'context','inspect','desktop-linux','--format','{{.Endpoints.docker.Host}}') != 'npipe:////./pipe/dockerDesktopLinuxEngine':
        raise SystemExit('local desktop-linux is required')
    args = sys.argv[1:]
    require_flat = '--require-flat-otlp' in args
    versions = [v for v in args if v != '--require-flat-otlp'] or ['5.2.2']
    if versions not in (list(IMAGES), ['4.2.2'], ['5.2.2']):
        raise SystemExit('expected [4.2.2] [5.2.2] [--require-flat-otlp]')
    passed = True
    with tempfile.TemporaryDirectory(prefix='logpulse-fb-smoke-') as tmp:
        for i, version in enumerate(versions):
            try:
                result = replay(version, Path(tmp), i > 0)
                passed = verify(version, result, require_flat) and passed
            except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
                print(version, str(error), flush=True)
                passed = False
    if not passed:
        raise SystemExit(1)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--probe']:
        probe(bool(int(sys.argv[2])))
    else:
        main()
