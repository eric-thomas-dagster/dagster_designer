"""Trying an agent: what it works on, how it's followed, and what a connected AI and the open page get to see."""
import asyncio
from types import SimpleNamespace as C

import pytest

from app.services import agent_try, mcp_tools, project_watcher
from app.services.mcp_protocol import ToolError

P = "dagster_community_components."


def test_what_it_works_on():
    rows = {"orders": {"rows": [{"n": i} for i in range(9)]}}
    source = lambda settings, text="": agent_try.source_for(settings, text, rows.get)  # noqa: E731
    table = {"source": {"kind": "upstream_asset", "upstream_asset_key": "orders"}}
    assert source(table)["text"].count('"n"') == agent_try.ROWS
    assert source(table, "hello") == {"kind": "literal", "text": "hello"}
    assert source({"source": {"kind": "literal", "text": "a question"}})["text"] == "a question"
    for waits in ({}, {"source": {"kind": "literal", "text": "{input}"}}, {"source": {"kind": "event"}}, {"source": {"kind": "slack"}}):
        with pytest.raises(ValueError, match="Type something"):
            source(waits)
    with pytest.raises(ValueError, match="no saved rows"):
        source({"source": {"kind": "upstream_asset", "upstream_asset_key": "other"}})


def test_steps_are_followed_until_it_ends_or_is_stopped():
    job = {"state": "running", "steps": {}, "error": None, "process": None}
    agent_try.take(job, {"step": "sort", "state": "running"})
    agent_try.take(job, {"step": "sort", "state": "done", "text": "refund"})
    assert job["steps"] == {"sort": {"state": "done", "text": "refund"}}
    agent_try._end(job, None)
    agent_try.take(job, {"finished": True, "ok": True})
    assert job["state"] == "stopped"


@pytest.fixture
def helper(monkeypatch):
    project = C(id="p", components=[C(id="helper", component_type=f"{P}AgenticPipelineComponent", attributes={"steps": [{"id": "answer"}], "api_key": "sk-secret-value"}),
                                    C(id="orders", component_type=f"{P}DataframeFromCsvComponent", attributes={})])
    monkeypatch.setattr(mcp_tools, "_project", lambda ref: project)
    seen = []
    monkeypatch.setitem(project_watcher._subscribers, "p", [seen])
    return seen


def test_a_connected_ai_tries_one_and_the_page_follows(helper, monkeypatch):
    from app.api import agents

    async def start(project, settings, text):
        if not text:
            raise ValueError("Type something for it to work on.")
        return "job"

    monkeypatch.setattr(agents, "start_try", start)
    monkeypatch.setattr(agent_try, "status", lambda job: {"state": "done", "error": None, "steps": {"answer": {"state": "done", "text": "x" * 9000, "cost": 0.002, "note": None}}})
    r = asyncio.run(mcp_tools.try_agent("p", "helper", "hi"))
    assert r["ok"] and len(r["steps"]["answer"]["text"]) == mcp_tools._TRIED_CHARS and r["cost_usd"] == 0.002 and "note" not in r["steps"]["answer"]
    assert [(e["kind"], e["state"], e["job"]) for e in helper] == [("agent", "trying", "job")]
    assert "sk-secret-value" not in str(helper)
    with pytest.raises(ToolError, match="Pass text"):
        asyncio.run(mcp_tools.try_agent("p", "helper"))
    with pytest.raises(ToolError, match="isn't an agent"):
        asyncio.run(mcp_tools.try_agent("p", "orders", "hi"))


def test_the_page_is_told_how_building_went(helper):
    async def works():
        return 1

    async def fails():
        raise ToolError("no")

    assert asyncio.run(mcp_tools._shown_live("p", {"helper": {"steps": []}}, works())) == 1
    with pytest.raises(ToolError):
        asyncio.run(mcp_tools._shown_live("p", {"helper": {"steps": []}}, fails()))
    assert [e["state"] for e in helper] == ["building", "added", "building", "failed"]
    project_watcher.announce("p")
    project_watcher.announce("p")
    assert [e["kind"] for e in helper].count("modified") == 1 and len(helper) == 5


def test_an_approval_has_to_say_what_is_approved():
    schema = {"attributes": {"steps": {"type": "array"}}}
    asked = lambda step: mcp_tools.setting_problems("agentic_pipeline", schema, {"steps": [{"id": "ok", "op": "approve", **step}]}, partial=True)  # noqa: E731
    assert "ignores inputs" in "".join(asked({"inputs": {"text": {"from": "draft"}}}))
    assert not asked({"source": "draft"})


def test_a_connected_ai_hears_how_to_try_an_agent(helper, monkeypatch):
    async def nothing(*_):
        return {}

    async def component(cid):
        return None, None

    monkeypatch.setattr(mcp_tools, "_assets", lambda p: [{"asset": "helper_answer", "step": "helper"}])
    monkeypatch.setattr(mcp_tools, "_catalog", nothing)
    monkeypatch.setattr(mcp_tools, "_component", component)
    monkeypatch.setattr(mcp_tools.test_run, "held_back", lambda *a: "it asks an AI")
    r = asyncio.run(mcp_tools.test_project("p"))
    assert r["ok"] is None and "try_agent with step 'helper'" in r["next"]
