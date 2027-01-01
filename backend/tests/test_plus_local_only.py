"""With Dagster+ open, nothing may land in or run from the empty project folder on this computer."""
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.api import projects
from app.main import app
from app.services import dagster_plus_client
from app.services.local_only import local_only

WRITES = [
    ("post", "/projects/p/regenerate-assets", None), ("post", "/projects/p/custom-lineage", {"source": "a", "target": "b"}), ("post", "/projects/p/monitors/delete", {"kind": "enhanced_check", "monitor_id": "m"}),
    ("post", "/projects/p/monitors", {"implementation": "dbt_test", "name": "m", "target_asset_key": "orders", "check_kind": "not_null", "dbt_relative_path": "d", "dbt_model_unique_id": "u"}),
    ("post", "/projects/p/materialize", {"asset_keys": ["orders"]}), ("post", "/projects/p/backfill", {"asset_key": "orders", "partitions": ["2026-01-01"]}),
    ("post", "/files/write/p/a.py", {"content": "x"}), ("post", "/templates/install-via-cli/csv", {"project_id": "p", "config": {}}), ("post", "/templates/configure/csv", {"project_id": "p", "config": {}}),
    ("post", "/templates/create-python-asset", {"project_id": "p", "asset_name": "a", "code": "x"}), ("post", "/watch/p/save", {}), ("post", "/monitor-site/p", {}),
]


@pytest.fixture
def plus(monkeypatch):
    """One project open from Dagster+, whose folder must never be asked for."""
    project = SimpleNamespace(id="p", is_dagster_plus=True, dagster_plus_org="acme", dagster_plus_deployment="prod", dagster_plus_region="eu", components=[], graph=SimpleNamespace(nodes=[], edges=[]))
    monkeypatch.setattr(projects.project_service, "get_project", lambda pid: project)
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda p: pytest.fail("used the folder on this computer"))
    return project


@pytest.mark.parametrize("method,path,body", WRITES)
def test_it_is_refused_in_plain_words(plus, method, path, body):
    r = getattr(TestClient(app), method)(f"/api/v1{path}", json=body)
    assert r.status_code == 400, r.text
    assert "lives on Dagster+" in r.json()["detail"]


def test_a_project_on_this_computer_is_left_alone(plus):
    plus.is_dagster_plus = False
    assert local_only("p") is None


@pytest.mark.asyncio
async def test_drafts_ask_the_host_of_their_region(plus, monkeypatch):
    from app.api import authored
    where = []

    async def query(*a, region=None, **k):
        where.append(region)
        return {}
    monkeypatch.setattr(authored, "dagster_plus_query", query)
    monkeypatch.setattr(authored, "project_dagster_plus_token", lambda p: "tok")
    for path in ("deployments", "locations", "component-types?location=shop", "assets?location=shop", "primitives?location=shop"):
        TestClient(app, raise_server_exceptions=False).get(f"/api/v1/projects/p/authored/{path}")
    assert where and set(where) == {"eu"}


@pytest.mark.parametrize("answers", [True, False])
def test_the_dbt_page_knows_how_the_last_runs_went(plus, monkeypatch, answers):
    def node(key):
        return SimpleNamespace(node_kind="asset", data={"asset_key": key, "kinds": ["dbt"]})
    plus.graph.nodes = [node("shop/orders"), node("shop/sales"), node("shop/new")]

    async def nothing(*a, **k):
        return None

    async def query(org, deployment, token, gql, variables=None, **_):
        if not answers:
            raise RuntimeError("no answer")
        return {"assetsLatestInfo": [
            {"assetKey": {"path": ["shop", "orders"]}, "latestRun": {"id": "r1", "status": "SUCCESS"}, "latestMaterialization": {"timestamp": "1000000", "runId": "r1"}},
            {"assetKey": {"path": ["shop", "sales"]}, "latestRun": {"id": "r2", "status": "FAILURE"}, "latestMaterialization": {"timestamp": "1000000", "runId": "r1"}}]}
    monkeypatch.setattr(projects, "_hydrate_cloud_graph", nothing)
    monkeypatch.setattr(projects, "project_dagster_plus_token", lambda p: "tok")
    monkeypatch.setattr(dagster_plus_client, "query", query)
    said = TestClient(app).get("/api/v1/projects/p/dbt-models").json()
    assert said["runs_known"] is answers
    assert {m["name"]: m["last_run_status"] for m in said["models"]} == ({"orders": "success", "sales": "fail", "new": None} if answers else dict.fromkeys(("orders", "sales", "new")))
    assert (said["stats"]["run_success"], said["stats"]["run_failure"]) == ((1, 1) if answers else (0, 0))
