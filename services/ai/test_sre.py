import base64
"""The AI SRE's loop, storage and API, against moto, with a scripted Claude and fake query results."""
import json
import os
import types

import boto3
import pytest
from moto import mock_aws

os.environ.update(AWS_DEFAULT_REGION="us-east-1", AWS_ACCESS_KEY_ID="testing", AWS_SECRET_ACCESS_KEY="testing",
                  BUCKET="obs-data-test", TENANTS_TABLE="obs-tenants")
os.environ.pop("AWS_SESSION_TOKEN", None)


@pytest.fixture
def sre(monkeypatch):
    with mock_aws():
        boto3.client("s3").create_bucket(Bucket="obs-data-test")
        boto3.client("dynamodb").create_table(
            TableName="obs-tenants", BillingMode="PAY_PER_REQUEST",
            AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}, {"AttributeName": "tenant", "AttributeType": "S"}],
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}],
            GlobalSecondaryIndexes=[{"IndexName": "by-tenant", "Projection": {"ProjectionType": "ALL"},
                                     "KeySchema": [{"AttributeName": "tenant", "KeyType": "HASH"}, {"AttributeName": "pk", "KeyType": "RANGE"}]}])
        import importlib
        import sre as mod
        importlib.reload(mod)
        started = []
        monkeypatch.setitem(mod._clients, "lambda", types.SimpleNamespace(invoke=lambda **kw: started.append(json.loads(kw["Payload"]))))
        mod.started = started
        yield mod


class Resp:
    def __init__(self, content, stop):
        self.content, self.stop_reason = content, stop

    def to_dict(self):
        return {"content": self.content}


class Claude:
    """Plays back scripted responses; records every request."""
    def __init__(self, script):
        self.script, self.requests = list(script), []
        self.beta = types.SimpleNamespace(messages=types.SimpleNamespace(create=self.create))

    def create(self, **kw):
        self.requests.append(json.loads(json.dumps(kw, default=str)))
        return self.script.pop(0)


def tool_use(i, name, **inp):
    return {"type": "tool_use", "id": f"tu_{i}", "name": name, "input": inp}


def api(mod, method, body=None, cid=None, tenant="acme", user="ana@acme.io", visit=None):
    # As API Gateway delivers them: the API passes every body through as binary (base64).
    raw = base64.b64encode(json.dumps(body).encode()).decode() if body else None
    claims = {"custom:tenant": tenant, "email": user, **({"origin_jti": visit} if visit else {})}
    out = mod.handler({"httpMethod": method, "pathParameters": {"proxy": cid} if cid else None, "body": raw, "isBase64Encoded": bool(body),
                       "requestContext": {"authorizer": {"claims": claims}}}, None)
    return out["statusCode"], json.loads(out["body"])


def test_a_question_is_investigated_with_tools_and_answered(sre):
    s, conv = api(sre, "POST", {"message": "Why is checkout slow?", "context": {"start": "2026-10-01T08:00:00Z", "end": "2026-10-01T09:00:00Z"}})
    assert s == 202 and conv["status"] == "running" and sre.started == [{"run": {"tenant": "acme", "id": conv["id"]}}]
    claude = Claude([
        Resp([{"type": "thinking", "thinking": "Checking each service's latency.", "signature": "sig1"},
              tool_use(1, "list_services")], "tool_use"),
        Resp([{"type": "thinking", "thinking": "", "signature": "sig2"}, tool_use(2, "search_spans", service="checkout", min_duration_ms=500),
              tool_use(3, "run_sql", sql="SELECT 1")], "tool_use"),
        Resp([{"type": "text", "text": "Checkout is slow because `shipping` GetQuote takes 2 s."}], "end_turn")])
    calls = []

    class Tools:
        def run(self, name, args):
            calls.append((name, args))
            if name == "run_sql":
                raise ValueError("bad SQL: syntax error")
            return {"services": [{"service": "checkout", "p95_ms": 2100}]} if name == "list_services" else {"spans": [{"trace_id": "ab"}]}
    out = sre.run_turn("acme", conv["id"], claude=claude, tools=Tools())
    assert out["done"] == conv["id"] and [c[0] for c in calls] == ["list_services", "search_spans", "run_sql"]
    # The request: Opus 5.5 on Bedrock with progress updates, the system prompt cached; the question carries time and range.
    r0 = claude.requests[0]
    assert r0["model"] == "anthropic.claude-opus-5-5" and r0["thinking"] == {"type": "adaptive", "display": "updates"}
    assert r0["betas"] == ["thinking-display-updates-2026-08-18"] and "fallbacks" not in r0 and "cache_control" not in r0
    assert r0["system"][0]["cache_control"] == {"type": "ephemeral"} and "AI SRE" in r0["system"][0]["text"]
    assert "Time range on screen: 2026-10-01T08:00:00Z to 2026-10-01T09:00:00Z" in r0["messages"][0]["content"][0]["text"]
    # History is append-only: each request starts with the previous one's messages, unchanged.
    for a, b in zip(claude.requests, claude.requests[1:]):
        assert b["messages"][:len(a["messages"])] == a["messages"]
    # Both tool results went back in one message; the failing one as an error the model can fix.
    results = claude.requests[2]["messages"][-1]["content"]
    assert [r["tool_use_id"] for r in results] == ["tu_2", "tu_3"] and results[1]["is_error"] and "syntax error" in results[1]["content"]
    s, v = api(sre, "GET", cid=conv["id"])
    assert v["status"] == "done"
    assert [e["type"] for e in v["view"]] == ["question", "progress", "tool", "tool", "tool", "answer"]
    assert v["view"][2] == {"type": "tool", "name": "list_services", "input": {}, "summary": "1 services"}
    assert v["view"][4]["error"].startswith("bad SQL") and "messages" not in v      # never the raw API messages
    # A follow-up continues the same conversation; the list shows it.
    s, conv2 = api(sre, "POST", {"message": "And yesterday?", "conversation_id": conv["id"]})
    assert s == 202 and conv2["id"] == conv["id"]
    assert api(sre, "GET")[1]["conversations"][0]["title"] == "Why is checkout slow?"


