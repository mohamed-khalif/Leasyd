import base64
import gzip
import json
import os
import sys

import pytest

os.environ.update(AWS_DEFAULT_REGION="us-east-1", AWS_ACCESS_KEY_ID="testing", AWS_SECRET_ACCESS_KEY="testing")
sys.path.insert(0, os.path.dirname(__file__))

import ingest  # noqa: E402
import profiles  # noqa: E402
import sample_profiles as sp  # noqa: E402
from test_ingest import FakeFirehose  # noqa: E402

T0 = 1_790_452_800 * 10**9          # 2026-09-27T20:00:00Z
NOW = T0 / 1e9 + 60


@pytest.fixture
def fh(monkeypatch):
    f = FakeFirehose()
    monkeypatch.setattr(ingest, "firehose", f)
    monkeypatch.setattr(ingest.time, "sleep", lambda s: None)
    monkeypatch.setattr(ingest.time, "time", lambda: NOW)
    return f


def event(body, ctype="application/x-protobuf", gz=False):
    if gz:
        body = gzip.compress(body)
    return {"path": "/v1/profiles", "httpMethod": "POST",
            "headers": {"Content-Type": ctype, **({"Content-Encoding": "gzip"} if gz else {})},
            "body": base64.b64encode(body).decode(), "isBase64Encoded": True,
            "requestContext": {"authorizer": {"tenant": "acme"}}}


def stored(fh):
    out = []
    for stream, data in fh.puts:
        assert stream == "obs-t-acme-profiles"
        for line in data.decode().splitlines():
            out.extend(json.loads(line)[profiles.TOP])
    return out


def by_service(resources):
    return {dict((a["key"], a["value"]["stringValue"]) for a in r["resource"]["attributes"])["service.name"]: r
            for r in resources}


def test_profiles_become_rows_per_service_and_stack(fh):
    r = ingest.handler(event(sp.checkout(T0).SerializeToString(), gz=True), None)
    assert r["statusCode"] == 200, r
    res = by_service(stored(fh))
    assert set(res) == {"checkout", "nginx", "payments"}
    rows = {tuple(x["frames"]): x for x in res["checkout"]["rows"]}
    assert rows[("main", "app.handle", "pricing.compute")]["value"] == 30
    assert rows[("main", "app.handle", "pricing.compute")]["weight_ns"] == str(30 * sp.PERIOD_NS)
    assert rows[("main", "app.handle", "pricing.compute")]["type"] == "cpu"
    # inlined function below its caller; native frame without symbols as file+offset; kernel by name
    assert ("main", "app.handle", "db.query", "json.loads") in rows
    assert ("main", "app.handle", "libc.so.6+0x9a1f0", "do_syscall_64") in rows
    assert [x["frames"] for x in res["nginx"]["rows"]] == [["nginx+0x1234", "nginx+0x5678"]]
    assert res["payments"]["rows"][0]["frames"] == ["java.lang.Thread.run", "com.shop.Pay.charge"]


def test_resource_keeps_only_known_attributes(fh):
    ingest.handler(event(sp.checkout(T0).SerializeToString()), None)
    attrs = {a["key"]: a["value"]["stringValue"] for a in by_service(stored(fh))["checkout"]["resource"]["attributes"]}
    assert attrs["service.name"] == "checkout"
    assert attrs["process.pid"] == "4242" and attrs["host.name"] == "ip-10-0-0-1"
    assert not any(k.startswith("process.environment_variable.") for k in attrs)    # no env vars kept
    assert not any(k.startswith("obs.") for k in attrs)                               # never the client's


def test_same_stack_same_minute_is_one_row(fh):
    req = sp.request(T0, [{"attrs": {"process.executable.name": "worker"},
                           "samples": [([sp.frame("main"), sp.frame("loop")], 3)]}])
    req2 = sp.request(T0, [{"attrs": {"process.executable.name": "worker"},
                            "samples": [([sp.frame("main"), sp.frame("loop")], 3)]}])
    req.resource_profiles[0].scope_profiles[0].profiles.extend(req2.resource_profiles[0].scope_profiles[0].profiles)
    ingest.handler(event(req.SerializeToString()), None)
    [res] = stored(fh)
    assert len(res["rows"]) == 1 and res["rows"][0]["value"] == 6
    assert res["rows"][0]["t"] == str(T0)


