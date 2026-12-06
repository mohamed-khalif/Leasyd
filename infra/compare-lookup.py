#!/usr/bin/env python3
"""Before obs-index-lookup switches to the Rust engine: the same lookups to the Python function and to
obs-index-lookup-rust (deploy-phase3.sh with ENGINE=rust RUST_FUNCTIONS=obs-index-lookup-rust), which
must return the same files and counts (`ms` and `read_units` aside). Read-only.

    AWS_DEFAULT_REGION=us-east-1 python3 infra/compare-lookup.py [ACCOUNT ...] [--match field=value ...]

Per account and signal: the last hour, the last day and the last 7 days, all services and one; IDs
that exist nowhere (day and hour filters, blooms); and each --match given (a real trace or request
id). New files can land between the two calls: a lookup that differs is asked again once.
"""
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import boto3

lam = boto3.client("lambda")
SIGNALS = ["logs", "traces", "metrics"]


def accounts():
    out = subprocess.run(["infra/tenant.sh", "list"], capture_output=True, text=True, check=True).stdout
    return [line.split()[0] for line in out.splitlines() if len(line.split()) > 1 and line.split()[1] == "active"]


def call(function, event):
    r = lam.invoke(FunctionName=function, Payload=json.dumps(event).encode())
    out = json.loads(r["Payload"].read() or b"{}")
    if r.get("FunctionError"):
        return {"error": True}
    for k in ("ms", "read_units"):
        out.get("stats", {}).pop(k, None)
    return out


def both(event):
    with ThreadPoolExecutor(2) as pool:
        py, rs = pool.map(lambda f: call(f, event), ["obs-index-lookup", "obs-index-lookup-rust"])
    return py, rs


def lookups(tenant, matches):
    now = datetime.now(timezone.utc)
    iso = lambda t: t.strftime("%Y-%m-%dT%H:%M:%SZ")
    for signal in SIGNALS:
        for hours in (1, 24, 24 * 7):
            base = {"tenant": tenant, "signal": signal, "start": iso(now - timedelta(hours=hours)), "end": iso(now)}
            yield base
            yield {**base, "match": {"trace_id": "0" * 31 + "1"}}
            yield {**base, "match": {"request.id": "no-such-request"}}
            for m in matches:
                yield {**base, "match": m}
    yield {"tenant": tenant, "start": iso(now), "end": iso(now - timedelta(hours=1))}   # refused by both
    yield {"tenant": "Not_A_Tenant", "start": iso(now - timedelta(hours=1)), "end": iso(now)}


def main(args):
    matches = [dict([a.split("=", 1)]) for a in args if "=" in a]
    tenants = [a for a in args if "=" not in a and a != "--match"] or accounts()
    same = differ = files = 0
    for tenant in tenants:
        for event in lookups(tenant, matches):
            py, rs = both(event)
            if py != rs:
                py, rs = both(event)
            if py == rs:
                same += 1
                files += len(py.get("files", []))
            else:
                differ += 1
                print("DIFFERS", json.dumps(event))
                print("  python", json.dumps(py)[:2000])
                print("  rust  ", json.dumps(rs)[:2000])
    print(f"{same} lookups the same ({files} files), {differ} different")
    return 1 if differ else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
