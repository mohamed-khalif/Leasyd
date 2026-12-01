"""converse.py: Messages-API-shaped calls in and out of Bedrock's Converse API."""
import copy

import converse

TOOLS = [{"name": "list_services", "description": "every service", "input_schema": {"type": "object", "properties": {}}},
         {"name": "submit", "description": "the finding", "input_schema": {"type": "object", "properties": {"x": {"type": "string"}}}}]


class Runtime:
    """A stand-in for boto3's bedrock-runtime client: plays back responses, records requests."""
    def __init__(self, *answers, refuse=()):
        self.answers, self.requests, self.refuse = list(answers), [], set(refuse)

    def converse(self, **kw):
        self.requests.append(copy.deepcopy(kw))
        choice = kw.get("toolConfig", {}).get("toolChoice")
        if choice and next(iter(choice)) in self.refuse:
            raise type("ValidationException", (Exception,), {})("This model doesn't support the tool choice " + next(iter(choice)))
        return self.answers.pop(0)


def answer(*content, stop="end_turn", usage=(10, 2)):
    return {"output": {"message": {"role": "assistant", "content": list(content)}}, "stopReason": stop,
            "usage": {"inputTokens": usage[0], "outputTokens": usage[1]}}


def test_messages_tools_and_results_translate_both_ways():
    rt = Runtime(answer({"reasoningContent": {"reasoningText": {"text": "look at services"}}},
                        {"toolUse": {"toolUseId": "t9", "name": "list_services", "input": {}}}, stop="tool_use"))
    msgs = [{"role": "user", "content": "Why is checkout slow?"},
            {"role": "assistant", "content": [{"type": "thinking", "thinking": "hmm", "signature": "s"},
                                              {"type": "tool_use", "id": "t1", "name": "list_services", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "<evidence>x</evidence>", "is_error": True},
                                         {"type": "text", "text": "Stop now"}]}]
    out = converse.call(rt, "moonshotai.kimi-k2.5", "You are an SRE.", msgs, TOOLS, 4096)
    kw = rt.requests[0]
    assert kw["modelId"] == "moonshotai.kimi-k2.5" and kw["system"] == [{"text": "You are an SRE."}] and kw["inferenceConfig"] == {"maxTokens": 4096}
    assert kw["messages"][0] == {"role": "user", "content": [{"text": "Why is checkout slow?"}]}
    assert kw["messages"][1]["content"] == [{"toolUse": {"toolUseId": "t1", "name": "list_services", "input": {}}}]   # no thinking resent
    assert kw["messages"][2]["content"] == [{"toolResult": {"toolUseId": "t1", "content": [{"text": "<evidence>x</evidence>"}], "status": "error"}},
                                            {"text": "Stop now"}]
    assert kw["toolConfig"]["tools"][1] == {"toolSpec": {"name": "submit", "description": "the finding", "inputSchema": {"json": TOOLS[1]["input_schema"]}}}
    assert out == {"content": [{"type": "thinking", "thinking": "look at services"}, {"type": "tool_use", "id": "t9", "name": "list_services", "input": {}}],
                   "stop_reason": "tool_use", "model": "moonshotai.kimi-k2.5", "usage": {"input_tokens": 10, "output_tokens": 2}}


def test_a_forced_tool_falls_back_to_any_then_none_and_remembers():
    converse._choice_support.clear()
    rt = Runtime(answer({"text": "ok"}), answer({"text": "again"}), refuse={"tool"})
    msgs = [{"role": "user", "content": "go"}]
    converse.call(rt, "m1", "", msgs, TOOLS, 100, {"type": "tool", "name": "submit"})
    assert [r["toolConfig"].get("toolChoice") for r in rt.requests] == [{"tool": {"name": "submit"}}, {"any": {}}]
    converse.call(rt, "m1", "", msgs, TOOLS, 100, {"type": "tool", "name": "submit"})
    assert rt.requests[-1]["toolConfig"]["toolChoice"] == {"any": {}}                    # remembered per model
    rt = Runtime(answer({"text": "ok"}), refuse={"tool", "any"})
    converse.call(rt, "m2", "", msgs, TOOLS, 100, {"type": "tool", "name": "submit"})
    assert "toolChoice" not in rt.requests[-1]["toolConfig"] and "system" not in rt.requests[-1]


def test_a_filtered_answer_reads_as_a_refusal_and_tool_calls_as_tool_use():
    assert converse.response(answer({"text": "no"}, stop="content_filtered"), "m")["stop_reason"] == "refusal"
    got = converse.response(answer({"toolUse": {"toolUseId": "a", "name": "x", "input": {"k": 1}}}), "m")
    assert got["stop_reason"] == "tool_use" and got["content"][0]["input"] == {"k": 1}
