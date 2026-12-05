"""Profiles end to end without AWS: OTLP profiles shaped like the OpenTelemetry eBPF profiler's ->
ingest's rows (ingest/profiles.py) -> raw files -> compaction and the fast lane -> read-only SQL,
the way the Profiling page and the AI SRE ask for flame graphs and comparisons."""
import gzip
import os
import sys
from datetime import datetime, timezone

import boto3

from test_fastlane import aws, ctx  # noqa: F401  (fixture)
import compact
import query

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ingest"))
import profiles  # noqa: E402
import sample_profiles as sp  # noqa: E402

DAY = "2026-09-26"
T10 = int(datetime(2026, 9, 26, 10, 5, tzinfo=timezone.utc).timestamp()) * 10**9
T11 = int(datetime(2026, 9, 26, 11, 5, tzinfo=timezone.utc).timestamp()) * 10**9
S, E = f"{DAY}T00:00:00Z", f"{DAY}T23:59:59Z"


def raw(t0):
    doc, kept, refused, _ = profiles.to_rows(sp.checkout(t0), t0, 0, 2 * t0)
    assert kept and not refused
    return gzip.compress(b"".join(profiles.to_records(doc, 1_000_000)))


def test_compact_profiles_to_parquet(tmp_path):
    p = tmp_path / "in.json.gz"
    p.write_bytes(raw(T10))
    written = compact.compact("profiles", [str(p)], str(tmp_path / "out"), "b1", DAY, "10")
    assert {w["service"] for w in written} == {"checkout", "nginx", "payments"}
    import duckdb
    rows = duckdb.sql(f"""SELECT service, profile_type, frames, value, weight_ns, resource_attributes['process.pid']
                          FROM read_parquet('{tmp_path}/out/**/*.parquet') ORDER BY value DESC""").fetchall()
    top = rows[0]
    assert top[:5] == ("checkout", "cpu", ["main", "app.handle", "pricing.compute"], 30, 30 * sp.PERIOD_NS)
    assert top[5] == "4242"
    assert all(w["bloom"].n == 0 for w in written)    # no ID columns to look up


def put(key, body):
    boto3.client("s3").put_object(Bucket="obs-data-test", Key=key, Body=body)


def test_flame_graph_and_comparison_over_parquet_and_fast_lane(aws, monkeypatch):  # noqa: F811
    handler, lookup = aws
    put(f"_incoming/tenant=acme/profiles/dt={DAY}/hour=10/a.json.gz", raw(T10))
    hour = {"tenant": "acme", "signal": "profiles", "dt": DAY, "hour": "10"}
    for b in handler.dispatcher({"plan_only": hour}, ctx(0))["planned"]:
        handler.worker({**hour, "batch_id": b}, ctx(1))
    key = f"_incoming/tenant=acme/profiles/dt={DAY}/hour=11/b.json.gz"
    put(key, raw(T11))
    handler.recent_indexer({"detail": {"object": {"key": key}}}, None)
    monkeypatch.setattr(query, "lookup", lookup)

    def sql(text, start=S, end=E, services=None, tenant="acme"):
        out = query.run_sql(tenant, text, start, end, invoke_worker=query.run_sql_worker, services=services)
        assert not out.get("error"), out
        return out["rows"]

    # The flame graph's question: CPU time per stack of one service.
    stacks = sql("""SELECT frames, sum(value) AS samples, sum(weight_ns) AS cpu_ns FROM profiles
                    WHERE service = 'checkout' AND profile_type = 'cpu' GROUP BY frames ORDER BY samples DESC""",
                 services=["checkout"])
    assert stacks[0][0] == ["main", "app.handle", "pricing.compute"] and stacks[0][1] == 60    # both hours
    assert sum(r[1] for r in stacks) == 2 * (30 + 10 + 5)
    # Top functions by self time (the leaf of each stack).
    top = sql("""SELECT frames[-1] AS fn, sum(value) AS self FROM profiles WHERE service = 'checkout'
                 GROUP BY 1 ORDER BY 2 DESC, 1""")
    assert top[0] == ["pricing.compute", 60]
    # Compare two time ranges: the second hour only.
    later = sql("SELECT sum(value) FROM profiles WHERE service = 'checkout'", start=f"{DAY}T11:00:00Z")
    assert later == [[45]]
    # Services that have profiles, and nothing for another tenant.
    assert [r[0] for r in sql("SELECT DISTINCT service FROM profiles ORDER BY 1")] == ["checkout", "nginx", "payments"]
    assert sql("SELECT count(*) FROM profiles", tenant="globex") == [[0]]
