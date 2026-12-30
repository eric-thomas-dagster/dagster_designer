import hashlib
import json
import sqlite3
import time
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import agents as api, projects
from app.services import agent_receipts, receipt_health_service as health, receipt_store as store

ASSETS = ["helper_look", "helper_answer"]


def made(asset, step, **said):
    entries = [{"label": f"{step}__{k}", "text": v} if isinstance(v, str) else {"label": f"{step}__{k}", "floatValue": v} for k, v in said.items()]
    return {"assetKey": {"path": [asset]}, "timestamp": "1000", "metadataEntries": entries + [
        {"label": "agentic_cost_usd", "floatValue": 0.5}, {"label": "agentic_prompt_versions", "jsonString": '{"look": "a1", "answer": "b2"}'}]}


CALLS = json.dumps([{"tool_name": "mcp__docs__search_knowledge", "tool_args": {"query": "refunds", "top_k": 5}, "tool_result_preview": "30 days", "tool_result_chars": 900},
                    {"tool_name": "Bash", "tool_args": {"command": "curl -H 'Authorization: Bearer abcdefghijklmnop' x"}, "error": "denied"}])
RUN = {"__typename": "Run", "runId": "r1", "status": "SUCCESS", "startTime": 10.0, "endTime": 14.0,
       "tags": [{"key": "agentic/input", "value": "Can I send it back?"}, {"key": "dagster/schedule_name", "value": "every_morning"}],
       "assetMaterializations": [
           made("helper_answer", "answer", op="llm_call", text="x" * 2000, model="m", cost_usd=0.3, latency_ms=1500.0),
           made("other", "x", op="llm_call", text="not this agent"),
           made("helper_look", "look", op="tool_use_loop", text="Found it.", cost_usd=0.2, tool_call_trace=CALLS)]}


def test_a_receipt_says_what_went_in_what_it_did_and_what_it_cost():
    r = agent_receipts.receipt(RUN, ASSETS)
    assert r["input"] == "Can I send it back?" and r["started_by"] == "the schedule every_morning" and r["cost"] == 0.5 and r["version"] == "answer=b2 look=a1"
    assert [s["id"] for s in r["steps"]] == ["look", "answer"]  # in the agent's order, and only its own
    assert r["steps"][1]["cut"] and "cut" not in r["steps"][0]
    search, bash = r["steps"][0]["calls"]
    assert search == {"tool": "docs search_knowledge", "asked": search["asked"], "gave": "30 days", "more": True} and "refunds" in search["asked"]
    assert "abcdefghijklmnop" not in bash["asked"] and bash["error"] == "denied"


def test_a_step_that_waited_for_a_yes_says_who_decided():
    run = {**RUN, "assetMaterializations": [made("helper_look", "ok", op="approve", approved="False", approver="Dagster Designer", approval_reason="Too long")]}
    assert agent_receipts.receipt(run, ASSETS)["steps"][0]["decided"] == {"yes": False, "by": "Dagster Designer", "why": "Too long"}


def looked(path, rid, run, passages, knowledge="docs"):
    """As the library's search tool writes it."""
    with sqlite3.connect(path) as db:
        db.executescript(store._TABLES)
        db.execute("INSERT INTO context_receipts (receipt_id, created_at, context_name, dagster_run_id) VALUES (?, ?, ?, ?)", (rid, store._now(), knowledge, run))
        db.executemany("INSERT INTO context_receipt_items (receipt_id, item_id, rank, selection) VALUES (?, ?, ?, 'ranked')", [(rid, p, i) for i, p in enumerate(passages)])


def test_a_rating_is_kept_changed_and_taken_back(tmp_path):
    path = tmp_path / "new" / "r.sqlite3"
    assert store.ratings(path) == {} and store.lookups(path, ["r1"]) == [] and not path.exists()
    store.rate(path, "r1", "helper_look", False, " Wrong price ", "a1")
    assert (r := store.ratings(path)["helper_look"]["r1"])["good"] is False and r["note"] == "Wrong price"
    store.rate(path, "r1", "helper_look", True)
    assert store.ratings(path)["helper_look"]["r1"]["good"] is True
    store.rate(path, "r1", "helper_look", None)
    assert store.ratings(path) == {}
    assert health.list_assets(path) == []  # an answer isn't a knowledge base