def test_out_of_steps_it_answers_with_what_it_has(sre, monkeypatch):
    monkeypatch.setattr(sre, "MAX_STEPS", 2)
    s, conv = api(sre, "POST", {"message": "Investigate everything"})
    claude = Claude([Resp([tool_use(i, "list_services")], "tool_use") for i in range(3)]   # keeps asking for tools...
                    + [Resp([{"type": "text", "text": "So far: nothing unusual."}], "end_turn")])
    ran = []
    sre.run_turn("acme", conv["id"], claude=claude, tools=types.SimpleNamespace(run=lambda n, a: ran.append(n) or {"services": []}))
    assert len(ran) == 2                                         # the third call after the stop was refused
    stop = claude.requests[2]["messages"][-1]             # said with the last tool results
    assert stop["role"] == "user" and stop["content"][-1]["text"].startswith("Stop investigating")
    assert stop["content"][0]["type"] == "tool_result"
    for a, b in zip(claude.requests, claude.requests[1:]):
        assert b["messages"][:len(a["messages"])] == a["messages"]
    assert claude.requests[3]["messages"][-1]["content"][0]["is_error"]
    v = sre.view(sre.load("acme", conv["id"]))
    assert v["view"][-1] == {"type": "answer", "text": "So far: nothing unusual."} and v["status"] == "done"


def test_refusals_and_failures_are_shown(sre):
    s, conv = api(sre, "POST", {"message": "something"})
    sre.run_turn("acme", conv["id"], claude=Claude([Resp([], "refusal")]), tools=types.SimpleNamespace(run=None))
    assert sre.view(sre.load("acme", conv["id"]))["view"][-1]["type"] == "error"

    class Down:
        beta = types.SimpleNamespace(messages=types.SimpleNamespace(create=lambda **kw: (_ for _ in ()).throw(RuntimeError("overloaded"))))
    s, conv = api(sre, "POST", {"message": "again", "conversation_id": conv["id"]})
    with pytest.raises(RuntimeError):
        sre.run_turn("acme", conv["id"], claude=Down(), tools=None)
    v = sre.view(sre.load("acme", conv["id"]))
    assert v["status"] == "failed" and v["view"][-1]["text"].startswith("Something went wrong")


class ApiError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status_code = status


def test_without_progress_updates_it_falls_back_to_summaries(sre):
    s, conv = api(sre, "POST", {"message": "hi"})
    claude = Claude([Resp([{"type": "text", "text": "Fine."}], "end_turn")] * 2)
    real = claude.create
    def create(**kw):
        if kw.get("betas"):
            claude.requests.append(kw)
            raise ApiError(400, "thinking.display: 'updates' is not supported")
        return real(**kw)
    claude.beta.messages.create = create
    sre.run_turn("acme", conv["id"], claude=claude, tools=None)
    assert claude.requests[-1]["thinking"] == {"type": "adaptive", "display": "summarized"} and "betas" not in claude.requests[-1]
    assert sre.view(sre.load("acme", conv["id"]))["view"][-1] == {"type": "answer", "text": "Fine."}
    s, conv = api(sre, "POST", {"message": "again", "conversation_id": conv["id"]})
    n = len(claude.requests)
    sre.run_turn("acme", conv["id"], claude=claude, tools=None)
    assert len(claude.requests) == n + 1                       # remembered: no second try with updates


