"""Test data: OTLP profiles shaped like the OpenTelemetry eBPF profiler's (reporter/internal/pdata/generate.go,
opentelemetry-ebpf-profiler): a shared dictionary whose tables start with an empty entry, stacks leaf
first, inlined functions as extra lines (innermost first), native frames without symbols (mapping +
address only), kernel frames with names, resource attributes process.executable.*, container.id,
process.pid and the OTEL_SERVICE_NAME environment variable (include_env_vars), 20 samples a second
(period 50 ms, period type cpu/nanoseconds, sample type samples/count), one timestamp per sample.
Used by the ingest and compaction tests; not deployed."""

from opentelemetry.proto.collector.profiles.v1development.profiles_service_pb2 import ExportProfilesServiceRequest
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue
from opentelemetry.proto.profiles.v1development import profiles_pb2 as pp
from opentelemetry.proto.resource.v1.resource_pb2 import Resource

PERIOD_NS = 50_000_000


def request(t0_ns, processes):
    """processes: [{"attrs": {key: value}, "samples": [(stack, count)]}], a stack being
    [(function name or None, mapping file, address, [inlined callee names]), ...] root first.
    -> ExportProfilesServiceRequest; sample i of a stack is at t0_ns + i * PERIOD_NS."""
    req = ExportProfilesServiceRequest()
    d = req.dictionary
    strings = {"": 0}
    d.string_table.append("")
    d.mapping_table.add()
    d.location_table.add()
    d.function_table.add()
    d.stack_table.add()
    d.attribute_table.add()

    def s(x):
        if x not in strings:
            strings[x] = len(d.string_table)
            d.string_table.append(x)
        return strings[x]

    funcs, maps, locs, stacks = {}, {}, {}, {}

    def func(name):
        if name not in funcs:
            funcs[name] = len(d.function_table)
            d.function_table.add(name_strindex=s(name), filename_strindex=s(name.split(".")[0] + ".py"))
        return funcs[name]

    def mapping(file):
        if file not in maps:
            maps[file] = len(d.mapping_table)
            d.mapping_table.add(filename_strindex=s(file), memory_start=0x400000, memory_limit=0x800000)
        return maps[file]

    def loc(frame):
        name, file, addr, inlined = frame
        key = (name, file, addr, tuple(inlined))
        if key not in locs:
            locs[key] = len(d.location_table)
            lines = [pp.Line(function_index=func(n), line=10) for n in inlined]   # innermost first
            if name:
                lines.append(pp.Line(function_index=func(name), line=42))
            d.location_table.add(mapping_index=mapping(file) if file else 0, address=addr, lines=lines)
        return locs[key]

    def stack(frames):
        key = tuple((f[0], f[1], f[2], tuple(f[3])) for f in frames)
        if key not in stacks:
            stacks[key] = len(d.stack_table)
            d.stack_table.add(location_indices=[loc(f) for f in reversed(frames)])    # leaf first
        return stacks[key]

    for proc in processes:
        rp = req.resource_profiles.add()
        rp.resource.CopyFrom(Resource(attributes=[
            KeyValue(key=k, value=AnyValue(int_value=v) if isinstance(v, int) else AnyValue(string_value=v))
            for k, v in proc["attrs"].items()]))
        prof = rp.scope_profiles.add().profiles.add()
        prof.sample_type.type_strindex, prof.sample_type.unit_strindex = s("samples"), s("count")
        prof.period_type.type_strindex, prof.period_type.unit_strindex = s("cpu"), s("nanoseconds")
        prof.period = PERIOD_NS
        prof.time_unix_nano = t0_ns
        prof.duration_nano = 5_000_000_000
        for frames, count in proc["samples"]:
            prof.samples.add(stack_index=stack(frames),
                             timestamps_unix_nano=[t0_ns + i * PERIOD_NS for i in range(count)])
    return req


def frame(name, file="", addr=0, inlined=()):
    return (name, file, addr, list(inlined))


def checkout(t0_ns):
    """A Python service named by OTEL_SERVICE_NAME, a native process without symbols, and a JVM in a container."""
    py = [frame("main"), frame("app.handle"), frame("pricing.compute")]
    return request(t0_ns, [
        {"attrs": {"process.executable.name": "python3.12", "process.executable.path": "/usr/bin/python3.12",
                   "process.pid": 4242, "process.environment_variable.OTEL_SERVICE_NAME": "checkout",
                   "process.environment_variable.SECRET": "do-not-keep", "host.name": "ip-10-0-0-1",
                   "obs.tenant": "spoofed"},
         "samples": [(py, 30),
                     (py[:2] + [frame("db.query", inlined=["json.loads"])], 10),
                     (py[:2] + [frame(None, "libc.so.6", 0x9a1f0), frame("do_syscall_64")], 5)]},
        {"attrs": {"process.executable.name": "nginx", "process.pid": 77, "host.name": "ip-10-0-0-1"},
         "samples": [([frame(None, "/usr/sbin/nginx", 0x1234), frame(None, "/usr/sbin/nginx", 0x5678)], 4)]},
        {"attrs": {"process.executable.name": "java", "container.id": "abc123", "process.pid": 900,
                   "k8s.deployment.name": "payments", "k8s.namespace.name": "shop"},
         "samples": [([frame("java.lang.Thread.run"), frame("com.shop.Pay.charge")], 8)]},
    ])
