"""OTLP records for the write-ahead log: what alerts (alert history) and synthetics (each check run)
use to store their telemetry as the tenant's own data, as the ingest does.

OTLP JSON -> one newline-terminated document per record (each under 1,000 KiB: the whole request if
it fits, else split by resource, then by batches of items) -> one object in the write-ahead log
(wal/<tenant>/<signal>/<ms>-<id> in WAL_BUCKET), which obs-wal-merger joins into
_incoming/tenant=<T>/<signal>/dt=/hour=/ files for the fast lane and compaction.

The OTLP/HTTP ingest itself (the obs-ingest Lambda: tenants, caps, metering, drop rules, browser
monitoring, profiles) is the Rust engine's (github.com/mohamed-khalif/leasyd-engine, crates/ingest);
the Python one was retired on 2026-12-06 with the Firehose streams it wrote to.
"""

import base64
import json
import os
import time

import boto3
from google.protobuf import json_format
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceRequest
from opentelemetry.proto.collector.metrics.v1.metrics_service_pb2 import ExportMetricsServiceRequest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

STREAM_PREFIX = os.environ.get("STREAM_PREFIX", "obs-t-")   # put_records' names: <prefix><tenant>-<signal>
RECORD_COMPRESSION = os.environ.get("RECORD_COMPRESSION", "none")   # "gzip": callers compress each record
WAL_BUCKET = os.environ.get("WAL_BUCKET", "")

# signal -> (protobuf request type, top-level key, scope list key, item list key)
SIGNALS = {
    "logs": (ExportLogsServiceRequest, "resourceLogs", "scopeLogs", "logRecords"),
    "traces": (ExportTraceServiceRequest, "resourceSpans", "scopeSpans", "spans"),
    "metrics": (ExportMetricsServiceRequest, "resourceMetrics", "scopeMetrics", "metrics"),
}
# As the ingest's records (Firehose's 1,000 KiB limit, kept): headroom for the JSON wrapping.
MAX_RECORD_BYTES = 1000 * 1024 - 4096
TRUNCATED_BODY_BYTES = 256 * 1024
_ID_KEYS = {"traceId", "spanId", "parentSpanId"}
_s3 = None


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


# ------------------------------------------------------------------ parsing

def parse(signal, body, ctype):
    """OTLP request -> OTLP JSON dict (ids as hex, enums as integers)."""
    cls, top, _, _ = SIGNALS[signal]
    if ctype == "application/x-protobuf":
        msg = cls()
        try:
            msg.ParseFromString(body)
        except DecodeError as e:
            raise HttpError(400, f"bad protobuf body: {e}")
        doc = json_format.MessageToDict(msg, use_integers_for_enums=True)
        _ids_to_hex(doc)
    elif ctype == "application/json":
        try:
            doc = json.loads(body)
        except ValueError as e:
            raise HttpError(400, f"bad JSON body: {e}")
        if not isinstance(doc, dict):
            raise HttpError(400, "JSON body must be an object")
        if not doc.get(top):
            other = next((sig for sig, (_, t, _, _) in SIGNALS.items() if sig != signal and doc.get(t)), None)
            if other:
                raise HttpError(400, f"this is OTLP {other} ({SIGNALS[other][1]}); send it to /v1/{other}, not /v1/{signal}")
    else:
        raise HttpError(415, f"unsupported content type {ctype!r}")
    resources = doc.get(top) or []
    for r in resources:
        _strip_reserved(r)
    return {top: resources}


def _ids_to_hex(node):
    """Protobuf JSON encodes bytes as base64; OTLP JSON uses hex for ids."""
    if isinstance(node, dict):
        for k, v in node.items():
            if k in _ID_KEYS and isinstance(v, str):
                node[k] = base64.b64decode(v).hex()
            else:
                _ids_to_hex(v)
    elif isinstance(node, list):
        for v in node:
            _ids_to_hex(v)


