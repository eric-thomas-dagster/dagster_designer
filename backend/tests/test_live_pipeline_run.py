"""A live pipeline starts by its name: the page knows which project it is in, and Dagster+ the rest."""
import asyncio
from types import SimpleNamespace as N

import pytest
from fastapi import BackgroundTasks, HTTPException

from app.api import pipelines as api
from app.services.project_service import project_service

JOBS = [{"name": "nightly", "location_name": "shop", "repository_name": "__repository__"}, {"name": "nightly", "location_name": "ads", "repository_name": "ads_repo"},
        {"name": "weekly", "location_name": "shop", "repository_name": "__repository__"}]


@pytest.fixture
def asked(monkeypatch):
    sent = []
    async def jobs(_):
        return JOBS
    async def query(org, deployment, token, text, variables=None, region=None):
        sent.append(variables["executionParams"])
        return {"launchRun": {"__typename": "LaunchRunSuccess", "run": {"runId": "r1"}}}
    monkeypatch.setattr(project_service, "get_project", lambda _: N(is_dagster_plus=True, dagster_plus_org="o", dagster_plus_deployment="prod", dagster_plus_region=None))
    monkeypatch.setattr(api, "project_dagster_plus_token", lambda _: "")
    monkeypatch.setattr(api, "_list_cloud_jobs", jobs)
    monkeypatch.setattr(api, "dagster_plus_query", query)
    return sent


def start(job, **request):
    return asyncio.run(api.launch_job("p", job, api.LaunchJobRequest(**request), BackgroundTasks()))


def test_it_finds_where_the_pipeline_lives(asked):
    assert start("nightly", location_name="ads").success
    assert start("weekly").success
    assert [(a["selector"]["repositoryLocationName"], a["selector"]["repositoryName"]) for a in asked] == [("ads", "ads_repo"), ("shop", "__repository__")]


def test_a_part_and_tags_go_along(asked):
    start("weekly", partition="2026-12-01", tags={"why": "late"})
    assert asked[0]["executionMetadata"]["tags"] == [{"key": "why", "value": "late"}, {"key": "dagster/partition", "value": "2026-12-01"}]


@pytest.mark.parametrize("job, code", [("gone", 404), ("nightly", 409)])
def test_it_never_guesses(asked, job, code):
    with pytest.raises(HTTPException) as e:
        start(job)
    assert e.value.status_code == code and not asked


def test_a_live_asset_says_which_parts_it_is_made_in(monkeypatch):
    from app.api import projects
    from app.services import dagster_plus_client
    node = {"__typename": "AssetNode", "isPartitioned": True, "partitionKeys": [f"d{i}" for i in range(300)], "partitionDefinition": {"type": "TIME_WINDOW", "description": "Daily, starting 2026-01-01 UTC."}}
    async def query(*a, variables=None, **k):
        return {"assetNodeOrError": node if variables["assetKey"]["path"] == ["shop", "orders"] else {"__typename": "AssetNode", "isPartitioned": False}}
    monkeypatch.setattr(dagster_plus_client, "query", query)
    monkeypatch.setattr(projects, "project_dagster_plus_token", lambda _: "")
    monkeypatch.setattr(project_service, "get_project", lambda _: N(is_dagster_plus=True, dagster_plus_org="o", dagster_plus_deployment="prod", dagster_plus_region=None))
    parts = asyncio.run(projects.get_asset_partitions("p", "shop/orders")).partitions_def
    assert (parts["type"], parts["partition_count"], len(parts["partition_keys"]), parts["partition_keys"][-1]) == ("daily", 300, 200, "d299")
    assert not asyncio.run(projects.get_asset_partitions("p", "other")).is_partitioned
