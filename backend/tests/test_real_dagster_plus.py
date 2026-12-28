"""What a big Dagster+ deployment showed: answers that take too long, names used twice, and values that must stay where they are."""
import asyncio
import json
import time
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api import assets, env_vars, projects
from app.main import app
from app.services import dagster_plus_client as client
from app.services import live_resources


def _asset(key, job=None, condition=False, location="shop"):
    return {"assetKey": {"path": key.split("/")}, "jobNames": [job] if job else [], "automationCondition": {"label": "eager"} if condition else None,
            "repository": {"name": "__repository__", "location": {"name": location}}}


def _keys(*names):
    return {"assetKeys": [{"path": n.split("/")} for n in names]}


def test_schedules_and_sensors_are_tied_to_what_they_start():
    found = [_asset("orders", "nightly"), _asset("eu/orders", condition=True), _asset("raw"), _asset("other", "nightly", location="elsewhere")]
    repo = {"name": "__repository__", "location": {"name": "shop"},
            "schedules": [{"name": "every_night", "cronSchedule": "0 1 * * *", "pipelineName": "nightly", "scheduleState": {"status": "RUNNING"}}],
            "sensors": [{"name": "auto", "sensorType": "AUTO_MATERIALIZE", "assetSelection": _keys("orders", "eu/orders", "raw")},
                        {"name": "file", "sensorType": "STANDARD", "assetSelection": _keys("raw"), "targets": [{"pipelineName": "__ASSET_JOB"}]}]}
    schedules, sensors, schedules_of, sensors_of = projects._automation_links(found, [repo])
    assert [(s["name"], s["status"], s["timezone"]) for s in schedules] == [("every_night", "RUNNING", "UTC")] and len(sensors) == 2
    # The same job name in another code location is another job, and an automation condition sensor only starts what has a condition.
    assert list(schedules_of) == ["orders"]
    assert {k: [s["name"] for s in v] for k, v in sensors_of.items()} == {"eu/orders": ["auto"], "raw": ["file"]}


def _cloud(nodes=(), **more):
    given = dict(id="p", name="Demo", is_dagster_plus=True, dagster_plus_org="acme", dagster_plus_deployment="prod", dagster_plus_region="us",
                 dagster_plus_graph_hydrated_at=1.0, dagster_plus_refreshing=False, manual_ingestion_asset_keys=[], graph=SimpleNamespace(nodes=list(nodes)), components=[])
    return SimpleNamespace(**{**given, **more})


def test_what_was_read_last_is_shown_while_it_is_read_again(monkeypatch):
    read, project = [], _cloud(["a node"])
    monkeypatch.setattr(projects, "project_dagster_plus_token", lambda p: "tok")
    monkeypatch.setattr(projects.project_service, "get_project", lambda pid: project)

    async def nothing(p):
        return None

    async def slow(p):
        await asyncio.sleep(0.05)
        read.append(p.id)
        p.dagster_plus_graph_hydrated_at = time.time()
    monkeypatch.setattr(projects, "_merge_sandbox_graph", nothing)
    monkeypatch.setattr(projects, "_load_cloud_graph", slow)

    async def go():
        await projects._hydrate_cloud_graph(project)
        await projects._hydrate_cloud_graph(project)
        assert project.dagster_plus_refreshing and not read
        await projects._refresh_cloud_graph("p")
        assert read == ["p"]  # Three asked, one read.
        await projects._hydrate_cloud_graph(project)
        assert not project.dagster_plus_refreshing and read == ["p"]
        project.graph.nodes = []
        await projects._hydrate_cloud_graph(project)
        assert read == ["p", "p"]  # Never read before: waited for.
    asyncio.run(go())


