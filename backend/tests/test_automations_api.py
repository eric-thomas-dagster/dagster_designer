"""Turning schedules on and off, and moving a live one to another time."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import automations as api
from app.services import automations, plus_change, plus_live
from app.services.mcp_tools import ToolError

LIVE = SimpleNamespace(is_dagster_plus=True, dagster_plus_org="o", dagster_plus_deployment="d")
ANSWER = {"repositoriesOrError": {"nodes": [
    {"name": "r", "location": {"name": where}, "sensors": [], "schedules": [{"name": "daily", "cronSchedule": "0 6 * * *", "scheduleState": {"id": where + "-id", "status": "STOPPED"}}]}
    for where in ("a", "b")]}}


def test_a_live_schedule_is_turned_on_in_its_own_code_location(monkeypatch):
    asked = []

    async def ask(project, gql, deployment=None, variables=None):
        asked.append((gql, variables))
        return ANSWER if gql is automations._LIST else {"result": {"scheduleState": {"status": "RUNNING"}}}
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(api.project_service, "get_project", lambda pid: LIVE)
    rows = asyncio.run(api.listed("p"))["automations"]
    assert [(r["code_location"], r["on"], r["cron"]) for r in rows] == [("a", False, "0 6 * * *"), ("b", False, "0 6 * * *")]
    assert not any(k.startswith("_") for r in rows for k in r)
    assert asyncio.run(api.turn("p", api.Turn(kind="schedule", name="daily", code_location="b", on=True))) == {"on": True}
    assert asked[-1][1]["s"]["repositoryLocationName"] == "b" and "startSchedule" in asked[-1][0]
    with pytest.raises(HTTPException):
        asyncio.run(api.turn("p", api.Turn(kind="sensor", name="daily", on=True)))


def test_the_step_that_makes_a_schedule_is_found(monkeypatch):
    steps = {"nightly": {"doc": {"attributes": {"schedule_name": "daily", "cron_expression": "0 6 * * *"}}}, "other": {"doc": {"attributes": {"cron": "0 9 * * *"}}},
             "broken": {"doc": None}}
    sent = []

    async def home_of(*a): return SimpleNamespace(owner_repo="o/r", defs_subdir="defs", default_branch="main")
    async def read(*a): return steps
    async def suggest(project, where, add, update, remove, why, number): sent.append(update); return {"pull_request": "u", "number": 1}

    class GitHub:
        def __init__(self, repo): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): pass
    for name, value in {"home_of": home_of, "GitHub": GitHub}.items():
        monkeypatch.setattr(plus_change, name, value)
    monkeypatch.setattr(plus_live, "_steps", read)
    monkeypatch.setattr(plus_live, "suggest", suggest)
    go = lambda name, now: asyncio.run(plus_live.change_when(LIVE, "a", name, now, "0 7 * * *", "UTC"))
    go("daily", "0 6 * * *")
    go("made_name", "0 9 * * *")
    assert sent == [[{"step": "nightly", "settings": {"cron_expression": "0 7 * * *", "execution_timezone": "UTC"}}], [{"step": "other", "settings": {"cron": "0 7 * * *"}}]]
    with pytest.raises(ToolError, match="Python"):
        go("nobody", "1 1 * * *")
