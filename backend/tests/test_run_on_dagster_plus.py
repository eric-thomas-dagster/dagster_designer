"""Running one asset for real, on a Dagster+ deployment or in the project's sandbox."""
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.api import projects
from app.main import app
from app.services import dagster_plus_client, designer_loc_service

NODE = {"__typename": "AssetNode", "isMaterializable": True, "isPartitioned": False, "jobNames": ["nightly", "__ASSET_JOB"],
        "repository": {"name": "__repository__", "location": {"name": "shop"}}}


@pytest.fixture
def live(monkeypatch):
    """A deployment that writes down what it is asked, and starts nothing."""
    said = SimpleNamespace(node=dict(NODE), answer={"__typename": "LaunchRunSuccess", "run": {"runId": "r1"}}, launched=[], where=[])
    monkeypatch.setattr(projects, "project_dagster_plus_token", lambda p: "tok")
    project = SimpleNamespace(id="p", is_dagster_plus=True, dagster_plus_org="acme", dagster_plus_deployment="prod", dagster_plus_region="eu")
    monkeypatch.setattr(projects.project_service, "get_project", lambda pid: project)

    def answer(gql, variables):
        if "launchRun" in gql:
            said.launched.append(variables["executionParams"])
            return {"launchRun": said.answer}
        return {"assetNodeOrError": said.node}

    async def query(org, deployment, token, gql, variables=None, region=None, **_):
        said.where.append((org, deployment, region))
        return answer(gql, variables)

    async def sandbox(project_id, gql, variables):
        said.where.append("sandbox")
        return {"data": answer(gql, variables)}
    monkeypatch.setattr(dagster_plus_client, "query", query)
    monkeypatch.setattr(designer_loc_service, "proxy_graphql", sandbox)
    return said


def _run(key="eu/orders", **params):
    return TestClient(app).post(f"/api/v1/projects/p/assets/{key}/run", params=params)


def test_only_that_asset_runs_with_dagsters_own_job(live):
    r = _run()
    assert r.status_code == 200 and r.json() == {"success": True, "message": "Started a run of eu/orders.", "run_id": "r1"}
    [sent] = live.launched
    assert sent["selector"] == {"jobName": "__ASSET_JOB", "repositoryName": "__repository__", "repositoryLocationName": "shop", "assetSelection": [{"path": ["eu", "orders"]}]}
    assert sent["executionMetadata"] == {"tags": []} and set(live.where) == {("acme", "prod", "eu")}


def test_one_part_of_it(live):
    live.node["isPartitioned"] = True
    r = TestClient(app).post("/api/v1/projects/p/assets/orders/partitions/2026-01-01/materialize")
    assert r.json()["message"] == "Started a run of orders for 2026-01-01."
    assert live.launched[0]["executionMetadata"]["tags"] == [{"key": "dagster/partition", "value": "2026-01-01"}]


@pytest.mark.parametrize("change,status,words", [
    ({"isPartitioned": True}, 400, "built in parts"),
    ({"isMaterializable": False}, 400, "filled outside Dagster"),
    ({"__typename": "AssetNotFoundError"}, 404, "renamed or removed"),
])
def test_nothing_starts_when_it_cant_run(live, change, status, words):
    live.node.update(change)
    r = _run()
    assert r.status_code == status and words in r.json()["detail"] and not live.launched


def test_dagsters_reason_is_passed_on(live):
    live.answer = {"__typename": "UnauthorizedError", "message": "You can't start runs in prod."}
    assert _run().json() == {"success": False, "message": "You can't start runs in prod.", "run_id": None}


def test_a_sandbox_step_never_touches_the_deployment(live):
    assert _run(sandbox=True).json()["success"] and set(live.where) == {"sandbox"}


def test_a_switch_forgets_what_was_read_from_the_other_deployment(monkeypatch):
    from app.api import primitives
    monkeypatch.setattr(projects, "_page_insights_cache", {"p:automation": 1, "q:automation": 2})
    monkeypatch.setattr(projects, "_partition_info_cache", {("p", "orders"): 1, ("q", "orders"): 2})
    monkeypatch.setattr(primitives, "_definitions_cache", {"p": 1, "q": 2})
    projects._forget_what_was_read("p")
    assert list(projects._page_insights_cache) == ["q:automation"] and list(projects._partition_info_cache) == [("q", "orders")] and list(primitives._definitions_cache) == ["q"]
