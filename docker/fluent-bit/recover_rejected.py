"""Recover verified Fluent Bit 5.2.2 rejected chunks, one transaction per file.

Default is offline validation. --apply uses the existing local collector's
authenticated loopback feed. Does not remove or edit any Fluent Bit files.
"""
import datetime as dt
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
import sys
import time
import zlib

MAX_FILE = 16 * 1024 * 1024
MAX_JSON = 48 * 1024 * 1024
MAX_ROWS = 65536
STATE = Path('/var/lib/logpulse-recovery')
CONTAINER = 'docker-log-collector-1'
DOCKER = '/usr/bin/docker'


class Hold(Exception):
    """The whole file must stay available for investigation."""


def require(ok, reason='invalid_chunk'):
    if not ok:
        raise Hold(reason)


class Reader:
    """Strict subset of MessagePack as written by Fluent Bit to ChunkIO.
    Unknown types, lossy conversions and malformed envelopes fail closed.
    """
    def __init__(self, data):
        self.buf = data
        self.pos = 0
        self.budget = 2_000_000

    def take(self, n):
        end = self.pos + n
        require(end <= len(self.buf))
        data = self.buf[self.pos:end]
        self.pos = end
        return data

    def uint(self, n):
        return int.from_bytes(self.take(n), 'big')

    def read(self, depth=0):
        self.budget -= 1
        require(depth <= 24 and self.budget >= 0, 'complexity')
        tag = self.uint(1)
        if tag < 128 or tag >= 224:
            return tag if tag < 128 else tag - 256
        if tag in (192, 194, 195):
            return {192: None, 194: False, 195: True}[tag]
        if 204 <= tag <= 211:
            n = int.from_bytes(self.take(1 << ((tag - 204) % 4)), 'big', signed=tag >= 208)
            require(abs(n) <= 9007199254740991, 'large_number')
            return n
        if tag in (202, 203):
            # Native HTTP float formatting is not reliably reversible.
            raise Hold('float')
        if 160 <= tag <= 191 or 217 <= tag <= 219:
            n = tag - 160 if tag < 192 else self.uint(1 << (tag - 217))
            return self.take(n).decode('utf-8')
        if 144 <= tag <= 159 or tag in (220, 221):
            size = tag - 144 if tag < 160 else self.uint(2 if tag == 220 else 4)
            require(size <= 65536)
            return [self.read(depth + 1) for _ in range(size)]
        if 128 <= tag <= 143 or tag in (222, 223):
            size = tag - 128 if tag < 144 else self.uint(2 if tag == 222 else 4)
            require(size <= 4096)
            obj = {}
            for _ in range(size):
                key = self.read(depth + 1)
                require(isinstance(key, str) and key not in obj and
                        not re.fullmatch(r'0|[1-9][0-9]{0,9}', key), 'map_key')
                obj[key] = self.read(depth + 1)
            return obj
        raise Hold('unsupported_type')

    def event(self):
        require(self.take(1) == b'\x92', 'envelope')
        metadata = self.buf[self.pos:self.pos+1] == b'\x92'
        if metadata:
            self.take(1)
        # Fluent EventTime, not a timestamp recomputed from "time" or mtime.
        if self.buf[self.pos:self.pos+2] == b'\xd7\x00':
            self.take(2)
            seconds, ns = self.uint(4), self.uint(4)
        else:
            seconds, ns = self.read(), 0
        require(type(seconds) is int and 0 < seconds <= 0xffffffff and ns < 10**9, 'clock')
        stamp = dt.datetime.fromtimestamp(seconds, dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
        if metadata:
            require(isinstance(self.read(), dict), 'metadata')
        body = self.read()
        require(isinstance(body, dict) and body.get('collector') == 'fluent-bit'
                and 'timestamp' not in body, 'collector')
        return {'timestamp': f'{stamp}.{ns // 1000:06d}Z', **body}


def decode(raw):
    # v5.2.2 cio_file.c: network order primary / shadow length and CRC.
    # CRC includes the zero metadata length, excludes unused file padding.
    require(24 < len(raw) <= MAX_FILE and raw[:2] == b'\xc1\x00')
    crc, reserved, length, shadow, mirror, meta = struct.unpack('>IIIIIH', raw[2:24])
    require(not reserved and not meta and length == shadow and 0 < length <= len(raw)-24)
    require(crc == mirror == zlib.crc32(raw[22:24+length]), 'checksum')
    r = Reader(raw[24:24+length])
    events = []
    while r.pos < length:
        require(len(events) < MAX_ROWS, 'too_many_records')
        events.append(r.event())
    data = json.dumps(events, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()
    require(len(data) <= MAX_JSON, 'body_limit')
    return data, len(events)


def local_feed():
    # Resolve only the designated collector, its storage mount and its own
    # loopback feed. Never forward the key to a URL supplied in a record.
    fmt = ('{{.State.Running}}\n{{.HostConfig.NetworkMode}}\n'
           '{{range .Mounts}}{{if eq .Destination "/fluent-bit/tail-db"}}'
           '{{.Source}}{{end}}{{end}}\n'
           '{{range .Config.Env}}{{if or (eq (index (split . "=") 0) "INGEST_HOST") '
           '(eq (index (split . "=") 0) "INGEST_PORT") '
           '(eq (index (split . "=") 0) "INGEST_API_KEY")}}{{println .}}{{end}}{{end}}')
    result = subprocess.run([DOCKER, '--host', 'unix:///var/run/docker.sock', 'inspect',
                             '--type', 'container', '--format', fmt, CONTAINER],
                            capture_output=True, timeout=10, check=True)
    lines = result.stdout.decode().splitlines()
    require(lines[:2] == ['true', 'host'] and len(lines) >= 6, 'collector')
    root = Path(lines[2])
    require(root.resolve() == root and root.is_dir() and root.name == '_data'
            and root.parent.name == 'docker_fluent-bit-db', 'volume')
    env = dict(v.split('=', 1) for v in lines[3:] if v)
    require(env['INGEST_HOST'] == '127.0.0.1' and env['INGEST_PORT'] == '3000'
            and env['INGEST_API_KEY'], 'feed')
    path = root/'buffer'/'rejected'
    require(path.resolve() == path, 'volume')
    return path, env['INGEST_API_KEY']


def deliver(data, count, key):
    client = http.client.HTTPConnection('127.0.0.1', 3000, timeout=40)
    try:
        client.request('POST', '/api/v1/ingest/replay', data,
                       {'Content-Type': 'application/json', 'X-API-Key': key})
        response = client.getresponse()
        require(response.status == 200, 'http_' + str(response.status))
        ack = json.loads(response.read(4096))
    finally:
        client.close()
    require(isinstance(ack, dict) and ack.get('records') == count and ack.get('rejected') == 0
            and isinstance(ack.get('receipt'), str) and re.fullmatch('[0-9a-f]{64}', ack['receipt']),
            'receipt')
    require(hashlib.sha256(data).hexdigest() == ack['receipt'], 'receipt_mismatch')
    if ack.get('already_committed') is True:
        require(ack.get('inserted') == 0, 'receipt')
    else:
        require(ack.get('already_committed') is False and
                all(type(ack.get(k)) is int and ack[k] >= 0 for k in ('accepted', 'inserted', 'duplicates'))
                and ack['inserted'] + ack['duplicates'] == ack['accepted'] > 0, 'receipt')
    return ack['inserted']


def inventory(directory):
    """Installation check. Do not decode data or contact the ingest service."""
    result = dict(files=0, bytes=0, recent=0, unsafe=0, truncated=False)
    if not directory.exists():
        require(directory.parent.is_dir(), 'buffer_missing')
        return result
    require(directory.is_dir() and not directory.is_symlink(), 'volume')
    deadline = time.monotonic() + 5
    now = time.time()
    with os.scandir(directory) as entries:
        for i, entry in enumerate(entries):
            if i >= 100000 or time.monotonic() >= deadline:
                result['truncated'] = True
                break
            if not entry.name.endswith('.flb'):
                continue
            try:
                info = os.lstat(entry.path)
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                result['unsafe'] += 1
                continue
            result['files'] += 1
            result['bytes'] += info.st_size
            result['recent'] += int(now - info.st_mtime < 90)
    return result


def check_restart(directory):
    """A completed delivery can still occupy ChunkIO slots on cold start."""
    require(not directory.is_symlink(), 'volume')
    result = inventory(directory)
    print(json.dumps(result), flush=True)
    require(not (result['truncated'] or result['unsafe'] or result['files']), 'rejected_stream_present')
    # Catch unexpected entries and files created during the inventory.
    if directory.exists():
        with os.scandir(directory) as entries:
            require(next(entries, None) is None, 'rejected_stream_changed')


def ready():
    client = http.client.HTTPConnection('127.0.0.1', 3000, timeout=3)
    try:
        client.request('GET', '/healthz')
        response = client.getresponse()
        return response.status == 200 and json.loads(response.read(4096)).get('status') == 'ok'
    except (OSError, http.client.HTTPException, ValueError, AttributeError):
        return False
    finally:
        client.close()


def scan(directory, key=None, state=STATE, *, limit=8, paced=False):
    # Keep the live ChunkIO stream under exclusive ownership of Fluent Bit.
    # Only a bounded record of completed file identities lives outside it.
    report = dict(files=0, stable=0, verified=0, committed=0, inserted=0, skipped=0, held={}, pending=0)
    if not directory.exists():
        require(directory.parent.is_dir(), 'buffer_missing')
        return report
    require(directory.is_dir() and not directory.is_symlink(), 'volume')
    progress = state/'receipts.json'
    prior = json.loads(progress.read_bytes()) if key and progress.exists() else {}
    prev = set(prior.get('completed', []))
    cursor = prior.get('cursor', '')
    keep = set()
    attempted = 0
    # Leave time for one final HTTP timeout, persisting state and clean exit.
    deadline = time.monotonic() + (65 if key else 12)
    paused = False
    byte_count = 0
    next_send = 0.0
    report.update(remaining_bytes=0, oldest_pending=None)
    def pending(info):
        report['pending'] += 1
        report['remaining_bytes'] += info.st_size
        stamp = int(info.st_mtime)
        report['oldest_pending'] = min(report['oldest_pending'] or stamp, stamp)
    for path in sorted(directory.glob('*.flb'), key=lambda p: (p.name <= cursor, p.name)):
        report['files'] += 1
        try:
            before = path.lstat()
            require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1, 'file')
            if time.time() - before.st_mtime < 90:
                report['pending'] += 1
                continue
            report['stable'] += 1
            require(24 < before.st_size <= MAX_FILE, 'size')
            identity = f'{before.st_ino}:{before.st_mtime_ns}:{before.st_ctime_ns}:{before.st_size}'
            if identity in prev:
                keep.add(identity)
                report['skipped'] += 1
                continue
            if key:
                require(time.time() - before.st_mtime <= 86400, 'age')
            if (paused or attempted >= limit or max(next_send, time.monotonic()) >= deadline or
                    byte_count + before.st_size > MAX_FILE):
                paused = True
                pending(before)
                continue
            attempted += 1
            byte_count += before.st_size
            cursor = path.name
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                after = os.fstat(f.fileno())
                require(os.path.samestat(before, after) and stat.S_ISREG(after.st_mode), 'changed')
                raw = f.read(MAX_FILE+1)
                after = os.fstat(f.fileno())
            require(len(raw) == before.st_size and before.st_mtime_ns == after.st_mtime_ns, 'changed')
            blob, n = decode(raw)
            report['verified'] += n
            if key:
                # Stop this pass on a transport failure. File-specific
                # validation failures must not starve subsequent files.
                try:
                    if paced:
                        # One in flight. Reserve headroom in the 50/s feed bucket
                        # for live delivery. A large file consumes the next turns.
                        wait = next_send - time.monotonic()
                        if wait > 0:
                            time.sleep(wait)
                        started = time.monotonic()
                        if started >= deadline:
                            pending(before)
                            paused = True
                            continue
                        next_send = started + max(0.05, n / 900)
                    inserted = deliver(blob, n, key)
                except Hold as exc:
                    paused = str(exc) != 'http_422'
                    raise
                except (OSError, http.client.HTTPException, ValueError):
                    paused = True
                    raise
                report['inserted'] += inserted
                report['committed'] += 1
                keep.add(identity)
        except Hold as err:
            reason = str(err)
        except (ValueError, UnicodeError, OverflowError, struct.error):
            reason = 'encoding'
        except (OSError, http.client.HTTPException):
            reason = 'io'
        else:
            continue
        report['held'][reason] = report['held'].get(reason, 0) + 1
    updated = dict(completed=sorted(keep), cursor=cursor)
    if key and updated != prior:
        tmp = state/'receipts.tmp'
        with tmp.open('w', encoding='ascii') as f:
            json.dump(updated, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, progress)
    return report


def publish(report):
    # Optional systemd runtime directory. No paths, identifiers or log text.
    runtime = Path('/run/logpulse-recovery')
    data = json.dumps(dict(at=int(time.time()), **report), sort_keys=True)
    print(data, flush=True)
    if os.environ.get('RUNTIME_DIRECTORY') == str(runtime):
        require(runtime.resolve() == runtime and runtime.stat().st_uid == 0
                and not runtime.stat().st_mode & 0o022, 'runtime')
        tmp = runtime/'status.tmp'
        with tmp.open('w', encoding='ascii') as f:
            f.write(data)
            os.fchmod(f.fileno(), 0o644)
        os.replace(tmp, runtime/'status.json')


def main():
    require(sys.argv[1:] in ([], ['--apply'], ['--check'], ['--check-restart']), 'usage')
    os.umask(0o077)
    location, key = local_feed()
    if sys.argv[1:] == ['--check-restart']:
        check_restart(location)
        return
    if sys.argv[1:] == ['--check']:
        print(json.dumps(inventory(location)))
        return
    if not sys.argv[1:]:
        print(json.dumps(scan(location)))
        return
    if not ready():
        publish(dict(deferred='backend_unavailable', **inventory(location)))
        return
    import fcntl
    STATE.mkdir(mode=0o700, exist_ok=True)
    require(STATE.resolve() == STATE and STATE.stat().st_uid == 0 and
            not STATE.stat().st_mode & 0o077, 'state')
    with (STATE/'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        report = scan(location, key, limit=1024, paced=True)
        publish(report)
        if report['held']:
            sys.exit(2)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        sys.exit('Recovery deferred: ' + (str(exc) if isinstance(exc, Hold) else type(exc).__name__))
