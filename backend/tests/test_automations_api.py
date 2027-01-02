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


@pytest.mark.parametrize("kind", ["schedule", "sensor"])
def test_what_a_live_one_did_before(monkeypatch, kind):
    ran = {"timestamp": 5.0, "status": "SUCCESS", "skipReason": None, "error": None, "runs": [{"id": "r1", "status": "FAILURE"}]}
    broke = {"timestamp": 3.0, "status": "FAILURE", "skipReason": None, "error": {"message": "no folder"}, "runs": []}
    asked = []

    async def ask(project, gql, deployment=None, variables=None):
        asked.append((gql, variables))
        return {"result": {"state": {"ticks": [ran, broke], **({"looked": [{**broke, "status": "SKIPPED", "error": None, "skipReason": "nothing new"}]} if kind == "sensor" else {})}}}
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(api.project_service, "get_project", lambda pid: LIVE)
    past = asyncio.run(api.past("p", kind=kind, name="daily", code_location="b", repository="r"))
    assert asked[0][1]["s"] == {"repositoryLocationName": "b", "repositoryName": "r", f"{kind}Name": "daily"}
    assert past["ticks"][0]["runs"] == [{"id": "r1", "status": "FAILURE"}] and past["ticks"][1]["problem"] == "no folder"
    assert (past["looked"] or {}).get("why") == ("nothing new" if kind == "sensor" else None)
    assert ("SKIPPED" not in asked[0][1].get("which", [])) and ("which" in asked[0][1]) == (kind == "sensor")
    asyncio.run(api.past("p", kind=kind, name="daily", code_location="b", repository="r", every=True))
    assert "which" not in asked[1][1]

    async def gone(*a, **k): return {"result": {"__typename": "ScheduleNotFoundError"}}
    monkeypatch.setattr(plus_change, "_ask", gone)
    with pytest.raises(HTTPException, match="any more"):
        asyncio.run(api.past("p", kind=kind, name="daily", code_location="b", repository="r"))


def test_dagster_only_loads_the_project_again_when_its_files_changed(monkeypatch, tmp_path):
    import os
    from app.api import projects
    from app.services.project_service import project_service
    step = tmp_path / "src" / "p" / "defs" / "a" / "defs.yaml"
    step.parent.mkdir(parents=True)
    step.write_text("type: x", encoding="utf-8")
    long_ago = 1_000_000.0
    for path in (step, *step.parents[:4]):
        os.utime(path, (long_ago, long_ago))
    here = SimpleNamespace(id="fresh", is_dagster_plus=False)
    entry = {"updatedTimestamp": long_ago + 1000, "locationOrLoadError": {"__typename": "RepositoryLocation"}}
    reloads = []

    async def ask(project, query, variables=None): return ANSWER if query is automations._LIST else {"workspaceOrError": {"locationEntries": [entry]}}
    async def up(project, **_): return {}
    async def reload(project): reloads.append(1)
    monkeypatch.setattr(automations, "_ask", ask)
    monkeypatch.setattr(projects, "_ensure_dev_server", up)
    monkeypatch.setattr(projects, "_reload_dev_server_locations", reload)
    monkeypatch.setattr(project_service, "_get_project_dir", lambda p: tmp_path)
    look = lambda: (asyncio.run(automations.found(here)), len(reloads))[1]
    assert look() == 0
    step.write_text("type: y", encoding="utf-8")
    assert look() == 1 and look() == 1
    step.unlink()
    assert look() == 2 and look() == 2
    entry["locationOrLoadError"]["__typename"] = "PythonError"
    assert look() == 3


def test_what_a_sensor_waits_for_and_starts(monkeypatch):
    sensor = {"name": "orders", "description": None, "minIntervalSeconds": 30, "sensorType": "ASSET", "targets": [{"pipelineName": "daily"}, {"pipelineName": "__ASSET_JOB"}],
              "metadata": {"assetKeys": [{"path": ["raw", "orders"]}]}, "assetSelection": None, "sensorState": {"id": "i", "status": "RUNNING"}}

    async def ask(project, gql, deployment=None, variables=None):
        return {"repositoriesOrError": {"nodes": [{"name": "r", "location": {"name": "a"}, "schedules": [], "sensors": [sensor]}]}}
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(api.project_service, "get_project", lambda pid: LIVE)
    (row,) = asyncio.run(api.listed("p"))["automations"]
    assert (row["type"], row["jobs"], row["steps"], row["watches"], row["looks_every_seconds"]) == ("ASSET", ["daily"], [], ["raw/orders"], 30)


def test_the_assistant_is_told_what_starts_by_itself():
    from types import SimpleNamespace as N
    from app.services.automations import facts
    c = lambda kind, **a: N(component_type=f"lib.{kind}", attributes=a)  # noqa: E731
    node = lambda key, **d: N(node_kind="asset", data={"asset_key": key, **d})  # noqa: E731
    project = N(components=[
        c("CronScheduleComponent", schedule_name="news", cron_expression="0 8 * * 1-5", execution_timezone="America/New_York", default_status="RUNNING", asset_keys=["a"]),
        c("CronScheduleComponent", schedule_name="watch", cron_expression="0 * * * *", asset_check_keys=["db/orders:rows", "db/orders:late"]),
        c("AssetJobComponent", job_name="shop", asset_keys=["b"]), c("AssetJobComponent", job_name="lonely", asset_keys=["c"]),
        c("RssFeedSensorComponent", sensor_name="feed", job_name="shop", default_status="running")],
        graph=N(nodes=[node("a"), node("b"), node("c"), node("d", automation_condition="eager"), node("db/orders", is_executable=False)]))
    said = "\n".join(facts(project))
    assert "- news: 0 8 * * 1-5 (America/New_York); makes a" in said and "- watch: 0 * * * * (UTC), off until it is turned on; runs 2 checks on db/orders" in said
    assert "- feed: RssFeedSensor ; makes b" in said and "PIPELINES NOTHING STARTS (1):\n- lonely" in said
    assert "OF THEIR OWN (1):\n- d" in said and said.rstrip().endswith("STARTS THEM (1):\n- c")


def test_turning_one_on_waits_for_a_change_to_load_only_when_dagster_does_not_know_it(monkeypatch):
    row = {"kind": "schedule", "name": "daily", "on": False, "_id": "i", "_where": {"repositoryLocationName": "a", "repositoryName": "r"}}
    asked = []

    async def found(project, as_loaded=False):
        asked.append(as_loaded)
        return [row] if known or not as_loaded else []
    async def turned(project, one, on): return on
    monkeypatch.setattr(automations, "found", found)
    monkeypatch.setattr(automations, "turn", turned)
    monkeypatch.setattr(api.project_service, "get_project", lambda pid: SimpleNamespace(is_dagster_plus=False))
    for known, expected in ((True, [True]), (False, [True, False])):
        asked.clear()
        assert asyncio.run(api.turn("p", api.Turn(kind="schedule", name="daily", on=True))) == {"on": True}
        assert asked == expected
