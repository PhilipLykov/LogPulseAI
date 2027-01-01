"""Offline retry and spool replay test for the pinned Fluent Bit 5.2.2 image.

Run python docker/fluent-bit/test-delivery-restart.py with local desktop-linux.
Both containers share an isolated loopback. No host ports or Docker mounts.
"""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import runpy
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time

HERE = Path(__file__).resolve()
COMMON = HERE.with_name('test-full-config.py')
fixture = runpy.run_path(str(COMMON))
docker, bind = fixture['docker'], fixture['bind']
owned, clean = fixture['owned_container'], fixture['clean_probe']
env, label = fixture['ENV'], fixture['OWNER_LABEL']
cid = 'a' * 64
wire = 'backoff-check'
tail = 'INFO: pending across restart'


def wait_until(check, limit=35):
    deadline = time.monotonic() + limit
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(.25)
    raise TimeoutError('delivery phase timed out')


def probe():
    base = Path('/fixtures')
    attempts, accepted, rejected = [], [], []

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            assert self.path == '/api/v1/ingest'
            assert self.headers['X-API-Key'] == env['INGEST_API_KEY']
            batch = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            messages = [row.get('message') for row in batch]
            if messages == [wire]:
                status = [429, 500, 200][min(len(attempts), 2)]
                attempts.append((status, time.monotonic()))
            elif messages == [tail]:
                status = 200 if (base / 'up').exists() else 503
                if status == 503:
                    rejected.append(messages)
            else:
                raise RuntimeError('unexpected synthetic batch')
            if status == 200:
                accepted.extend(messages)
            self.send_response(status)
            if status in (429, 503):
                self.send_header('Retry-After', '2' if status == 429 else '30')
            self.send_header('Content-Length', '0')
            self.end_headers()

    server = ThreadingHTTPServer(('127.0.0.1', 3000), Endpoint)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def counters():
        try:
            status, body = fixture['request'](2020, '/api/v1/metrics')
            if status == 200:
                return json.loads(body)['output']['http.0']
        except OSError:
            pass
        return {}

    wait_until(counters, 15)
    time.sleep(1)
    with socket.create_connection(('127.0.0.1', 5140), 3) as tcp:
        tcp.sendall(f'<11>Jul  2 12:15:42 device app[456]: {wire}\n'.encode())
    wait_until(lambda: wire in accepted)
    assert [x for x, _ in attempts] == [429, 500, 200]
    delay = round(attempts[1][1] - attempts[0][1], 3)
    fixture['append'](base, cid, [tail])
    wait_until(lambda: rejected)
    first = counters()
    (base / 'stop-ready').touch()
    wait_until(lambda: tail in accepted, 45)
    time.sleep(3)
    second = counters()
    server.shutdown()
    assert accepted == [wire, tail], accepted
    assert all(v['dropped_records'] == v['retries_failed'] == v['errors'] == 0 for v in (first, second))
    assert first['proc_records'] == second['proc_records'] == 1
    print(json.dumps(dict(attempts=[x for x, _ in attempts], throttle_seconds=delay,
                          unavailable=len(rejected), delivered=accepted,
                          first=first, second=second)), flush=True)


def replay(folder):
    db, logs = folder / 'db', folder / 'logs'
    db.mkdir()
    (logs / cid).mkdir(parents=True)
    (logs / cid / 'config.v2.json').write_text('{"Name":"/fixture-app"}')
    fixture['append'](logs, cid, ['INFO: already present'])
    opts = ['run', '--detach', '--pull=never', '--read-only', '--cap-drop=ALL',
            '--security-opt=no-new-privileges', '--memory=256m', '--pids-limit=96']
    run_id = secrets.token_hex(16)
    receiver = docker(*opts, '--label', f'{label}={run_id}', '--network=none',
                      *bind(HERE, '/test-delivery-restart.py'),
                      *bind(COMMON, '/test-full-config.py'), *bind(logs, '/fixtures', True),
                      fixture['PYTHON'], 'python', '-B', '/test-delivery-restart.py', '--probe')
    try:
        for phase in ('fail', 'recover'):
            owner = run_id + '-' + phase
            mounts = []
            for name in ('fluent-bit.conf', 'parsers.conf', 'docker-enrich.lua'):
                mounts += bind(HERE.parent / name, '/fluent-bit/etc/' + name)
            settings = [part for k, v in env.items() for part in ('--env', f'{k}={v}')]
            owned(receiver, run_id, running=True)
            collector = docker(*opts, '--label', f'{label}={owner}', '--network=container:' + receiver,
                               *settings, *mounts, *bind(logs, '/var/lib/docker/containers'),
                               *bind(db, '/fluent-bit/tail-db', True), fixture['IMAGES']['5.2.2'])
            try:
                if phase == 'fail':
                    wait_until(lambda: (logs / 'stop-ready').exists(), 65)
                    docker('stop', '--time=15', owned(collector, owner, running=True))
                    assert docker('inspect', '--format', '{{.State.ExitCode}}', collector) == '0'
                    chunks = [str(p.relative_to(db)) for p in (db / 'buffer').rglob('*') if p.is_file()]
                    print('Pending chunks after stop:', chunks, flush=True)
                    # A previously reconciled archive larger than max_chunks_up
                    # must stay outside storage.path. Preserve the one pending file.
                    target = db / 'buffer' / 'rejected'
                    target.mkdir(exist_ok=True)
                    chunk = next(db / x for x in chunks if x.endswith('.flb'))
                    for i in range(96):
                        (target / f'1-1730000000.{i:09d}.flb').write_bytes(chunk.read_bytes())
                    target.rename(db / 'archived-logpulse-confirmed')
                    (logs / 'up').touch()
                else:
                    rc = docker('wait', receiver, timeout=55)
                    print(docker('logs', receiver), flush=True)
                    assert rc == '0'
                    assert chunks, 'no inflight chunk on disk after stop'
            except Exception:
                print(docker('logs', collector)[-1800:])
                print(docker('logs', receiver)[-500:])
                raise
            finally:
                clean(collector, owner)
    finally:
        clean(receiver, run_id)


if __name__ == '__main__':
    if sys.argv[1:] == ['--probe']:
        probe()
    else:
        if subprocess.check_output(['docker', 'context', 'show'], text=True).strip() != 'desktop-linux' or docker(
                'context', 'inspect', 'desktop-linux', '--format', '{{.Endpoints.docker.Host}}') != 'npipe:////./pipe/dockerDesktopLinuxEngine':
            raise SystemExit('local desktop-linux is required')
        with tempfile.TemporaryDirectory(prefix='logpulse-delivery-') as tmp:
            replay(Path(tmp))