def test_what_was_looked_up_shares_the_credit(tmp_path):
    path = tmp_path / "r.sqlite3"
    looked(path, "a", "r1", ["p1", "p2"])
    looked(path, "b", "r2", ["p1"])
    store.rate(path, "r1", "helper_look", False)
    assert [(x["knowledge"], x["passages"]) for x in store.lookups(path, ["r1"])] == [("docs", ["p1", "p2"])]
    report = health.asset_health(path, "docs")
    assert health.list_assets(path) == ["docs"] and report["receipts"] == 2 and report["rated_retrievals"] == 2 and report["mean_outcome"] == -1
    store.rate(path, "r1", "helper_look", None)
    assert health.asset_health(path, "docs")["rated_retrievals"] == 0


def test_a_lookup_that_does_not_know_its_run_is_found_by_time_and_question(tmp_path):
    path = tmp_path / "r.sqlite3"
    store.claim(path, "r1", 0, 1, {"x"})
    for rid, question in (("a", "refunds"), ("b", "something else")):
        looked(path, rid, "{run_id}", ["p1"])
        with sqlite3.connect(path) as db:
            db.execute("UPDATE context_receipts SET query_hash = ? WHERE receipt_id = ?", (hashlib.sha256(question.encode()).hexdigest(), rid))
    asked = agent_receipts.searched(RUN)
    store.claim(path, "earlier", 10, 14, asked)
    assert store.lookups(path, ["earlier"]) == []
    store.claim(path, "r1", time.time() - 5, time.time(), asked)
    assert len(store.lookups(path, ["r1"])) == 1 and len(store.lookups(path, ["{run_id}"])) == 1


def test_a_person_goes_before_the_agent_itself(tmp_path):
    path = tmp_path / "r.sqlite3"
    looked(path, "a", "r1", ["p1"])
    with sqlite3.connect(path) as db:
        db.execute("INSERT INTO context_receipt_events VALUES ('e', 'a', 'outcome', 't', ?)", (json.dumps({"value": 1.0, "signal": "thumbs_up", "source": None, "outcome_ref": None}),))
    assert health.asset_health(path, "docs")["mean_outcome"] == 1
    store.rate(path, "r1", "helper_look", False)
    assert health.asset_health(path, "docs")["mean_outcome"] == -1


def test_where_the_store_is(tmp_path):
    def project(**attributes):
        return SimpleNamespace(components=[SimpleNamespace(component_type="x.ContextReceiptStoreComponent", attributes=attributes)])
    usual = tmp_path / ".designer_dagster_home" / "context-receipts.sqlite3"
    assert store.place(SimpleNamespace(components=[]), tmp_path) == usual
    assert store.place(project(database_path="./var/mine.sqlite3"), tmp_path) == tmp_path / "var" / "mine.sqlite3"
    assert store.place(project(backend="bigquery", database_path="./x.sqlite3"), tmp_path) == usual
    tool = SimpleNamespace(component_type="x.KnowledgeSearchServerComponent", attributes={"receipts_db_path": "{{ env.DESIGNER_RECEIPTS }}"})
    assert store.place(SimpleNamespace(components=[tool]), tmp_path) == usual


@pytest.fixture
def client(tmp_path, monkeypatch):
    project = SimpleNamespace(id="p", components=[], is_dagster_plus=False)
    monkeypatch.setattr(api.project_service, "get_project", lambda pid: project if pid == "p" else None)
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda p: tmp_path)
    said = {"runOrError": RUN}

    async def ask(_project, _query, values):
        return said if values["id"] == "r1" else {"runOrError": {"__typename": "RunNotFoundError"}} if values["id"] == "gone" else None
    monkeypatch.setattr(projects, "_run_dagster_graphql", ask)
    app = FastAPI()
    app.include_router(api.router)
    return TestClient(app)


def test_the_routes(client, tmp_path):
    where = {"params": {"run_id": "r1", "asset": ASSETS}}
    assert client.get("/agents/p/receipt", **where).json()["receipt"]["rating"] is None
    assert client.post("/agents/p/ratings", json={"run_id": "r1", "asset": "helper_look", "good": True, "note": "Nice"}).json() == {"ok": True}
    assert client.get("/agents/p/receipt", **where).json()["receipt"]["rating"]["note"] == "Nice"
    assert client.get("/agents/p/ratings").json()["ratings"]["helper_look"]["r1"]["good"] is True
    assert client.get("/agents/p/receipt", params={"run_id": "gone", "asset": ASSETS}).status_code == 404
    assert client.get("/agents/p/receipt", params={"run_id": "starting", "asset": ASSETS}).json() == {"receipt": None, "ready": False}
    assert client.post("/agents/p/ratings", json={"run_id": " ", "asset": "x"}).status_code == 422
