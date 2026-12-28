"""What every schedule and sensor did lately, asked for in as few questions as possible."""
import asyncio

import pytest

from app.services import automations

RUN, LOST = "0" * 35 + "1", "0" * 35 + "2"


def _repo(kind, *rows):
    return {"repositoriesOrError": {"nodes": [{"location": {"name": "shop"}, kind: [{"name": n, "state": {"ticks": t}} for n, t in rows]}]}}


@pytest.fixture
def dagster(monkeypatch):
    asked = []
    answers = {
        "schedules {": _repo("schedules", ("daily", [{"timestamp": 1.0, "status": "SKIPPED", "skipReason": "Closed today", "error": None, "runs": []}]), ("quiet", [])),
        "sensors {": _repo("sensors", ("orders", [{"timestamp": 2.0, "status": "SUCCESS", "error": None, "runIds": [RUN, LOST]}, {"timestamp": 3.0, "status": "SUCCESS", "error": None, "runIds": ["yfjdlzcz"]}])),
        "runsOrError": {"runsOrError": {"results": [{"id": RUN, "status": "FAILURE"}]}},
        "partitionBackfillsOrError": {"partitionBackfillsOrError": {"results": [{"id": "yfjdlzcz", "status": "COMPLETED_SUCCESS"}]}},
    }

    async def ask(project, query, variables=None):
        asked.append((query, variables))
        return next(a for k, a in answers.items() if k in query)
    monkeypatch.setattr(automations, "_ask", ask)
    return asked, answers


def test_runs_and_backfills_are_looked_up_together(dagster):
    asked, _ = dagster
    past = asyncio.run(automations.timeline(None, 7))
    assert set(past) == {"schedule:shop:daily", "sensor:shop:orders"}
    assert past["schedule:shop:daily"][0]["why"] == "Closed today"
    assert [t["runs"] for t in past["sensor:shop:orders"]] == [[{"id": RUN, "status": "FAILURE"}], [{"id": "yfjdlzcz", "status": "SUCCESS"}]]
    assert [v["ids"] for q, v in asked if "runsOrError" in q] == [[RUN, LOST]]  # a backfill's name is refused there


def test_dagsters_problem_is_passed_on(dagster):
    dagster[1]["sensors {"] = {"repositoriesOrError": {"message": "No access"}}
    with pytest.raises(automations.Unavailable, match="No access"):
        asyncio.run(automations.timeline(None, 1))
