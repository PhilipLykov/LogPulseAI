"""Run with python -B docker/fluent-bit/test_recover_rejected.py."""
import hashlib
import json
import os
from pathlib import Path
import struct
import tempfile
import time
import unittest
from unittest.mock import patch
import zlib

import recover_rejected as recovery


def chunk(data):
    crc = zlib.crc32(b'\0\0' + data)
    return b'\xc1\0' + struct.pack('>IIIIIH', crc, 0, len(data), len(data), crc, 0) + data + bytes(20)


# MessagePack [ [EventTime, {}], {collector, message} ]
ROW = (b'\x92\x92\xd7\0' + struct.pack('>II', 1797682542, 999927) +
       b'\x80\x82\xa9collector\xaafluent-bit\xa7message\xa5a\0bcd')
DATA = chunk(ROW * 2)


class TestRecovery(unittest.TestCase):
    @patch('builtins.print')
    def test_restart_gate_ignores_archived_receipts_but_blocks_live_files(self, _print):
        with tempfile.TemporaryDirectory() as tmp:
            volume = Path(tmp)
            folder = volume/'buffer'/'rejected'
            with self.assertRaises(recovery.Hold):
                recovery.check_restart(folder)
            folder.parent.mkdir()
            recovery.check_restart(folder)
            folder.mkdir()
            recovery.check_restart(folder)
            unknown = folder/'other'
            unknown.write_text('unexpected')
            with self.assertRaises(recovery.Hold):
                recovery.check_restart(folder)
            unknown.rename(folder/'complete.flb')
            with self.assertRaises(recovery.Hold):
                recovery.check_restart(folder)
            folder.rename(volume/'archived')
            self.assertEqual((volume/'archived'/'complete.flb').read_text(), 'unexpected')
            recovery.check_restart(folder)
            with patch('recover_rejected.inventory', return_value=dict(files=0, unsafe=0, truncated=True)):
                with self.assertRaises(recovery.Hold):
                    recovery.check_restart(folder)

    def test_time_and_encoding(self):
        body, n = recovery.decode(DATA)
        self.assertEqual(n, 2)
        rows = json.loads(body)
        self.assertTrue(rows[0]['timestamp'].endswith('.000999Z'))
        self.assertEqual(rows[1]['message'], 'a\0bcd')

    def test_fail_closed(self):
        for data in [DATA[:-24], DATA[:25] + b'x' + DATA[26:], DATA[:18]+bytes(4)+DATA[22:],
                     chunk(ROW + ROW[:-1]), chunk(ROW[:-1]+b'\xff'), chunk(ROW[:13]+b'\x91'*26),
                     chunk(ROW[:-6]+b'\xc7'), chunk(ROW.replace(b'fluent-bit',b'other-feed')),
                     chunk(ROW[:14]+b'\x83'+ROW[15:]+b'\xa7message\xa1a')]:
            with self.assertRaises((recovery.Hold, UnicodeError)):
                recovery.decode(data)

    @patch('recover_rejected.http.client.HTTPConnection')
    def test_transport(self, http):
        data, count = recovery.decode(DATA)
        response = http.return_value.getresponse.return_value
        receipt = hashlib.sha256(data).hexdigest()
        ack = dict(records=2, accepted=2, inserted=1, duplicates=1, rejected=0,
                   already_committed=False, receipt=receipt)
        for code, extra in [(429, {}),(500, {}),(200, {'records': 1}),(200, {'rejected': 1}),
                            (200, {'receipt':'0'*64}),(200, {'duplicates':0})]:
            response.status=code
            response.read.return_value=json.dumps({**ack, **extra})
            with self.assertRaises(recovery.Hold):
                recovery.deliver(data, count, 'fixture')
        response.read.return_value=json.dumps(ack)
        self.assertEqual(recovery.deliver(data, count, 'fixture'), 1)
        response.read.return_value=json.dumps(dict(records=2, inserted=0, rejected=0,
                                                   already_committed=True, receipt=receipt))
        self.assertEqual(recovery.deliver(data, count, 'fixture'), 0)
        self.assertEqual(http.return_value.request.call_args.args[1], '/api/v1/ingest/replay')

    @patch('recover_rejected.deliver')
    def test_rotate_around_failed_files(self, push):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            folder = state/'rejected'
            self.assertEqual(recovery.scan(folder)['files'], 0)
            folder.mkdir()
            for i in range(10):
                path = folder/f'{i}.flb'
                path.write_bytes(DATA)
                if i < 9:
                    os.utime(path, (time.time()-120,)*2)
            # Windows has no O_NOFOLLOW. Operational scan is Linux only.
            with patch.multiple(os, O_NOFOLLOW=getattr(os, 'O_NOFOLLOW', 0),
                                O_NONBLOCK=getattr(os, 'O_NONBLOCK', 0), create=True):
                report = recovery.scan(folder)
                self.assertEqual(report['verified'], 16)
                self.assertEqual(report['pending'], 2)
                push.assert_not_called()
                push.side_effect=TimeoutError()
                first=recovery.scan(folder, 'fixture', state)
                self.assertEqual(first['held'], {'io': 1})
                self.assertEqual(first['pending'], 9)
                push.side_effect=None
                push.return_value=0
                self.assertEqual(recovery.scan(folder,'fixture',state)['committed'], 8)
                self.assertEqual(recovery.scan(folder,'fixture',state)['committed'], 1)
                self.assertEqual(recovery.scan(folder,'fixture',state)['skipped'], 9)
                self.assertTrue(all(p.read_bytes()==DATA for p in folder.iterdir()))


    @patch('recover_rejected.ready', return_value=False)
    @patch('recover_rejected.local_feed')
    @patch('recover_rejected.scan', side_effect=AssertionError("must not decode"))
    @patch('builtins.print')
    def test_install_and_unavailable(self, output, scan, feed, ready):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as base:
            folder = Path(base)
            for i in range(150):
                (folder/f'{i}.flb').write_bytes(DATA)
            feed.return_value = (folder, 'fixture')
            with patch.object(recovery, 'sys', SimpleNamespace(argv=['cli', '--check'])), patch('os.umask'):
                recovery.main()
            info = json.loads(output.call_args.args[0])
            self.assertEqual((info['files'], info['bytes'], info['recent']), (150, 150*len(DATA), 150))
            self.assertFalse(info['truncated'])
            ready.assert_not_called()
            with patch.object(recovery, 'sys', SimpleNamespace(argv=['cli', '--apply'])), patch('os.umask'):
                recovery.main()
            self.assertEqual(json.loads(output.call_args.args[0])['deferred'], 'backend_unavailable')
            scan.assert_not_called()

    @patch('recover_rejected.deliver')
    def test_budget_progress_and_retry(self, push):
        with tempfile.TemporaryDirectory() as base, patch.multiple(
                os, O_NOFOLLOW=getattr(os, 'O_NOFOLLOW', 0),
                O_NONBLOCK=getattr(os, 'O_NONBLOCK', 0), create=True):
            state = Path(base)
            for i in range(4):
                path = state/f'{i}.flb'
                path.write_bytes(DATA)
                os.utime(path, (time.time()-120,)*2)
            push.side_effect = recovery.Hold('http_503')
            r = recovery.scan(state, 'test', state)
            self.assertEqual((r['held'], r['pending']), ({'http_503': 1}, 3))
            self.assertEqual(json.loads((state/'receipts.json').read_bytes())['cursor'], '0.flb')
            push.side_effect = [recovery.Hold('http_422'), 2]
            with patch('recover_rejected.time.monotonic', side_effect=[0, 0, 48, 80]):
                r = recovery.scan(state, 'test', state)
            self.assertEqual((r['held'], r['pending'], r['inserted']), ({'http_422': 1}, 2, 2))
            push.side_effect = None
            push.return_value = 2
            with patch.object(recovery,'MAX_FILE', len(DATA)):
                r = recovery.scan(state, 'test', state)
            self.assertEqual((r['inserted'], r['skipped'], r['pending']), (2,1,2))
            r = recovery.scan(state, 'test', state)
            self.assertEqual((r['inserted'], r['skipped']), (4,2))
            self.assertEqual(recovery.scan(state, 'test', state)['skipped'], 4)


    @patch('recover_rejected.deliver', return_value=1)
    def test_review_files_do_not_exhaust_budget(self, push):
        with tempfile.TemporaryDirectory() as base, patch.multiple(
                os, O_NOFOLLOW=getattr(os, 'O_NOFOLLOW', 0),
                O_NONBLOCK=getattr(os, 'O_NONBLOCK', 0), create=True):
            state = Path(base)
            for i in range(21):
                path = state/f'{i:02d}.flb'
                path.write_bytes(DATA)
                os.utime(path, (time.time()-(120 if i == 20 else 90000),)*2)
            review = recovery.scan(state, 'test', state)
            self.assertEqual((review['held'], review['committed']), ({'age': 20}, 1))
            self.assertEqual(recovery.scan(state,'test',state)['skipped'], 1)
            push.assert_called_once()
            self.assertEqual(len(list(state.glob('*.flb'))), 21)


    def test_scheduled_pacing_and_backoff(self):
        with tempfile.TemporaryDirectory() as base, patch.multiple(
                os, O_NOFOLLOW=getattr(os, 'O_NOFOLLOW', 0),
                O_NONBLOCK=getattr(os, 'O_NONBLOCK', 0), create=True):
            state = Path(base)
            for i in range(110):
                path = state/f'{i:03}.flb'
                path.write_bytes(chunk(ROW * 900) if i == 0 else DATA)
                os.utime(path, (time.time()-120,)*2)
            starts = []
            now = [10.0]
            def submit(data, count, key):
                starts.append(now[0])
                if len(starts) == 100:
                    raise recovery.Hold('http_429')
                return count
            with patch('recover_rejected.deliver', side_effect=submit), \
                    patch('recover_rejected.time.monotonic', side_effect=lambda: now[0]), \
                    patch('recover_rejected.time.sleep', side_effect=lambda t: now.__setitem__(0,now[0]+t)):
                r = recovery.scan(state, 'test', state, limit=1024, paced=True)
            self.assertEqual(len(starts),100)
            self.assertAlmostEqual(starts[1]-starts[0],1)
            self.assertAlmostEqual(starts[99]-starts[1],98*0.05)
            self.assertEqual((r['committed'],r['pending'],r['held']), (99,10,{'http_429':1}))
            self.assertEqual(r['remaining_bytes'],10*len(DATA))
            self.assertIsInstance(r['oldest_pending'],int)


if __name__ == '__main__':
    unittest.main()
