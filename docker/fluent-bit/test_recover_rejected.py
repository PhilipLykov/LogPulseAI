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
                self.assertEqual(recovery.scan(folder)['verified'], 18)
                push.assert_not_called()
                push.side_effect=TimeoutError()
                first=recovery.scan(folder, 'fixture', state)
                self.assertEqual(first['held'], {'io': 8})
                self.assertEqual(first['pending'], 2)
                push.side_effect=None
                push.return_value=0
                self.assertEqual(recovery.scan(folder,'fixture',state)['committed'], 8)
                self.assertEqual(recovery.scan(folder,'fixture',state)['committed'], 1)
                self.assertEqual(recovery.scan(folder,'fixture',state)['skipped'], 9)
                self.assertTrue(all(p.read_bytes()==DATA for p in folder.iterdir()))


if __name__ == '__main__':
    unittest.main()