def test_without_model_access_it_says_so(sre):
    s, conv = api(sre, "POST", {"message": "hi"})
    class NoAccess:
        beta = types.SimpleNamespace(messages=types.SimpleNamespace(create=lambda **kw: (_ for _ in ()).throw(ApiError(403, "not authorized"))))
    with pytest.raises(ApiError):
        sre.run_turn("acme", conv["id"], claude=NoAccess(), tools=None)
    assert "can't reach its AI model" in sre.view(sre.load("acme", conv["id"]))["view"][-1]["text"]


def test_conversations_belong_to_their_tenant_and_turns_are_limited(sre, monkeypatch):
    s, conv = api(sre, "POST", {"message": "hi"})
    assert api(sre, "GET", cid=conv["id"], tenant="globex")[0] == 404
    assert api(sre, "POST", {"message": "hi", "conversation_id": conv["id"]}, tenant="globex")[0] == 404
    assert api(sre, "POST", {"message": "more", "conversation_id": conv["id"]})[0] == 409     # still answering
    assert api(sre, "GET", tenant="globex")[1]["conversations"] == []
    assert api(sre, "POST", {"message": ""})[0] == 400 and api(sre, "POST", {"message": "x" * 5000})[0] == 400
    monkeypatch.setitem(sre.TURNS_PER_DAY, "standard", 2)
    assert api(sre, "POST", {"message": "two"})[0] == 202
    s, e = api(sre, "POST", {"message": "three"})
    assert s == 429 and "2 questions today" in e["error"]
    monkeypatch.setattr(sre, "MODEL", "")
    assert api(sre, "POST", {"message": "x"}, tenant="other")[0] == 503
    assert api(sre, "GET", tenant="other")[1]["enabled"] is False


def test_tools_always_query_the_tenant_and_shape_results(sre):
    seen = []
    def invoke(p):
        seen.append(p)
        if "promql" in p and "time" in p:
            k = p["promql"]
            v = "2" if "rate(" in k else "100" if "ERROR" not in k else "5"
            v = "250" if "histogram_quantile" in k else v
            return {"data": {"resultType": "vector", "result": [{"metric": {"service_name": "checkout"}, "value": [0, v]}]}}
        if "promql" in p:
            return {"data": {"resultType": "matrix", "result": [{"metric": {"service_name": "checkout"},
                                                                 "values": [[1790841600 + 60 * i, str(i)] for i in range(100)]}]}}
        return {"columns": ["ts", "service", "body", "severity_text", "trace_id", "attributes"],
                "rows": [["2026-10-01T08:59:00Z", "checkout", "boom " * 300, "ERROR", "ab" * 16, {"k": "v"}]]}
    from datetime import datetime, timezone
    t = sre.Tools("acme", datetime(2026, 10, 1, 8, tzinfo=timezone.utc), datetime(2026, 10, 1, 9, tzinfo=timezone.utc), invoke=invoke)
    out = t.run("list_services", {})
    assert out["services"] == [{"service": "checkout", "requests_per_s": 2.0, "spans": 100, "error_pct": 5.0, "p95_ms": 250.0}]
    q = t.run("query_promql", {"promql": "sum(rate(leasyd.spans[5m]))"})
    assert q["series"][0]["points"] == 100 and len(q["series"][0]["sample"]) == 24 and q["series"][0]["max"] == 99
    logs = t.run("search_logs", {"service": "checkout", "min_severity": "ERROR", "text": "boom"})
    assert len(logs["records"][0]["body"]) == 601                      # long bodies cut
    assert all(p["tenant"] == "acme" and p["bill"] is True for p in seen)   # B10: uses the daily allowance
    w = seen[-1]["where"]
    assert {"field": "severity_number", "op": ">=", "value": 17} in w and {"field": "body", "op": "contains", "value": "boom"} in w
    with pytest.raises(ValueError):
        t.run("get_trace", {"trace_id": "not-hex"})
    with pytest.raises(ValueError):
        t.run("drop_tables", {})


