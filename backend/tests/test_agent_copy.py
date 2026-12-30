import asyncio
from types import SimpleNamespace

import pytest

from app.services import agent_copy, agent_steps, plus_change, plus_live
from app.services.mcp_protocol import ToolError

PROJECT = SimpleNamespace(dagster_plus_deployment="prod")
AGENT = {"name": "inbox", "code_location": "shop", "assets": ["inbox_sort", "inbox_reply"], "complete": True,
         "steps": [{"id": "look", "op": "llm_call"}, {"id": "sort", "op": "classify"}, {"id": "reply", "op": "llm_call"}]}


def _last(monkeypatch, reply, look=None, **more):
    async def read(ask, assets, tag):
        return {"run_id": "r1", "steps": {"look": look or {"state": "done", "text": "Six"}, "sort": {"state": "done", "text": "refund"}, "reply": reply}, "input": None, "partition": None, **more}
    monkeypatch.setattr(agent_steps, "read_last_run", read)


def _plus(monkeypatch, launched=None, fails=None):
    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        return {"assetNodeOrError": {"repository": {"name": "__repository__"}}}

    async def launch(project, deployment, params):
        if fails:
            raise ToolError(fails)
        launched.append((deployment, params))
        return "r2"
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(plus_live, "_launch", launch)


def test_a_live_answer_is_changed_by_a_run_on_dagster_plus(monkeypatch):
    launched = []
    _plus(monkeypatch, launched)
    _last(monkeypatch, {"state": "done", "text": "Dear"}, input="hello", partition="2026-12-30")
    assert asyncio.run(agent_copy.change_answer(PROJECT, AGENT, "reply", "shorter")) == "r2"
    where, params = launched[0]
    assert where == "prod" and params["selector"]["assetSelection"] == [{"path": ["inbox_sort"]}, {"path": ["inbox_reply"]}]
    assert params["runConfigData"] == {"ops": {"inbox_pipeline": {"config": {"change": {"step": "reply", "words": "shorter", "answers": {"look": "Six", "reply": "Dear"}}}}}}
    assert params["executionMetadata"]["tags"] == [{"key": "dagster/partition", "value": "2026-12-30"}, {"key": "agentic/input", "value": "hello"}]


def test_an_answer_that_is_not_all_there_starts_nothing(monkeypatch):
    launched = []
    _plus(monkeypatch, launched)
    _last(monkeypatch, {"state": "done", "text": "Dear", "cut": True})
    with pytest.raises(ValueError, match="only keeps the start"):
        asyncio.run(agent_copy.change_answer(PROJECT, AGENT, "reply", "shorter"))
    assert not launched
    # An earlier one that is cut runs again instead of being passed on half.
    _last(monkeypatch, {"state": "done", "text": "Dear"}, look={"state": "done", "text": "Si", "cut": True})
    asyncio.run(agent_copy.change_answer(PROJECT, AGENT, "reply", "shorter"))
    assert launched[0][1]["runConfigData"]["ops"]["inbox_pipeline"]["config"]["change"]["answers"] == {"reply": "Dear"}


def test_an_older_library_is_said_plainly(monkeypatch):
    _plus(monkeypatch, fails='Dagster+ didn\'t start it: Received unexpected config entry "change" at path root:ops:inbox_pipeline:config')
    _last(monkeypatch, {"state": "done", "text": "Dear"})
    with pytest.raises(ValueError, match="older component library"):
        asyncio.run(agent_copy.change_answer(PROJECT, AGENT, "reply", "shorter"))


def test_the_copy_runs_on_the_same_work_and_both_answers_are_kept(monkeypatch):
    ran, asked = [], []
    monkeypatch.setattr(plus_change, "progress", lambda *a: _soon({"state": "ready", "deployment": "copy1"}))

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        asked.append(deployment)
        return {}

    async def read(ask_it, assets, tag):
        await ask_it("q", {})
        return {"steps": {"reply": {"text": f"from {asked[-1]}"}}, "input": "hello", "partition": None}

    async def try_out(*a):
        ran.append(a[1:])
        return {"ok": True, "open": "https://there/runs/9"}
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(agent_steps, "read_last_run", read)
    monkeypatch.setattr(plus_live, "try_out", try_out)

    async def go():
        agent_copy.compare("d1", PROJECT, AGENT, "shop", "me/shop", 7)
        while agent_copy.status("d1")["state"] == "running":
            await asyncio.sleep(0)
    asyncio.run(go())
    job = agent_copy._jobs.pop("d1")
    assert ran == [("shop", 7, AGENT["assets"], None, {"agentic/input": "hello"})]
    assert job["state"] == "done" and job["live"]["steps"]["reply"]["text"] == "from None" and job["copy"]["steps"]["reply"]["text"] == "from copy1"


def test_a_copy_that_fails_says_why(monkeypatch):
    monkeypatch.setattr(plus_change, "progress", lambda *a: _soon({"state": "ready", "deployment": "copy1"}))
    _last(monkeypatch, {"state": "done", "text": "Dear"})
    monkeypatch.setattr(plus_live, "try_out", lambda *a: _soon({"ok": False, "problems": [{"said": "No key"}], "open": "x"}))

    async def go():
        agent_copy.compare("d2", PROJECT, AGENT, "shop", "me/shop", 7)
        await asyncio.gather(*agent_copy._tasks)
    asyncio.run(go())
    assert agent_copy._jobs.pop("d2")["error"] == "No key"


async def _soon(value):
    return value
