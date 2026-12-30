import asyncio
from types import SimpleNamespace

import httpx
import pytest

from app.services import dagster_plus_client as client
from app.services import dagster_plus_token, plus_change, plus_ratings

PROJECT = SimpleNamespace(dagster_plus_org="acme", dagster_plus_deployment="prod", dagster_plus_region="eu")


def _seen(at, run, good, note=None):
    return {"timestamp": str(at), "metadataEntries": [{"label": k, "text": v} for k, v in (("designer/run", run), ("designer/good", good), ("designer/note", note)) if v]}


def test_a_rating_is_an_event_on_the_agents_asset(monkeypatch):
    sent = []

    def answer(request):
        sent.append(request)
        return httpx.Response(status, json={})
    real = httpx.AsyncClient
    monkeypatch.setattr(client.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(answer)))
    monkeypatch.setattr(dagster_plus_token, "project_token", lambda p: "t")
    status = 200
    asyncio.run(plus_ratings.rate(PROJECT, "12345678-9", "shop/inbox", False, " Too long ", "v1", "01RECEIPT"))
    import json
    assert str(sent[0].url) == "https://acme.eu.dagster.cloud/prod/report_asset_observation/"
    assert json.loads(sent[0].content) == {"asset_key": ["shop", "inbox"], "description": "Didn't do its job in run 12345678: Too long",
                                           "metadata": {"designer/run": "12345678-9", "designer/good": "no", "designer/note": "Too long", "designer/agent_version": "v1", "designer/receipt_id": "01RECEIPT"}}
    status = 401
    with pytest.raises(client.DagsterPlusError, match="not record anything"):
        asyncio.run(plus_ratings.rate(PROJECT, "1", "inbox", True))


def test_the_last_word_counts_and_older_ratings_from_here_stay(monkeypatch):
    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        return {"assetNodes": [{"assetKey": {"path": ["inbox"]}, "assetObservations": [  # the newest first, as Dagster gives them
            _seen(4000, "r2", "taken back"), _seen(3000, "r1", "no", "wrong"), _seen(2000, "r1", "yes"), {"timestamp": "1000", "metadataEntries": []}]},
            {"assetKey": {"path": ["inbox_sent"]}, "assetObservations": [_seen(5000, "r3", "yes"), _seen(1500, "r1", "yes")]}]}
    monkeypatch.setattr(plus_change, "_ask", ask)
    here = {"inbox": {"r2": {"good": True, "note": "", "at": "x"}, "r0": {"good": True, "note": "", "at": "x"}}}
    assert asyncio.run(plus_ratings.ratings(PROJECT, [["inbox", "inbox_sent"], ["other"]], here)) == {"inbox": {"r0": here["inbox"]["r0"], "r1": {"good": False, "note": "wrong", "at": "1970-01-01T00:00:03+00:00"}, "r3": {"good": True, "note": "", "at": "1970-01-01T00:00:05+00:00"}}}


def test_a_run_names_its_receipt_when_it_has_one():
    def run(text):
        return {"assetMaterializations": [{"metadataEntries": [{"label": "other"}]}, {"metadataEntries": [{"label": "receipt_id", "text": text}]}]}
    assert plus_ratings.receipt_of(run("01R")) == "01R"
    assert plus_ratings.receipt_of(run("unrecorded")) is None and plus_ratings.receipt_of(None) is None
