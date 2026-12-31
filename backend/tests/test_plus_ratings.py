import asyncio
import json
from types import SimpleNamespace

import pytest

from app.services import plus_change, plus_live, plus_ratings

PROJECT = SimpleNamespace(id="p", dagster_plus_org="acme", dagster_plus_deployment="prod", dagster_plus_region="eu")
RUN = "355b0f4d-3aa4-481e-98d4-54909e1cef28"


@pytest.fixture(autouse=True)
def fresh():
    plus_ratings._going.clear()


def _tool(name, location, tool="record_feedback"):
    return {"assetKey": {"path": [name]}, "tags": [{"key": "dagster-community/mcp-tool", "value": tool}], "repository": {"name": "__repository__", "location": {"name": location}},
            "partitionDefinition": {"dimensionTypes": [{"name": "receipt", "dynamicPartitionsDefinitionName": "context_receipts"}, {"name": "signal", "dynamicPartitionsDefinitionName": None}]}}


def _made(run, receipt):
    return {"assetMaterializations": [{"runId": run, "metadataEntries": [{"label": "other"}, {"label": "receipt_id", "text": receipt}]}]}


def _seen(*ratings):
    return {"metadataEntries": [{"label": "context_receipts/outcomes"}, {"label": "context_receipts/recent_ratings", "jsonString": json.dumps({"schema_version": 1, "ratings": list(ratings)})}]}


def _r(receipt, at, value, who, run=RUN):
    return {"receipt_id": receipt, "occurred_at": f"2999-01-01T00:00:0{at}+00:00", "signal": "s", "value": value, "outcome_ref": who, "item_ids": [f"inbox:{run}"]}


def test_a_rating_is_a_run_of_the_librarys_asset_for_that_receipt(monkeypatch):
    asked, ran = [], []

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        asked.append(variables)
        if "addDynamicPartition" in gql:
            return {"addDynamicPartition": {"__typename": answer}}
        inbox = {**_tool("inbox", "shop"), "tags": [], "partitionDefinition": None}
        return {"assetNodes": [_tool("other", "elsewhere"), _tool("ratings", "shop"), _tool("x", "shop", "search_knowledge"), inbox] if there else [inbox]}

    async def launch(project, deployment, params):
        ran.append((deployment, params))
        return "r"
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(plus_live, "_launch", launch)
    answer, there = "DuplicateDynamicPartitionError", True  # rated before: the partition is there already
    asyncio.run(plus_ratings.rate(PROJECT, _made(RUN, "01R"), RUN, "inbox", False))
    assert asked[-1] == {"where": {"repositoryName": "__repository__", "repositoryLocationName": "shop"}, "name": "context_receipts", "key": "01R"}
    assert ran[0][0] == "prod" and ran[0][1]["selector"]["assetSelection"] == [{"path": ["ratings"]}]
    assert {t["key"]: t["value"] for t in ran[0][1]["executionMetadata"]["tags"]} == {
        "dagster/partition": "01R|thumbs_down", "dagster/partition/receipt": "01R", "dagster/partition/signal": "thumbs_down"}
    with pytest.raises(plus_ratings.NotSetUp, match="no receipt"):
        asyncio.run(plus_ratings.rate(PROJECT, _made(RUN, "unrecorded"), RUN, "inbox", True))
    with pytest.raises(plus_ratings.NotSetUp, match="not take it back"):
        asyncio.run(plus_ratings.rate(PROJECT, _made(RUN, "01R"), RUN, "inbox", None))
    there = False
    with pytest.raises(plus_ratings.NotSetUp, match="Set up ratings"):
        asyncio.run(plus_ratings.rate(PROJECT, _made(RUN, "01R"), RUN, "inbox", True))
    assert len(ran) == 1


def test_the_part_for_any_agent_takes_the_rating_as_config(monkeypatch):
    ran = []
    part = {"assetKey": {"path": ["care", "ratings"]}, "opName": "care__ratings", "tags": [{"key": "dagster-community/keeps-ratings", "value": "config"}],
            "repository": {"name": "r", "location": {"name": "shop"}}, "partitionDefinition": None}
    said = [_seen(_r("01R", 3, 1, "dagster"))]

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        if "assetObservations" in gql:
            return {"assetNodes": [{"assetKey": {"path": ["inbox"]}, "assetObservations": said}]}
        assert "addDynamicPartition" not in gql
        return {"assetNodes": [_tool("old", "shop"), part, {**part, "assetKey": {"path": ["inbox"]}, "tags": []}]}

    async def launch(project, deployment, params):
        ran.append(params)
        return "r"
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(plus_live, "_launch", launch)
    for good, word in ((True, "good"), (False, "not_good"), (None, "none")):
        asyncio.run(plus_ratings.rate(PROJECT, _made(RUN, "01R"), RUN, "inbox", good))
        assert ran[-1]["runConfigData"] == {"ops": {"care__ratings": {"config": {"receipt_ids": ["01R"], "rating": word, "rated_by": "dagster"}}}}
        assert ran[-1]["selector"]["assetSelection"] == [{"path": ["care", "ratings"]}] and ran[-1]["executionMetadata"] == {"tags": []}
    # Taken back: gone at once. What somebody said in Slack stays.
    said[:] = [_seen(_r("01R", 3, 1, "dagster"))]
    said[0]["metadataEntries"][1]["jsonString"] = said[0]["metadataEntries"][1]["jsonString"].replace("2999", "2001")
    assert asyncio.run(plus_ratings.ratings(PROJECT, [["inbox"]])) == {"inbox": {}}


