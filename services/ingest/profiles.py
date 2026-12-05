"""OTLP profiles (POST /v1/profiles) -> rows Leasyd stores.

OpenTelemetry's profiles signal is still "Development" (opentelemetry-proto 1.9 / the Python package
1.45: a shared dictionary of strings, functions, locations and stacks, and samples that point into it).
Its eBPF profiler (the collector distribution otelcol-ebpf-profiler) samples every process on a host,
about 20 times a second, and sends one profile per process and reporting interval.

Leasyd does not keep that format. Each request becomes rows of
    (resource, time, profile type, stack of function names root -> leaf, sample count, weight)
with identical stacks of the same process and type added together, sent to the tenant's
"profiles" stream as {"resourceProfileRows": [{"resource": ..., "rows": [...]}]} lines, which
compaction turns into Parquet (compaction/compact.py). Flame graphs, top functions and comparisons
are computed from those rows at query time.

Names:
  - service: service.name if the sender set one; else the process's OTEL_SERVICE_NAME (the collector
    reads it with include_env_vars); else its Kubernetes workload or container; else the executable.
    So an app that already sends traces as "checkout" is profiled as "checkout" too.
  - a frame: the function name the profiler resolved (interpreted and JIT languages: Java, Python,
    Node.js, Ruby, PHP, .NET, Perl, Erlang; and the kernel). Native code without symbols on the host
    (C, C++, Rust, Go) arrives as an address: it reads "<file>+0x<offset>" until Leasyd symbolizes it.
    Inlined functions are separate frames, the caller first.
"""

import json
import os

from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.profiles.v1development.profiles_service_pb2 import (
    ExportProfilesServiceRequest, ExportProfilesServiceResponse)

TOP = "resourceProfileRows"
MAX_FRAMES = 512            # deeper stacks keep their 511 innermost frames under a "[truncated]" root
MAX_FRAME_CHARS = 1024
ENV_PREFIX = "process.environment_variable."
# Resource attributes kept on the rows (the rest, e.g. other environment variables, are dropped).
KEEP_RESOURCE = ("service.name", "service.namespace", "service.version", "deployment.environment.name",
                 "deployment.environment", "host.name", "host.id", "container.id", "container.name",
                 "process.pid", "process.executable.name", "process.executable.path",
                 "k8s.cluster.name", "k8s.namespace.name", "k8s.pod.name", "k8s.node.name",
                 "k8s.container.name", "k8s.deployment.name", "k8s.statefulset.name", "k8s.daemonset.name",
                 "k8s.job.name", "k8s.cronjob.name", "cloud.provider", "cloud.region", "cloud.account.id",
                 "aws.ecs.cluster.arn", "aws.ecs.task.family", "telemetry.distro.name", "telemetry.distro.version")
_SERVICE_FROM = ("service.name", ENV_PREFIX + "OTEL_SERVICE_NAME", "k8s.deployment.name", "k8s.statefulset.name",
                 "k8s.daemonset.name", "k8s.cronjob.name", "k8s.job.name", "k8s.container.name", "container.name",
                 "aws.ecs.task.family", "process.executable.name")