def test_with_an_anthropic_key_it_uses_the_claude_api(sre, monkeypatch):
    """A key in SSM switches the AI SRE from Bedrock to the Claude API: the first-party model id, and
    server-side refusal fallback."""
    import anthropic
    assert sre.anthropic_key() is None and sre.model_id() == "anthropic.claude-opus-5-5"   # no key: Bedrock
    sre._direct.clear()
    boto3.client("ssm").put_parameter(Name="/obs/anthropic/api_key", Value="sk-ant-test", Type="SecureString")
    sre._clients.pop("claude", None)
    assert sre.anthropic_key() == "sk-ant-test" and sre.model_id() == "claude-opus-5-5"
    assert isinstance(sre.client("claude"), anthropic.Anthropic)
    sent = []

    class Beta:
        def create(self, **kw):
            sent.append(kw)
            return Resp([{"type": "text", "text": "ok"}], "end_turn")
    claude = types.SimpleNamespace(beta=types.SimpleNamespace(messages=Beta()))
    sre._create(claude, [{"role": "user", "content": "hi"}])
    kw = sent[-1]
    assert kw["model"] == "claude-opus-5-5" and kw["extra_body"] == {"fallbacks": "default"}
    assert kw["betas"] == [sre.UPDATES_BETA, sre.FALLBACK_BETA] and kw["thinking"]["type"] == "adaptive"
    # The investigation so far is cached too (each round resends every earlier query and result).
    assert kw["cache_control"] == {"type": "ephemeral"} and kw["system"][0]["cache_control"] == {"type": "ephemeral"}
    sre._direct.clear()
    sre._clients.pop("claude", None)


def test_sql_tool_says_span_kind_and_status_are_integers(sre):
    sql = next(t for t in sre.TOOLS if t["name"] == "run_sql")["description"]
    assert "kind INTEGER (1 internal, 2 server, 3 client" in sql and "status_code INTEGER (0 unset, 1 ok, 2 error" in sql


def test_live_demo_visitors_ask_a_few_questions_each_and_see_only_their_own(sre, monkeypatch):
    """One shared read-only login (role viewer); each visit (sign-in) is its own."""
    boto3.resource("dynamodb").Table("obs-tenants").put_item(
        Item={"pk": "user#demo@leasyd.com", "tenant": "shop", "role": "viewer", "status": "active"})
    demo = dict(tenant="shop", user="demo@leasyd.com")
    s, conv = api(sre, "POST", {"message": "why errors?"}, visit="v1", **demo)
    assert s == 202
    assert api(sre, "GET", cid=conv["id"], visit="v1", **demo)[0] == 200
    assert api(sre, "GET", cid=conv["id"], visit="v2", **demo)[0] == 404              # another visitor
    assert api(sre, "GET", visit="v2", **demo)[1]["conversations"] == []
    assert [c["id"] for c in api(sre, "GET", visit="v1", **demo)[1]["conversations"]] == [conv["id"]]
    assert api(sre, "POST", {"message": "x", "conversation_id": conv["id"]}, visit="v2", **demo)[0] == 404
    assert api(sre, "POST", {"message": "two"}, visit="v1", **demo)[0] == 202
    for m in ("three", "four", "five"):
        assert api(sre, "POST", {"message": m}, visit="v1", **demo)[0] == 202
    s, e = api(sre, "POST", {"message": "six"}, visit="v1", **demo)
    assert s == 429 and "5 questions per visit" in e["error"]
    monkeypatch.setattr(sre, "VIEWER_TURNS_PER_DAY", 6)
    assert api(sre, "POST", {"message": "a"}, visit="v3", **demo)[0] == 202
    s, e = api(sre, "POST", {"message": "b"}, visit="v4", **demo)
    assert s == 429 and "for today" in e["error"]
    assert api(sre, "POST", {"message": "owners are not limited this way"})[0] == 202


def test_a_follow_up_on_an_investigation_starts_from_its_finding_and_window(sre):
    inv = {"id": "5a6665729746797e", "tenant": "acme", "status": "completed", "feedback": {"verdict": "right", "note": "yes"},
           "trigger": {"title": "Checkout errors: checkout", "source": "alert", "subject": "checkout", "started_at": "2026-10-30T02:14:00Z"},
           "result": {"root_cause": "payment times out calling fraud-api", "confidence": 0.82, "summary": "s", "ruled_out": ["db"], "next_step": "n",
                      "evidence": [{"id": "ev1", "claim": "312 of 340 traces", "query": {"tool": "query_traces"}, "start": "a", "end": "b"}]}}
    boto3.client("s3").put_object(Bucket="obs-data-test", Key="_investigations/tenant=acme/5a6665729746797e.json", Body=json.dumps(inv).encode())
    s, conv = api(sre, "POST", {"message": "what else calls fraud-api?", "investigation": "5a6665729746797e",
                                "context": {"start": "2026-11-01T00:00:00Z", "end": "2026-11-01T01:00:00Z"}})
    assert s == 202 and conv["investigation"] == "5a6665729746797e"
    assert conv["range"] == ["2026-10-30T01:14:00Z", "2026-10-30T02:34:00Z"]           # the incident's window, not the screen's
    text = sre.load("acme", conv["id"])["messages"][0]["content"][0]["text"]
    assert "<investigation>" in text and "payment times out calling fraud-api" in text and '"team_verdict"' in text
    assert text.rstrip().endswith("what else calls fraud-api?")
    assert api(sre, "POST", {"message": "x", "investigation": "5a6665729746797e"}, tenant="globex")[0] == 404    # another tenant's
    assert api(sre, "POST", {"message": "x", "investigation": "0123456789abcdef"})[0] == 404
    assert api(sre, "POST", {"message": "x", "investigation": "../../x"})[0] == 404


