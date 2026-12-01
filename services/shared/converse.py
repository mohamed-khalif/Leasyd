"""Models on Amazon Bedrock through its Converse API (e.g. Moonshot's Kimi), for code written for the
Messages API's shapes (Claude): the same system prompt, messages, tool definitions and content
blocks go in, and the same come back, so the AI SRE (services/ai/sre.py) and the investigator
(services/investigator) choose a model by configuration, not by code.

  call(client, model, system, messages, tools, max_tokens, tool_choice=None)
      -> {"content": [blocks], "stop_reason", "usage": {"input_tokens", "output_tokens"}, "model"}

Blocks: text, tool_use, tool_result (and thinking, which comes back from a model that reasons but is
never sent again: the Converse history carries only what was said and done). A forced tool choice
({"type": "tool", "name"}) falls back to "any tool" and then to none where a model refuses it; the
caller's own checks still decide what counts as an answer.

Copied into each Lambda bundle that uses it (infra/build-ai.sh, infra/build-investigator.sh).
"""

import json

STOP = {"end_turn": "end_turn", "tool_use": "tool_use", "max_tokens": "max_tokens", "stop_sequence": "stop_sequence",
        "guardrail_intervened": "refusal", "content_filtered": "refusal"}
_choice_support = {}          # model -> the forced tool choice it accepts ("tool", "any" or "none")


def _text(v):
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        return "\n".join(b.get("text", "") if isinstance(b, dict) else str(b) for b in v)
    return json.dumps(v, default=str)


def _blocks(content):
    """Messages API content (a string or blocks) -> Converse content blocks."""
    if isinstance(content, str):
        return [{"text": content}] if content.strip() else []
    out = []
    for b in content or []:
        kind = b.get("type")
        if kind == "text" and (b.get("text") or "").strip():
            out.append({"text": b["text"]})
        elif kind == "tool_use":
            out.append({"toolUse": {"toolUseId": b["id"], "name": b["name"], "input": b.get("input") or {}}})
        elif kind == "tool_result":
            out.append({"toolResult": {"toolUseId": b["tool_use_id"], "content": [{"text": _text(b.get("content")) or "(empty)"}],
                                       "status": "error" if b.get("is_error") else "success"}})
        # thinking / redacted_thinking: not sent again
    return out


def request(model, system, messages, tools, max_tokens, tool_choice=None):
    """The Converse request for a Messages-API-shaped call (choice: what to force, resolved by call())."""
    sys_text = system if isinstance(system, str) else "\n\n".join(b.get("text", "") for b in system or [])
    msgs = []
    for m in messages:
        blocks = _blocks(m["content"])
        if not blocks:
            continue
        if msgs and msgs[-1]["role"] == m["role"]:     # Converse wants turns to alternate
            msgs[-1]["content"] += blocks
        else:
            msgs.append({"role": m["role"], "content": blocks})
    kw = {"modelId": model, "messages": msgs, "inferenceConfig": {"maxTokens": int(max_tokens)}}
    if sys_text.strip():
        kw["system"] = [{"text": sys_text}]
    if tools:
        kw["toolConfig"] = {"tools": [{"toolSpec": {"name": t["name"], "description": t.get("description") or t["name"],
                                                    "inputSchema": {"json": t["input_schema"]}}} for t in tools]}
        if tool_choice and tool_choice.get("type") == "tool":
            kw["toolConfig"]["toolChoice"] = {"tool": {"name": tool_choice["name"]}}
    return kw


def response(resp, model):
    """A Converse response -> the Messages API's shape."""
    content = []
    for b in (resp.get("output") or {}).get("message", {}).get("content") or []:
        if "text" in b:
            content.append({"type": "text", "text": b["text"]})
        elif "toolUse" in b:
            u = b["toolUse"]
            content.append({"type": "tool_use", "id": u["toolUseId"], "name": u["name"], "input": u.get("input") or {}})
        elif "reasoningContent" in b:
            r = (b["reasoningContent"].get("reasoningText") or {}).get("text") or ""
            if r.strip():
                content.append({"type": "thinking", "thinking": r})
    u = resp.get("usage") or {}
    stop = STOP.get(resp.get("stopReason"), resp.get("stopReason") or "end_turn")
    if stop == "end_turn" and any(b["type"] == "tool_use" for b in content):
        stop = "tool_use"
    return {"content": content, "stop_reason": stop, "model": model,
            "usage": {"input_tokens": int(u.get("inputTokens") or 0), "output_tokens": int(u.get("outputTokens") or 0)}}


def call(client, model, system, messages, tools, max_tokens, tool_choice=None):
    """One Converse call (client: boto3 "bedrock-runtime"). -> the Messages API's response shape."""
    kw = request(model, system, messages, tools, max_tokens, tool_choice)
    forced = kw.get("toolConfig", {}).get("toolChoice")
    if forced:
        support = _choice_support.get(model, "tool")
        if support == "any":
            kw["toolConfig"]["toolChoice"] = {"any": {}}
        elif support == "none":
            kw["toolConfig"].pop("toolChoice")
    while True:
        try:
            return response(client.converse(**kw), model)
        except Exception as e:  # noqa: BLE001  only a refused tool choice is retried
            choice = kw.get("toolConfig", {}).get("toolChoice")
            if not choice or "ValidationException" not in type(e).__name__ + str(e) or "tool" not in str(e).lower():
                raise
            if "tool" in choice:
                _choice_support[model] = "any"
                kw["toolConfig"]["toolChoice"] = {"any": {}}
            else:
                _choice_support[model] = "none"
                kw["toolConfig"].pop("toolChoice")
