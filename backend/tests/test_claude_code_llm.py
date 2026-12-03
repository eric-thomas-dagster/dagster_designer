"""Claude Code as a plain model for Designer's own LLM calls (no API key)."""

import asyncio

import pytest

from app.services import claude_code_llm as ccl
from app.services import ingestion_assistant
from app.services.genie_service import GenieError


def run(coro):
    return asyncio.run(coro)


def test_transcript_single_user_message_passes_through():
    assert ccl.transcript([{"role": "user", "content": "hello"}]) == "hello"


def test_transcript_renders_tool_blocks():
    msgs = [
        {"role": "user", "content": "weather?"},
        {"role": "assistant", "content": [{"type": "tool_use", "id": "1", "name": "w", "input": {"city": "Paris"}}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "1", "content": "sunny"}]},
    ]
    text = ccl.transcript(msgs)
    assert "you called w" in text and "Paris" in text and "tool result: sunny" in text and text.endswith("next turn.")


def test_text_request_returns_a_text_block(monkeypatch):
    async def fake_run(prompt, *, system, schema, model, timeout):
        assert schema is None
        return {"result": "pong"}

    monkeypatch.setattr(ccl, "_run", fake_run)
    out = run(ccl.messages_response({"system": "s", "messages": [{"role": "user", "content": "ping"}]}))
    assert out["content"] == [{"type": "text", "text": "pong"}]


def test_tool_request_maps_structured_output_to_tool_use(monkeypatch):
    seen = {}

    async def fake_run(prompt, *, system, schema, model, timeout):
        seen["schema"] = schema
        return {"structured_output": {"calls": [{"tool": "answer", "input": {"x": 1}}, {"tool": "bogus", "input": {}}]}}

    monkeypatch.setattr(ccl, "_run", fake_run)
    tools = [{"name": "answer", "description": "d", "input_schema": {"type": "object"}}]
    out = run(ccl.messages_response({"system": "s", "messages": [{"role": "user", "content": "go"}], "tools": tools, "tool_choice": {"type": "any"}}))
    assert [b["name"] for b in out["content"]] == ["answer"]  # unknown tools are dropped
    assert out["stop_reason"] == "tool_use"
    assert "reply" not in seen["schema"]["properties"]  # forced: no plain-reply escape hatch


def test_tool_request_can_reply_instead(monkeypatch):
    async def fake_run(prompt, *, system, schema, model, timeout):
        return {"structured_output": {"calls": [], "reply": "All good."}}

    monkeypatch.setattr(ccl, "_run", fake_run)
    out = run(ccl.messages_response({"messages": [{"role": "user", "content": "hi"}], "tools": [{"name": "t", "input_schema": {}}]}))
    assert out["content"] == [{"type": "text", "text": "All good."}] and out["stop_reason"] == "end_turn"


def test_unusable_structured_output_is_an_error(monkeypatch):
    async def fake_run(*a, **k):
        return {"result": "no schema output"}

    monkeypatch.setattr(ccl, "_run", fake_run)
    with pytest.raises(GenieError):
        run(ccl.messages_response({"messages": [{"role": "user", "content": "hi"}], "tools": [{"name": "t", "input_schema": {}}]}))


def test_describe_to_fill_uses_claude_code_when_there_are_no_keys(monkeypatch):
    for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(ccl, "available", lambda: True)
    assert ingestion_assistant.pick_provider() == ("claude-code", "claude-code")
    monkeypatch.setattr(ccl, "available", lambda: False)
    with pytest.raises(GenieError):
        ingestion_assistant.pick_provider()


def test_available_needs_install_and_switch(monkeypatch):
    from app.services import claude_code_planner as p

    monkeypatch.setattr(p, "enabled", lambda: True)
    monkeypatch.setattr(p, "find_claude_cli", lambda: None)
    assert ccl.available() is False
    monkeypatch.setattr(p, "find_claude_cli", lambda: "/bin/claude")
    assert ccl.available() is True
    monkeypatch.setattr(p, "enabled", lambda: False)
    assert ccl.available() is False
