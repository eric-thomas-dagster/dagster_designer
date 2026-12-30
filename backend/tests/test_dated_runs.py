"""An AI running steps that are split by date for some of the days."""
import asyncio

import pytest

from app.services import automations, dated_runs
from app.services.mcp_protocol import ToolError

DAYS = [f"2026-12-{d:02d}" for d in range(1, 11)]


def test_between():
    assert dated_runs.between(DAYS, "2026-12-03", "2026-12-05") == DAYS[2:5]
    assert dated_runs.between(DAYS, "2026-11-20", "2026-12-02") == DAYS[:2]  # days before the first are left out
    hours = [f"{d}-{h:02d}:00" for d in DAYS[:3] for h in range(24)]
    assert dated_runs.between(hours, DAYS[1], DAYS[1]) == hours[24:48]  # a whole day, of steps split by the hour
    assert dated_runs.between(["east", "west", "south"], "west", "south") == ["west", "south"]
    assert dated_runs.between(["east", "west"], "a", "z") == []


@pytest.fixture
def dagster(monkeypatch):
    from app.api import projects
    asked = {}

    async def found(project):
        return []

    async def ask(project, query, values):
        if "DesignerSplit" in query:
            return {"assetNodes": [{"assetKey": {"path": ["brief_note"]}, "isPartitioned": True, "partitionKeys": DAYS},
                                   {"assetKey": {"path": ["plain"]}, "isPartitioned": False, "partitionKeys": []}]}
        return {"assetNodes": [{"assetKey": {"path": ["brief_note"]}, "assetMaterializations": [
            {"timestamp": "1", "runId": "old", "partition": "2026-12-04", "metadataEntries": []},
            {"timestamp": "9999999999999", "runId": "r", "partition": "2026-12-03", "metadataEntries": [
                {"label": "note__op", "text": "llm_call"}, {"label": "note__text", "text": "Fix the zip"}]}]}]}

    async def launch(project_id, request, later):
        asked["request"] = request
        return projects.BackfillResponse(success=True, message="", stdout="", stderr="", backfill_id="b")

    async def status(project_id, backfill_id):
        return projects.BackfillStatus(backfill_id="b", state="failed", total=2, launched=2, message="1 of 2 runs failed")
    monkeypatch.setattr(automations, "found", found)
    for name, new in (("_run_dagster_graphql", ask), ("launch_backfill", launch), ("get_backfill_status", status)):
        monkeypatch.setattr(projects, name, new)
    return asked


class Project:
    id = "p"


def test_each_day_says_what_it_made_and_which_are_missing(dagster):
    out = asyncio.run(dated_runs.run(Project, ["brief_note"], "2026-12-03", "2026-12-04"))
    assert dagster["request"].partition_ranges == [{"start": "2026-12-03", "end": "2026-12-04"}]
    assert out["assets"] == {"brief_note": {"2026-12-03": "Fix the zip"}}  # an older run of the 4th doesn't count
    assert out["not_made"] == {"brief_note": ["2026-12-04"]} and not out["ok"]


def test_says_why_it_cannot(dagster):
    with pytest.raises(ToolError, match="split by date"):
        asyncio.run(dated_runs.run(Project, ["plain"], "2026-12-03", "2026-12-04"))
    with pytest.raises(ToolError, match="2026-12-01 to 2026-12-10"):
        asyncio.run(dated_runs.run(Project, ["brief_note"], "2027-01-01", "2027-01-02"))