def test_on_a_bedrock_converse_model_the_same_loop_runs(sre, monkeypatch):
    monkeypatch.setattr(sre, "MODEL_API", "converse")
    monkeypatch.setattr(sre, "MODES", {"fast": "moonshotai.kimi-k2.5", "deep": "us.moonshotai.kimi-k3.1"})
    assert api(sre, "POST", {"message": "x", "mode": "turbo"})[0] == 400
    s, conv = api(sre, "POST", {"message": "Why is checkout slow?", "mode": "deep"})
    assert conv["mode"] == "deep" and conv["view"][0]["mode"] == "deep"

    class Runtime:
        def __init__(self):
            self.requests, self.answers = [], [
                {"output": {"message": {"content": [{"toolUse": {"toolUseId": "k1", "name": "list_services", "input": {}}}]}},
                 "stopReason": "tool_use", "usage": {"inputTokens": 900, "outputTokens": 20}},
                {"output": {"message": {"content": [{"text": "Checkout waits on shipping."}]}}, "stopReason": "end_turn",
                 "usage": {"inputTokens": 1000, "outputTokens": 30}}]

        def converse(self, **kw):
            self.requests.append(json.loads(json.dumps(kw)))
            return self.answers.pop(0)

    class Tools:
        def run(self, name, args):
            return {"services": [{"service": "checkout", "p95_ms": 2100}]}
    rt = Runtime()
    assert sre.run_turn("acme", conv["id"], claude=rt, tools=Tools())["done"] == conv["id"]
    r0, r1 = rt.requests
    assert r0["modelId"] == "us.moonshotai.kimi-k3.1" and "AI SRE" in r0["system"][0]["text"] and r0["toolConfig"]["tools"]
    assert r1["messages"][-1]["content"][0]["toolResult"]["toolUseId"] == "k1"
    v = api(sre, "GET", cid=conv["id"])[1]
    assert v["status"] == "done" and v["view"][-1] == {"type": "answer", "text": "Checkout waits on shipping."}


def test_cpu_profile_tool_finds_where_the_cpu_went_and_what_changed(sre):
    from datetime import datetime, timezone
    seen = []
    def invoke(p):
        seen.append(p)
        if "FROM profiles WHERE profile_type" in p["sql"]:
            return {"columns": ["service", "samples", "cpu_ns"], "rows": [["fraud", 100, 5 * 10**9]]}
        before = p["start"] < "2026-10-01T08:00:00Z"
        rows = ([[["main", "score", "match"], 30, 1500000000], [["main", "predict"], 70, 3500000000]] if before else
                [[["main", "score", "match", "regex"], 60, 3000000000], [["main", "predict"], 40, 2000000000]])
        return {"columns": ["frames", "samples", "cpu_ns"], "rows": rows}
    t = sre.Tools("acme", datetime(2026, 10, 1, 8, tzinfo=timezone.utc), datetime(2026, 10, 1, 9, tzinfo=timezone.utc), invoke=invoke)
    assert t.run("cpu_profile", {})["services_with_profiles"] == ["fraud"]
    out = t.run("cpu_profile", {"service": "fr'aud", "compare_start": "2026-10-01T07:00:00Z", "compare_end": "2026-10-01T08:00:00Z"})
    assert "service = 'fr''aud'" in seen[1]["sql"]                       # one SQL string, whatever the name holds
    assert out["summary"] == "60% of the CPU time went to regex, mostly called from match."
    assert out["top_functions"][0] == {"function": "regex", "self_pct": 60.0, "total_pct": 60.0}
    assert out["comparison"]["summary"] == "New: regex now takes 60% of the CPU time."
    assert out["cpu_seconds"] == 5.0
    assert all(p["tenant"] == "acme" and p["bill"] is True for p in seen)
