"""Independent, keyless LogPulse probes. No dependencies on the event or AI queues."""
import argparse
import concurrent.futures
import datetime
import http.client
import ipaddress
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def sample(host, port, path):
    conn = http.client.HTTPConnection(host, port, timeout=2.5)
    try:
        conn.request("GET", path, headers={"Connection": "close"})
        response = conn.getresponse()
        if response.status != 200:
            return None
        body = response.read(131073)
        if len(body) > 131072:
            return None
        if path == "/":
            return b"<title>LogPulse AI" in body
        return json.loads(body)
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        conn.close()


def resolves(name):
    # Bound libc resolver retries even when every nameserver is unavailable.
    try:
        r = subprocess.run([sys.executable, "-I", "-c",
                            "import socket,sys;socket.getaddrinfo(sys.argv[1],None)", name],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=3)
        return r.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def check(host, name=None):
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        ui, backend, collector = [pool.submit(sample, host, *pair) for pair in (
            (8070, "/"), (3000, "/readyz"), (2020, "/api/v1/metrics"))]
    result = {"dashboard": ui.result() is True, "backend_db":
              isinstance(backend.result(), dict) and backend.result().get("ready") is True,
              "collector": False}
    counts = None
    try:
        data = collector.result()
        http = data["output"]["http.0"]
        counts = {k: int(http[k]) for k in ("proc_records", "dropped_records", "retries_failed", "retries")}
        counts["incoming"] = sum(int(item["records"]) for item in data["input"].values())
        result["collector"] = True
    except (TypeError, KeyError, ValueError, AttributeError):
        pass
    if name:
        result["name_resolution"] = resolves(name)
    return result, counts


def advance(old, observed, counts, now):
    """Confirm transitions with actual checks. Inactivity never repairs delivery."""
    fresh = 0 <= now - old.get("at", 0) <= 45
    prev = old.get("counts")
    events = []
    current = dict(observed)
    if counts and prev and all(counts[k] >= prev[k] for k in counts):
        dropped = counts["dropped_records"] - prev["dropped_records"]
        exhausted = counts["retries_failed"] - prev["retries_failed"]
        if dropped or exhausted:
            events.append(f"Delivery degradation, dropped delta {dropped}, exhausted retries delta {exhausted}. Verify replay.")
        if counts["proc_records"] > prev["proc_records"]:
            current["forwarding"] = True
        elif counts["incoming"] > prev["incoming"] or counts["retries"] > prev["retries"]:
            current["forwarding"] = False
    checks = dict(old.get("checks", {}))
    for key in set(checks).union(current):
        point = checks.get(key, {})
        state = point.get("state", "unknown")
        value = current.get(key)
        good = (point.get("good", 0) if fresh else 0) + 1 if value is True else 0
        bad = (point.get("bad", 0) if fresh else 0) + 1 if value is False else 0
        if bad >= 3 and state != "failed":
            events.append(key + " failed from this observer. Verify path and service.")
            state = "failed"
        if good >= 2:
            if state == "failed":
                events.append(key + " probe passed twice. Data completeness unverified.")
            state = "ok"
        checks[key] = dict(state=state, good=good, bad=bad, observed=value,
                           last_proof=now if value is not None else point.get("last_proof"))
    history = old.get("history", []) + [dict(at=now, message=event) for event in events]
    return dict(at=now, utc=datetime.datetime.fromtimestamp(now, datetime.timezone.utc).isoformat(),
                checks=checks, counts=counts, history=history[-80:], samples=old.get("samples", 0)+1), events


def store(file, obj):
    with tempfile.NamedTemporaryFile(dir=file.parent, mode="w", delete=False, encoding="utf8") as f:
        json.dump(obj, f, indent=2)
        name = f.name
    os.replace(name, file)


def run(host, file, duration, journal, name=None):
    end = time.monotonic()+duration
    if file.exists():
        state = json.loads(file.read_text(encoding="utf8"))
        if state.get("host") != host:
            raise ValueError("Unexpected target in state")
    else:
        state = {}
    while True:
        start = time.monotonic()
        state, messages = advance(state, *check(host, name), int(time.time()))
        state["host"] = host
        store(file, state)
        for message in messages:
            if journal and sys.platform == "linux":
                import syslog
                syslog.openlog("logpulse-availability")
                syslog.syslog(syslog.LOG_NOTICE if "passed twice" in message else syslog.LOG_WARNING, message)
            elif sys.stdout:
                print(message, flush=True)
        if start+10 >= end:
            break
        time.sleep(max(0, start+10-time.monotonic()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", type=ipaddress.ip_address, default="127.0.0.1")
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--seconds", type=int, choices=[0, 55, 600, 3600], default=0)
    parser.add_argument("--journal", action="store_true")
    parser.add_argument("--resolve", help="Optional configured service name for the OS resolver")
    args = parser.parse_args()
    run(str(args.host), args.state, args.seconds, args.journal, args.resolve)