def test_a_rating_whose_run_failed_says_why(monkeypatch):
    status, said = ["STARTED"], []

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        if "runOrError" in gql:
            assert variables == {"id": "rating-run", "run": "rating-run"}
            return {"runOrError": {"status": status[0]}, "logsForRun": {"events": [{}, {"error": {"message": "dagster._core.definitions.events.Failure: The store: a file.\n"}}]}}
        return {"assetNodes": [{"assetKey": {"path": ["inbox"]}, "assetObservations": said}]}
    monkeypatch.setattr(plus_change, "_ask", ask)
    plus_ratings._going["p"] = {RUN: {"asset": "inbox", "good": True, "note": "", "at": "2998-01-01T00:00:00+00:00", "by": "rating-run"}}
    now = lambda: asyncio.run(plus_ratings.ratings(PROJECT, [["inbox"]]))["inbox"][RUN]  # noqa: E731
    assert now() == {"good": True, "note": "", "at": "2998-01-01T00:00:00+00:00"}
    status[0] = "FAILURE"
    assert now()["good"] is None and now()["lost"] == "The store: a file."
    said.append(_seen(_r("01R", 3, -1, "slack:1")))
    said[0]["metadataEntries"][1]["jsonString"] = said[0]["metadataEntries"][1]["jsonString"].replace("2999", "2001")
    assert (now()["good"], now()["elsewhere"], now()["lost"]) == (False, True, "The store: a file.")


def test_the_last_word_of_people_counts_wherever_it_was_said(monkeypatch):
    said = [_seen(_r("01A", 3, 1, "dagster"), _r("01A", 1, -1, "dagster")), _seen(_r("01A", 1, -1, "dagster"), _r("01B", 2, -1, "slack:1", "2026-12-30"), _r("01C", 2, 1, "auto:judge", "other"))]

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        if "assetObservations" in gql:
            return {"assetNodes": [{"assetKey": {"path": ["inbox"]}, "assetObservations": said}]}
        return {"assetNodes": [_made("run-of-b", "01B")]}  # an agent for each day: its receipt names the day
    monkeypatch.setattr(plus_change, "_ask", ask)
    assert asyncio.run(plus_ratings.ratings(PROJECT, [["inbox", "inbox_sent"], ["other"]])) == {"inbox": {
        RUN: {"good": True, "note": "", "at": "2999-01-01T00:00:03+00:00"}, "run-of-b": {"good": False, "note": "", "at": "2999-01-01T00:00:02+00:00", "elsewhere": True}}}


def test_a_rating_shows_until_the_deployment_says_it_itself(monkeypatch):
    from datetime import datetime, timezone
    said = []

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        return {"assetNodes": [{"assetKey": {"path": ["inbox"]}, "assetObservations": said}]}
    monkeypatch.setattr(plus_change, "_ask", ask)
    plus_ratings._going["p"] = {RUN: {"asset": "inbox", "good": False, "note": "", "at": datetime.now(timezone.utc).isoformat()}}
    assert asyncio.run(plus_ratings.ratings(PROJECT, [["inbox"]]))["inbox"][RUN]["good"] is False
    said.append(_seen(_r("01A", 3, 1, "dagster")))
    assert asyncio.run(plus_ratings.ratings(PROJECT, [["inbox"]]))["inbox"][RUN]["good"] is True and not plus_ratings._going["p"]


def test_the_receipts_of_a_run_are_its_own_and_those_of_its_lookups():
    trace = json.dumps([{"tool_result_preview": '{"chunks": [], "receipt_id": "01L"}'}, {"tool_result_preview": None}])
    run = {"assetMaterializations": [{"metadataEntries": [{"label": "answer__tool_call_trace", "jsonString": trace}, {"label": "receipt_id", "text": "01R"}]}]}
    assert plus_ratings.receipts_of(run) == ["01R", "01L"] and plus_ratings.receipts_of(None) == []