def test_trends_ask_for_ten_checks_at_a_time_and_read_oldest_first(monkeypatch):
    checks = [{"name": f"c{i}", "last_status": "succeeded"} for i in range(23)] + [{"name": "never", "last_status": None}]
    project = _cloud([SimpleNamespace(node_kind="asset", data={"asset_key": "eu/orders", "checks": checks})], id="trends")
    sizes = []

    async def query(org, deployment, token, q, variables=None, region=None, **k):
        sizes.append(len(variables) // 2)
        return {f"c{i}": [{"status": "FAILED", "timestamp": 200.0}, {"status": "SUCCEEDED", "timestamp": 100.0}] for i in range(len(variables) // 2)}
    monkeypatch.setattr(client, "query", query)
    monkeypatch.setattr(projects, "project_dagster_plus_token", lambda p: "tok")
    out = asyncio.run(projects._cloud_check_trends(project))
    assert sorted(sizes) == [3, 10, 10] and len(out) == 23
    assert out["eu/orders::c0"]["statuses"] == ["succeeded", "failed"]
    asyncio.run(projects._cloud_check_trends(project))
    assert len(sizes) == 3  # Kept for a minute.


def test_run_history_has_failures_but_not_what_was_never_tried(monkeypatch):
    def ran(at, kind="MaterializationEvent", why=None):
        return {"__typename": kind, "timestamp": str(at), "runId": f"r{at}", "materializationFailureType": why, "metadataEntries": []}

    async def query(*a, variables=None, **k):
        assert variables["keys"] == [{"path": ["eu", "orders"]}] and variables["limit"] == 50
        return {"assetsOrError": {"__typename": "AssetConnection", "nodes": [{"key": {"path": ["eu", "orders"]}, "assetEventHistory": {"results": [
            ran(3000), ran(2000, "FailedToMaterializeEvent", "SKIPPED"), ran(1000, "FailedToMaterializeEvent", "FAILED")]}}]}}
    monkeypatch.setattr(assets, "dagster_plus_query", query)
    monkeypatch.setattr(assets, "project_dagster_plus_token", lambda p: "tok")
    out = asyncio.run(assets._cloud_ingestion_events(_cloud(), 5000, ["eu/orders", "eu/orders"]))
    assert [(e["run_id"], e["status"]) for e in out] == [("r1000", "failure"), ("r3000", "success")]


def _resource(name, kind, values=(), **more):
    return {"name": name, "resourceType": kind, "description": "About it", "configuredValues": [{"key": k, "value": json.dumps(v) if t == "VALUE" else v, "type": t} for k, v, t in values], **more}


def test_connections_say_what_they_use_and_never_what_was_typed_in():
    data = {"repositoriesOrError": {"nodes": [{"location": {"name": "shop"}, "allTopLevelResourceDetails": [
        _resource("db", "dagster_duckdb.resource.DuckDBResource", [("password", "hunter2", "VALUE"), ("token", "DB_TOKEN", "ENV_VAR"), ("api_key_env_var", "OTHER_KEY", "VALUE")],
                  assetKeysUsing=[{"path": ["eu", "orders"]}], jobsOpsUsing=[{"jobName": "__ASSET_JOB"}, {"jobName": "nightly"}]),
        _resource("io_manager", "dagster.FilesystemIOManager"),
        _resource("docs_search", "x.component._Search", [("knowledge_base", "docs", "VALUE")]),
        _resource("docs_search_mcp", "x.component._MCPServerResource", [("env", {"KNOWLEDGE_SEARCH_KNOWLEDGE_BASE": "docs"}, "VALUE")]),
    ]}]}}
    out = {c["name"]: c for c in live_resources.connections(data, [{"secretName": "DB_TOKEN", "locationNames": []}, {"secretName": "OTHER_KEY", "locationNames": ["elsewhere"]}], {"duckdb": "DuckDB"})}
    assert set(out) == {"db", "docs_search", "docs_search_mcp"} and "hunter2" not in json.dumps(out)
    assert out["db"]["service"] == "DuckDB" and out["db"]["steps"] == ["eu/orders"] and out["db"]["pipelines"] == ["nightly"]
    assert out["db"]["keys"] == [{"name": "DB_TOKEN", "saved": True}, {"name": "OTHER_KEY", "saved": False}]
    assert out["docs_search"]["inside"] == ["docs_search_mcp"] and out["docs_search_mcp"]["for_agents"] and not out["docs_search_mcp"]["about"]
    assert live_resources.connections(data, None, {})[0]["keys"][0]["saved"] is None  # Dagster+ wouldn't say.


def test_saved_keys_are_listed_without_their_values(monkeypatch):
    asked = []

    async def query(org, deployment, token, q, variables=None, region=None, **k):
        asked.append(q)
        return {"secretsOrError": {"__typename": "Secrets", "secrets": [{"id": "1", "secretName": "DB_TOKEN", "secretValue": "hunter2", "locationNames": [], "canViewSecretValue": True}]}}
    monkeypatch.setattr(env_vars, "dagster_plus_query", query)
    monkeypatch.setattr(env_vars.project_service, "get_project", lambda pid: _cloud())
    monkeypatch.setattr("app.services.dagster_plus_token.account_token_for", lambda org: "tok")
    got = TestClient(app).post("/api/v1/env/p/scoped-fetch", json={"deployment": "prod"})
    assert got.status_code == 200 and "DB_TOKEN" in got.text and "hunter2" not in got.text
    assert "secretValue" not in asked[0].replace("canViewSecretValue", "")


@pytest.mark.parametrize("gql, calls", [("query A { __typename }", 2), ("mutation B { launch }", 1)])
def test_a_read_is_tried_again_after_a_hiccup_but_a_change_is_not(monkeypatch, gql, calls):
    sent = []

    def answer(request):
        sent.append(request)
        return httpx.Response(502, text="bad gateway") if len(sent) == 1 else httpx.Response(200, json={"data": {"ok": True}})
    real = httpx.AsyncClient
    monkeypatch.setattr(client.httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(answer), **k))
    monkeypatch.setattr(client.asyncio, "sleep", lambda s: real_sleep(0))
    try:
        assert asyncio.run(client.query("acme", "prod", "tok", gql)) == {"ok": True}
    except client.DagsterPlusError as e:
        assert calls == 1 and "502" in str(e)
    assert len(sent) == calls


real_sleep = asyncio.sleep