def _strip_reserved(resource_entry):
    """obs.* resource attributes are the platform's own; clients can't set them."""
    res = resource_entry.get("resource")
    if isinstance(res, dict) and isinstance(res.get("attributes"), list):
        res["attributes"] = [a for a in res["attributes"]
                             if not str(a.get("key", "")).startswith("obs.")]


# ------------------------------------------------------------ record sizing

def _line(obj):
    return (json.dumps(obj, separators=(",", ":")) + "\n").encode()


def to_records(signal, doc):
    """One newline-terminated OTLP JSON document per record, each under
    MAX_RECORD_BYTES: the whole request if it fits, else split by
    resource, then by batches of items within each scope."""
    _, top, scope_key, item_key = SIGNALS[signal]
    whole = _line(doc)
    if len(whole) <= MAX_RECORD_BYTES:
        if doc[top]:
            yield whole
        return
    for resource in doc[top]:
        one = _line({top: [resource]})
        if len(one) <= MAX_RECORD_BYTES:
            yield one
            continue
        shell = {k: v for k, v in resource.items() if k != scope_key}
        for scope in resource.get(scope_key) or []:
            scope_shell = {k: v for k, v in scope.items() if k != item_key}
            base = len(_line({top: [{**shell, scope_key: [{**scope_shell, item_key: []}]}]}))
            batch, size = [], base
            for item in scope.get(item_key) or []:
                item = _fit(signal, item, MAX_RECORD_BYTES - base)
                if item is None:
                    continue
                n = len(json.dumps(item, separators=(",", ":"))) + 1
                if batch and size + n > MAX_RECORD_BYTES:
                    yield _line({top: [{**shell, scope_key: [{**scope_shell, item_key: batch}]}]})
                    batch, size = [], base
                batch.append(item)
                size += n
            if batch:
                yield _line({top: [{**shell, scope_key: [{**scope_shell, item_key: batch}]}]})


def _fit(signal, item, room):
    """A single item bigger than a record: truncate a log body, else drop it."""
    if len(json.dumps(item, separators=(",", ":"))) <= room:
        return item
    if signal == "logs" and isinstance(item.get("body"), dict) and "stringValue" in item["body"]:
        item = dict(item)
        item["body"] = {"stringValue": item["body"]["stringValue"][:TRUNCATED_BODY_BYTES]}
        item["attributes"] = list(item.get("attributes") or []) + [
            {"key": "log.body.truncated", "value": {"boolValue": True}}]
        if len(json.dumps(item, separators=(",", ":"))) <= room:
            return item
    print(json.dumps({"dropped_oversized_item": signal}))
    return None


# ------------------------------------------------------------------ the write-ahead log

def wal_key(tenant, signal, now=None):
    """wal/<tenant>/<signal>/<epoch ms, 13 digits>-<16 hex>: the Rust ingest's names."""
    ms = int((time.time() if now is None else now) * 1000)
    return f"wal/{tenant}/{signal}/{ms:013d}-{os.urandom(8).hex()}"


def put_records(stream, records):
    """The records of one tenant and signal (stream: STREAM_PREFIX + tenant + "-" + signal) as one
    write-ahead log object. 503 (HttpError) when it can't be written: the caller may retry."""
    global _s3
    if not records:
        return
    if not WAL_BUCKET:
        raise HttpError(503, "WAL_BUCKET is not set")
    tenant, signal = stream.removeprefix(STREAM_PREFIX).rsplit("-", 1)
    if _s3 is None:
        # HOME_REGION: a synthetics runner in another region (eu-west-2) still writes to the home WAL.
        _s3 = boto3.client("s3", region_name=os.environ.get("HOME_REGION") or None)
    try:
        _s3.put_object(Bucket=WAL_BUCKET, Key=wal_key(tenant, signal), Body=b"".join(records))
    except Exception as e:   # noqa: BLE001  reported, then the caller's to retry
        print(json.dumps({"wal_put_failed": type(e).__name__, "tenant": tenant, "signal": signal,
                          "error": str(e)[:200]}))
        raise HttpError(503, "ingest temporarily unavailable; retry") from e