def test_old_and_future_samples_refused_with_partial_success(fh):
    old = T0 - 400 * 86400 * 10**9
    req = sp.request(old, [{"attrs": {"process.executable.name": "worker"},
                            "samples": [([sp.frame("main")], 2)]}])
    r = ingest.handler(event(req.SerializeToString()), None)
    assert r["statusCode"] == 200
    assert fh.puts == []
    from opentelemetry.proto.collector.profiles.v1development.profiles_service_pb2 import ExportProfilesServiceResponse
    msg = ExportProfilesServiceResponse.FromString(base64.b64decode(r["body"]))
    assert msg.partial_success.rejected_profiles == 2
    assert "older than" in msg.partial_success.error_message


def test_json_body(fh):
    from google.protobuf import json_format
    body = json_format.MessageToJson(sp.checkout(T0)).encode()
    r = ingest.handler(event(body, ctype="application/json"), None)
    assert r["statusCode"] == 200 and r["headers"]["Content-Type"] == "application/json"
    assert set(by_service(stored(fh))) == {"checkout", "nginx", "payments"}


def test_bad_bodies(fh):
    assert ingest.handler(event(b"\xff\xff\xff"), None)["statusCode"] == 400
    assert ingest.handler(event(b"x", ctype="text/plain"), None)["statusCode"] == 415


def test_large_request_split_under_record_limit(fh, monkeypatch):
    deep = [sp.frame(f"f{i}_" + "x" * 200) for i in range(300)]
    procs = [{"attrs": {"process.executable.name": "worker"},
              "samples": [(deep[:-1] + [sp.frame(f"leaf{j}")], 1) for j in range(400)]}]
    ingest.handler(event(sp.request(T0, procs).SerializeToString()), None)
    assert len(fh.puts) > 1
    assert all(len(d) <= ingest.MAX_RECORD_BYTES for _, d in fh.puts)
    assert sum(len(r["rows"]) for r in stored(fh)) == 400


def test_very_deep_stack_truncated_at_the_root():
    frames = [sp.frame(f"f{i}") for i in range(profiles.MAX_FRAMES + 50)]
    req = sp.request(T0, [{"attrs": {"process.executable.name": "w"}, "samples": [(frames, 1)]}])
    doc, kept, refused, _ = profiles.to_rows(req, T0, 0, 2 * T0)
    row = doc[profiles.TOP][0]["rows"][0]
    assert len(row["frames"]) == profiles.MAX_FRAMES
    assert row["frames"][0] == "[truncated]" and row["frames"][-1] == f"f{profiles.MAX_FRAMES + 49}"


def test_service_name_order():
    assert profiles.service_of({"service.name": "a", "process.executable.name": "b"}) == "a"
    assert profiles.service_of({"process.environment_variable.OTEL_SERVICE_NAME": "c",
                                "k8s.deployment.name": "d"}) == "c"
    assert profiles.service_of({"k8s.deployment.name": "d", "process.executable.name": "java"}) == "d"
    assert profiles.service_of({"process.executable.name": "java"}) == "java"
    assert profiles.service_of({}) == "unknown"


def test_string_table_values_and_keys():
    from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue
    req = sp.request(T0, [{"attrs": {}, "samples": [([sp.frame("main")], 1)]}])
    strings = list(req.dictionary.string_table)
    req.dictionary.string_table.extend(["process.executable.name", "redis-server"])
    req.resource_profiles[0].resource.attributes.append(
        KeyValue(key_strindex=len(strings), value=AnyValue(string_value_strindex=len(strings) + 1)))
    doc, *_ = profiles.to_rows(req, T0, 0, 2 * T0)
    assert by_service(doc[profiles.TOP]).keys() == {"redis-server"}


def test_otlp_default_path_v1development(fh):
    e = event(sp.checkout(T0).SerializeToString())
    e["path"] = "/v1development/profiles"
    assert ingest.handler(e, None)["statusCode"] == 200
    assert set(by_service(stored(fh))) == {"checkout", "nginx", "payments"}