class Error(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def parse(body, ctype):
    """The request body (protobuf, or OTLP JSON) -> ExportProfilesServiceRequest."""
    msg = ExportProfilesServiceRequest()
    if ctype == "application/x-protobuf":
        try:
            msg.ParseFromString(body)
        except DecodeError as e:
            raise Error(400, f"bad protobuf body: {e}")
    elif ctype == "application/json":
        from google.protobuf import json_format
        try:
            json_format.Parse(body, msg, ignore_unknown_fields=True)
        except (json_format.ParseError, ValueError) as e:
            raise Error(400, f"bad JSON body: {e}")
    else:
        raise Error(415, f"unsupported content type {ctype!r}")
    return msg


def _value(v, strings=()):
    """An AnyValue -> str (the rows keep attributes as strings, like the other signals' maps).
    In profiles a string may be an index into the request's string table (string_value_strindex)."""
    kind = v.WhichOneof("value")
    if kind is None:
        return None
    if kind == "string_value":
        return v.string_value
    if kind == "string_value_strindex":
        i = v.string_value_strindex
        return strings[i] if 0 <= i < len(strings) else None
    if kind in ("int_value", "double_value"):
        return str(getattr(v, kind))
    if kind == "bool_value":
        return "true" if v.bool_value else "false"
    if kind == "bytes_value":
        return v.bytes_value.hex()
    from google.protobuf import json_format
    return json.dumps(json_format.MessageToDict(v), separators=(",", ":"))


def service_of(attrs):
    for key in _SERVICE_FROM:
        if attrs.get(key):
            return attrs[key]
    return "unknown"


class _Dictionary:
    """Frame names and stacks from the request's shared tables, each worked out once."""

    def __init__(self, d):
        self.d = d
        self.strings = list(d.string_table)
        self._loc = {}
        self._stack = {}

    def s(self, i):
        return self.strings[i] if 0 <= i < len(self.strings) else ""

    def location(self, i):
        """Frames of one location, caller first (a location holds a function and the ones inlined into it)."""
        if i in self._loc:
            return self._loc[i]
        t = self.d.location_table
        frames = []
        if 0 <= i < len(t):
            loc = t[i]
            funcs = self.d.function_table
            for line in reversed(loc.lines):      # lines[0] is the innermost inlined function
                fn = funcs[line.function_index] if 0 <= line.function_index < len(funcs) else None
                name = (self.s(fn.name_strindex) or self.s(fn.system_name_strindex)) if fn else ""
                if name:
                    frames.append(name[:MAX_FRAME_CHARS])
            if not frames:
                maps = self.d.mapping_table
                m = maps[loc.mapping_index] if 0 < loc.mapping_index < len(maps) else None
                file = os.path.basename(self.s(m.filename_strindex)) if m else ""
                frames.append(f"{file}+0x{loc.address:x}" if file else f"0x{loc.address:x}")
        self._loc[i] = frames
        return frames

    def stack(self, i):
        """Frames of one stack, root first, as a tuple."""
        if i in self._stack:
            return self._stack[i]
        t = self.d.stack_table
        frames = []
        if 0 <= i < len(t):
            for li in reversed(t[i].location_indices):    # leaf first in OTLP
                frames.extend(self.location(li))
        if len(frames) > MAX_FRAMES:
            frames = ["[truncated]"] + frames[-(MAX_FRAMES - 1):]
        self._stack[i] = tuple(frames)
        return self._stack[i]


def to_rows(req, now_ns, oldest_ns, newest_ns):
    """-> ({TOP: [{resource, rows}]}, samples kept, samples refused for their time, why).
    Stacks of one process, type and minute are added together: one row each."""
    d = _Dictionary(req.dictionary)
    out, kept, refused, why = [], 0, 0, {"old": 0, "future": 0}
    for rp in req.resource_profiles:
        attrs = {}
        for kv in rp.resource.attributes:
            key = kv.key or d.s(kv.key_strindex)
            if not key or key.startswith("obs."):   # the platform's own, as for the other signals
                continue
            attrs[key] = _value(kv.value, d.strings)
        service = service_of(attrs)
        resource = {k: attrs[k] for k in KEEP_RESOURCE if attrs.get(k) is not None}
        resource["service.name"] = service
        rows = {}
        for sp in rp.scope_profiles:
            for p in sp.profiles:
                ptype = d.s(p.period_type.type_strindex) or d.s(p.sample_type.type_strindex) or "cpu"
                unit = d.s(p.period_type.unit_strindex) if p.period_type.type_strindex else d.s(p.sample_type.unit_strindex)
                period = p.period if unit == "nanoseconds" and p.period > 0 else 0
                for s in p.samples:
                    count = sum(s.values) if len(s.values) else (len(s.timestamps_unix_nano) or 1)
                    if count <= 0:
                        continue
                    t = min(s.timestamps_unix_nano) if len(s.timestamps_unix_nano) else p.time_unix_nano
                    t = t or now_ns
                    if t < oldest_ns or t > newest_ns:
                        refused += count
                        why["old" if t < oldest_ns else "future"] += count
                        continue
                    frames = d.stack(s.stack_index)
                    if not frames:
                        continue
                    minute = t - t % 60_000_000_000
                    key = (ptype, minute, frames)
                    row = rows.get(key)
                    if row is None:
                        rows[key] = row = {"t": str(t), "type": ptype, "value": 0, "weight_ns": 0, "frames": list(frames)}
                    else:
                        row["t"] = str(min(int(row["t"]), t))
                    row["value"] += count
                    row["weight_ns"] += count * period
                    kept += count
        if rows:
            out.append({"resource": {"attributes": [{"key": k, "value": {"stringValue": v}} for k, v in resource.items()]},
                        "rows": [{**r, "weight_ns": str(r["weight_ns"])} for r in rows.values()]})
    return {TOP: out}, kept, refused, why


def _line(obj):
    return (json.dumps(obj, separators=(",", ":")) + "\n").encode()


def to_records(doc, max_bytes):
    """Newline-terminated JSON documents, each under max_bytes: by resource, then by batches of rows."""
    for res in doc[TOP]:
        one = _line({TOP: [res]})
        if len(one) <= max_bytes:
            yield one
            continue
        shell = {"resource": res["resource"]}
        base = len(_line({TOP: [{**shell, "rows": []}]}))
        batch, size = [], base
        for row in res["rows"]:
            n = len(json.dumps(row, separators=(",", ":"))) + 1
            if base + n > max_bytes:
                continue                            # one row larger than a record (not with MAX_FRAMES): dropped
            if batch and size + n > max_bytes:
                yield _line({TOP: [{**shell, "rows": batch}]})
                batch, size = [], base
            batch.append(row)
            size += n
        if batch:
            yield _line({TOP: [{**shell, "rows": batch}]})


def response(ctype, rejected=0, message=""):
    """An ExportProfilesServiceResponse body, with partial_success when samples were refused."""
    msg = ExportProfilesServiceResponse()
    if rejected:
        msg.partial_success.rejected_profiles = rejected
        msg.partial_success.error_message = message
    if ctype == "application/x-protobuf":
        return msg.SerializeToString()
    from google.protobuf import json_format
    return json_format.MessageToJson(msg, indent=None).encode()
