"""Running a suggested change in its own copy on Dagster+, never the live one."""
import asyncio

import pytest

from app.services import plus_change, plus_live
from app.services.dagster_plus_client import LAUNCH_PARTITION_RUN_MUTATION, DagsterPlusError
from app.services.mcp_protocol import ToolError

DAYS = ["2026-12-24", "2026-12-25"]


class Project:
    dagster_plus_deployment = "prod"


def _node(name, reads=(), split=True, made=False, location="shop"):
    return {"assetKey": {"path": [name]}, "isPartitioned": split, "isExecutable": True, "partitionKeys": DAYS if split else [],
            "dependencyKeys": [{"path": [r]} for r in reads], "repository": {"name": "__repository__", "location": {"name": location}},
            "assetMaterializations": [{"runId": "before"}] if made else []}


@pytest.fixture
def plus(monkeypatch):
    seen = {"deployments": set(), "launched": None, "status": "SUCCESS", "state": "ready", "copy": "abc123", "asleep": 0, "lost": False, "launches": 0, "refused": 0, "unreachable": 0,
            "nodes": [_node("window", split=False), _node("problems", ["window"]), _node("note", ["problems"]), _node("other", location="elsewhere")]}

    async def check(project, location, number):
        return {"state": seen["state"], "deployment": seen["copy"], "open": "https://x.dagster.plus/abc123/locations/shop"}

    async def ask(project, query, deployment=None, values=None, timeout=30):
        seen["deployments"].add(deployment)
        if seen["asleep"] and query != LAUNCH_PARTITION_RUN_MUTATION:
            seen["asleep"] -= 1
            raise DagsterPlusError("Couldn't reach Dagster+")
        if query == plus_live._TO_RUN:
            return {"assetNodes": seen["nodes"]}
        if query == plus_live._STARTED:
            return {"runsOrError": {"results": [{"runId": "r1"}] if seen.get("found", True) else []}}
        if query == LAUNCH_PARTITION_RUN_MUTATION:
            seen["launches"] += 1
            seen["launched"] = values["executionParams"]
            if seen["unreachable"]:
                seen["unreachable"] -= 1
                return {"launchRun": {"__typename": "PythonError", "message": "DagsterUserCodeUnreachableTimeoutError: Timed out"}}
            if seen["lost"]:
                raise DagsterPlusError("Couldn't reach Dagster+")
            return {"launchRun": {"run": {"runId": "r1"}}}
        if query == plus_live._HOW:
            if seen["refused"]:
                seen["refused"] -= 1
                return {"runOrError": {"status": "FAILURE", "stepStats": []}}
            return {"runOrError": {"status": seen["status"], "stepStats": [{"stepKey": "note"}]}}
        if query == plus_live._WHY:
            return {"logsForRun": {"events": [{"__typename": "ExecutionStepFailureEvent", "stepKey": "note", "error": {"message": "outer", "cause": {"message": "no key"}}}]}}
        name = values["keys"][0]["path"][0]
        return {"assetNodes": [{"isPartitioned": name != "window", "partitionKeys": DAYS, "assetPartitionStatuses": {"ranges": []}, "assetMaterializations": [
            {"timestamp": "1798300000000", "runId": "r1", "partition": "2026-12-25", "metadataEntries": [{"label": f"{name}__text", "mdStr": f"{name} says"}]}]}]}
    monkeypatch.setattr(plus_live, "check", check)
    monkeypatch.setattr(plus_change, "_ask", ask)

    async def now(_):
        pass
    monkeypatch.setattr(plus_live.asyncio, "sleep", now)
    return seen


def _try(assets=None, date="2026-12-25"):
    return asyncio.run(plus_live.try_out(Project(), "shop", 1, assets, date))


def _ran(plus):
    return [a["path"][0] for a in plus["launched"]["selector"]["assetSelection"]]


def test_it_runs_in_the_copy_with_what_the_asset_reads(plus):
    out = _try(["note"])
    assert out["ok"] and out["results"]["note"] == {"text": "note says"}
    assert _ran(plus) == ["note", "problems", "window"]
    assert plus["launched"]["executionMetadata"]["tags"][0] == {"key": "dagster/partition", "value": "2026-12-25"}
    assert plus["deployments"] == {"abc123"}
    assert out["open"] == "https://x.dagster.plus/abc123/runs/r1"


def test_what_is_there_already_is_not_run_again(plus):
    plus["nodes"][1] = _node("problems", ["window"], made=True)
    _try(["note"])
    assert _ran(plus) == ["note"]


def test_everything_means_this_code_location(plus):
    _try()
    assert _ran(plus) == ["note", "problems", "window"]


def test_never_the_live_one(plus):
    plus["copy"] = "prod"
    with pytest.raises(ToolError, match="live one"):
        _try()
    assert plus["launched"] is None


@pytest.mark.parametrize("assets, date, said", [(["note"], None, "split by date"), (["note"], "2025-01-01", "nothing for 2025-01-01"), (["nope"], "2026-12-25", "no asset called nope")])
def test_what_cannot_be_run_says_so(plus, assets, date, said):
    with pytest.raises(ToolError, match=said):
        _try(assets, date)
    assert plus["launched"] is None


def test_a_copy_that_is_not_ready_is_not_run(plus):
    plus["state"] = "failed"
    assert _try()["state"] == "failed" and plus["launched"] is None


def test_a_run_that_fails_says_why(plus):
    plus["status"] = "FAILURE"
    out = _try()
    assert not out["ok"] and out["problems"] == [{"step": "note", "said": "no key"}]


def test_a_copy_that_is_asleep_is_waited_for(plus):
    plus["asleep"] = 3
    assert _try()["ok"]


def test_when_the_answer_gets_lost_it_is_not_started_twice(plus):
    plus["lost"] = True
    assert _try()["run_id"] == "r1" and plus["launches"] == 1


def test_when_it_never_started_it_says_so(plus, monkeypatch):
    plus["lost"], plus["found"] = True, False
    clock = iter(range(0, 100000, 100))
    monkeypatch.setattr(plus_live.time, "monotonic", lambda: next(clock))
    with pytest.raises(ToolError, match="Nothing ran"):
        _try()


def test_a_start_that_was_refused_is_tried_again(plus):
    plus["unreachable"], plus["refused"] = 2, 2
    out = _try()
    assert out["ok"] and plus["launches"] == 5
    assert len(plus["launched"]["executionMetadata"]["tags"]) == 2


def test_a_run_that_did_something_is_never_run_again(plus):
    plus["status"] = "FAILURE"
    _try()
    assert plus["launches"] == 1


def test_looking_at_what_a_copy_left(plus):
    out = asyncio.run(plus_live.result_in_copy(Project(), "shop", 1, "note", 5, "2026-12-25"))
    assert out["result"] == {"text": "note says"} and "not the live one" in out["where"]
    assert plus["deployments"] == {"abc123"}
