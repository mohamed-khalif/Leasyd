import base64
import gzip
import json
import os
import sys

import pytest
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceRequest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue
from opentelemetry.proto.logs.v1.logs_pb2 import LogRecord, ResourceLogs, ScopeLogs
from opentelemetry.proto.resource.v1.resource_pb2 import Resource
from opentelemetry.proto.trace.v1.trace_pb2 import ResourceSpans, ScopeSpans, Span

os.environ.update(AWS_DEFAULT_REGION="us-east-1", AWS_ACCESS_KEY_ID="testing", AWS_SECRET_ACCESS_KEY="testing")
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "compaction"))

import ingest  # noqa: E402

H20 = 1790452800 * 10**9
TRACE = bytes.fromhex("5b8efff798038103d269b633813fc60c")


def kv(k, v):
    return KeyValue(key=k, value=AnyValue(string_value=v))


def logs_pb(n=3, service="api", body="hello", extra_resource=()):
    return ExportLogsServiceRequest(resource_logs=[ResourceLogs(
        resource=Resource(attributes=[kv("service.name", service), *extra_resource]),
        scope_logs=[ScopeLogs(log_records=[
            LogRecord(time_unix_nano=H20 + i, severity_number=9, severity_text="Info",
                      body=AnyValue(string_value=body), trace_id=TRACE,
                      attributes=[kv("request.id", f"r{i}")])
            for i in range(n)])])])


def records(signal, msg):
    """What alerts and synthetics store for an OTLP message: its records, back to back."""
    doc = ingest.parse(signal, msg.SerializeToString(), "application/x-protobuf")
    return b"".join(ingest.to_records(signal, doc))


def docs(data):
    return [json.loads(line) for line in data.decode().splitlines()]


def test_protobuf_becomes_otlp_json_with_hex_ids_and_no_reserved_attributes():
    msg = logs_pb(n=2, extra_resource=[kv("obs.tenant", "someone-else")])
    [doc] = docs(records("logs", msg))
    rl = doc["resourceLogs"][0]
    assert [a["key"] for a in rl["resource"]["attributes"]] == ["service.name"]   # obs.* stripped
    lr = rl["scopeLogs"][0]["logRecords"]
    assert len(lr) == 2 and lr[0]["traceId"] == TRACE.hex() and lr[0]["severityNumber"] == 9


