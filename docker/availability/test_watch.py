import unittest
from unittest.mock import patch
from subprocess import TimeoutExpired
from watch import advance, resolves


class Availability(unittest.TestCase):
    def test_resolver_timeout_and_local_lookup(self):
        self.assertTrue(resolves("localhost"))
        with patch("watch.subprocess.run", side_effect=TimeoutExpired("resolver", 3)):
            self.assertFalse(resolves("localhost"))

    def test_loss_silence_and_explicit_recovery(self):
        state = {}
        for t in [1000, 1010, 1020]:
            state, _ = advance(state, {"collector": True}, {"proc_records": 10, "incoming": t,
                                "dropped_records": 0, "retries_failed": 0, "retries": 1}, t)
        counts = dict(state["counts"], incoming=1100, dropped_records=3)
        state, events = advance(state, {"collector": True}, counts, 1030)
        self.assertEqual(len(events), 2)
        for t in [1040, 1050]:
            state, events = advance(state, {"collector": True}, counts, t)
            self.assertEqual(events, [])
            self.assertEqual(state["checks"]["forwarding"]["state"], "failed")
        for t in [1060, 1070]:
            state, events = advance(state, {"collector": True}, dict(counts, proc_records=t), t)
        self.assertEqual(len(events), 1)

    def test_missed_probes_and_blips(self):
        state = {}
        for n, ok in [(10, False), (20, False), (90, False), (100, True), (110, False), (120, False)]:
            state, events = advance(state, {"backend_db": ok}, None, n)
            self.assertFalse(events)
        state, events = advance(state, {"backend_db": False}, None, 130)
        self.assertEqual(len(events), 1)
        state, events = advance(state, {"backend_db": False}, None, 140)
        self.assertFalse(events)
        for n in (150, 160):
            state, events = advance(state, {"backend_db": True}, None, n)
        self.assertEqual(len(events), 1)


if __name__ == "__main__":
    unittest.main()