def test_json_body_and_bad_bodies():
    body = json.dumps({"resourceLogs": [{"scopeLogs": [{"logRecords": [{"body": {"stringValue": "hi"}}]}]}]}).encode()
    assert ingest.parse("logs", body, "application/json")["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]["body"] == {"stringValue": "hi"}
    for body, ctype, status in ((b"not json", "application/json", 400), (b"[1]", "application/json", 400),
                                (b"\xff\xff", "application/x-protobuf", 400), (b"{}", "text/plain", 415)):
        with pytest.raises(ingest.HttpError) as e:
            ingest.parse("logs", body, ctype)
        assert e.value.status == status


def test_a_payload_for_another_signal_is_refused_with_the_right_one():
    spans = {"resourceSpans": [{"scopeSpans": [{"spans": [{"name": "x"}]}]}]}
    with pytest.raises(ingest.HttpError) as e:
        ingest.parse("logs", json.dumps(spans).encode(), "application/json")
    assert e.value.status == 400 and "/v1/traces" in str(e.value)


def test_large_request_split_under_record_limit():
    doc = ingest.parse("logs", logs_pb(n=3000, body="x" * 1000).SerializeToString(), "application/x-protobuf")
    recs = list(ingest.to_records("logs", doc))
    assert len(recs) >= 4 and all(len(r) <= ingest.MAX_RECORD_BYTES for r in recs)
    n = sum(len(sl["logRecords"]) for r in recs for d in docs(r) for rl in d["resourceLogs"] for sl in rl["scopeLogs"])
    assert n == 3000


def test_oversized_single_log_truncated():
    [doc] = docs(records("logs", logs_pb(n=1, body="y" * 2_000_000)))
    rec = doc["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]
    assert len(rec["body"]["stringValue"]) == ingest.TRUNCATED_BODY_BYTES
    assert {"key": "log.body.truncated", "value": {"boolValue": True}} in rec["attributes"]


def test_compaction_reads_what_is_stored(tmp_path):
    """A raw file is records back to back (gzip members, or one gzip stream); compaction reads either."""
    import compact
    parts = [records("logs", logs_pb(n=5, service="api")), records("logs", logs_pb(n=7, service="web")),
             records("logs", logs_pb(n=2500, service="big", body="b" * 1000))]
    obj = tmp_path / "raw.json.gz"
    obj.write_bytes(b"".join(gzip.compress(p) for p in parts))
    written = compact.compact_logs([str(obj)], str(tmp_path / "out"), "b1", "2026-09-26", "20")
    assert sorted((w["service"], w["rows"]) for w in written) == [("api", 5), ("big", 2500), ("web", 7)]
    assert written[0]["bloom"].might_contain(compact.bloom.term("trace_id", TRACE.hex()))


def test_compaction_reads_traces_and_metrics_from_protobuf(tmp_path):
    """Protobuf spans and metric points survive ingest's JSON conversion
    (hex ids, integer enums, int64s as strings) and compact to Parquet."""
    import compact
    import duckdb
    from opentelemetry.proto.collector.metrics.v1.metrics_service_pb2 import ExportMetricsServiceRequest
    from opentelemetry.proto.metrics.v1.metrics_pb2 import (
        AggregationTemporality, Gauge, Histogram, HistogramDataPoint, Metric, NumberDataPoint,
        ResourceMetrics, ScopeMetrics, Sum)
    from opentelemetry.proto.trace.v1.trace_pb2 import Status

    spans = ExportTraceServiceRequest(resource_spans=[ResourceSpans(
        resource=Resource(attributes=[kv("service.name", "api")]),
        scope_spans=[ScopeSpans(spans=[
            Span(trace_id=TRACE, span_id=bytes(range(8)), parent_span_id=bytes(range(1, 9)), name="GET /x",
                 kind=Span.SPAN_KIND_SERVER, start_time_unix_nano=H20 + i, end_time_unix_nano=H20 + i + 1500,
                 status=Status(code=Status.STATUS_CODE_ERROR, message="bad"),
                 events=[Span.Event(time_unix_nano=H20 + i + 10, name="e")])
            for i in range(4)])])])
    metrics = ExportMetricsServiceRequest(resource_metrics=[ResourceMetrics(
        resource=Resource(attributes=[kv("service.name", "api")]),
        scope_metrics=[ScopeMetrics(metrics=[
            Metric(name="cpu", gauge=Gauge(data_points=[NumberDataPoint(time_unix_nano=H20 + 1, as_double=0.25)])),
            Metric(name="reqs", sum=Sum(aggregation_temporality=AggregationTemporality.AGGREGATION_TEMPORALITY_CUMULATIVE,
                                        is_monotonic=True,
                                        data_points=[NumberDataPoint(time_unix_nano=H20 + 2, as_int=2**40)])),
            Metric(name="lat", histogram=Histogram(
                aggregation_temporality=AggregationTemporality.AGGREGATION_TEMPORALITY_DELTA,
                data_points=[HistogramDataPoint(time_unix_nano=H20 + 3, count=3, sum=7.5,
                                                bucket_counts=[1, 2], explicit_bounds=[5.0])])),
        ])])])
    for signal, body in (("traces", spans), ("metrics", metrics)):
        obj = tmp_path / f"{signal}.json.gz"
        obj.write_bytes(gzip.compress(records(signal, body)))
        [w] = compact.compact(signal, [str(obj)], str(tmp_path / signal), "b1", "2026-09-26", "20")
        con = duckdb.connect()
        con.execute(f"CREATE VIEW t AS SELECT * FROM read_parquet('{w['path']}')")
        if signal == "traces":
            assert w["rows"] == 4
            assert w["bloom"].might_contain(compact.bloom.term("trace_id", TRACE.hex()))
            assert con.execute("SELECT DISTINCT trace_id, span_id, parent_span_id, kind, status_code, "
                               "duration_ns, len(events) FROM t").fetchall() == [
                (TRACE.hex(), bytes(range(8)).hex(), bytes(range(1, 9)).hex(), 2, 2, 1500, 1)]
        else:
            got = con.execute("SELECT metric_name, metric_type, value, temporality, is_monotonic, count, sum, "
                              "bucket_counts, explicit_bounds FROM t ORDER BY metric_name").fetchall()
            assert got == [("cpu", "gauge", 0.25, None, None, None, None, None, None),
                           ("lat", "histogram", None, 1, None, 3, 7.5, [1, 2], [5.0]),
                           ("reqs", "sum", float(2**40), 2, True, None, None, None, None)]




class _FakeS3:
    def __init__(self, fail=False):
        self.puts, self.fail = [], fail

    def put_object(self, **kw):
        if self.fail:
            raise RuntimeError("SlowDown")
        self.puts.append(kw)


def test_records_go_to_the_write_ahead_log(monkeypatch):
    """One object per call, named as the Rust ingest names them, holding the records back to back."""
    import re
    s3 = _FakeS3()
    monkeypatch.setattr(ingest, "WAL_BUCKET", "obs-wal-test--use1-az4--x-s3")
    monkeypatch.setattr(ingest, "_s3", s3)
    ingest.put_records("obs-t-my-team-2-logs", [b"a\n", b"bc\n"])
    ingest.put_records("obs-t-my-team-2-logs", [])
    assert len(s3.puts) == 1
    put = s3.puts[0]
    assert put["Bucket"] == "obs-wal-test--use1-az4--x-s3" and put["Body"] == b"a\nbc\n"
    assert re.fullmatch(r"wal/my-team-2/logs/\d{13}-[0-9a-f]{16}", put["Key"]), put["Key"]


def test_write_ahead_log_failure_or_no_bucket_is_503(monkeypatch):
    monkeypatch.setattr(ingest, "WAL_BUCKET", "obs-wal-test--use1-az4--x-s3")
    monkeypatch.setattr(ingest, "_s3", _FakeS3(fail=True))
    with pytest.raises(ingest.HttpError) as e:
        ingest.put_records("obs-t-acme-traces", [b"x"])
    assert e.value.status == 503
    monkeypatch.setattr(ingest, "WAL_BUCKET", "")
    with pytest.raises(ingest.HttpError) as e:
        ingest.put_records("obs-t-acme-traces", [b"x"])
    assert e.value.status == 503
