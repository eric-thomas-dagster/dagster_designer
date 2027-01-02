"""Drafts for a Dagster+ project: several pieces in one pull request, and never a password in one."""
import asyncio
from types import SimpleNamespace

import pytest
import yaml
from fastapi import HTTPException

from app.api import connections as connections_api
from app.api import drafts as api
from app.services import drafts_service, genie_service, plus_change, promotion_service
from app.services.connection_form import typed_secrets

PIECES = [{"component_id": "asset_job", "name": "morning", "attributes": {"job_name": "morning", "asset_keys": ["orders"]}},
          {"component_id": "cron_schedule", "name": "morning_schedule", "attributes": {"schedule_name": "morning_schedule", "existing_job_name": "morning"}}]


@pytest.fixture
def project(monkeypatch, tmp_path):
    p = SimpleNamespace(id="p", is_dagster_plus=True, dagster_plus_org="o", dagster_plus_deployment="prod", dagster_plus_region="us")
    monkeypatch.setattr(drafts_service, "DRAFTS_ROOT", tmp_path)
    monkeypatch.setattr(api, "_require_project", lambda _id: p)
    monkeypatch.setattr(api, "project_dagster_plus_token", lambda _p: "t")
    return p


def _create(**more):
    return asyncio.run(api.create_endpoint("p", api.CreateDraftBody(location_name="shop", component_type="dagster_community_components.X", **{"attributes": "", **more})))


@pytest.mark.parametrize("settings, found", [
    ({"password": "hunter2"}, ["password"]),
    ({"api_key_env_var": "OPENAI_API_KEY"}, []),
    ({"api_key_env_var": "${OPENAI_API_KEY}"}, []),
    ({"api_key_env_var": "abc-123-not-a-name"}, ["api key"]),
    ({"token": "{{ env.SHOP_TOKEN }}"}, []),
    ({"steps": [{"auth_token": "x y"}]}, ["auth token"]),
    ({"database": "shop", "description": "the password is elsewhere", "password": ""}, []),
    ("type: X\nattributes:\n  password: hunter2\n", ["password"]),
])
def test_finds_what_only_a_saved_key_should_hold(settings, found):
    assert typed_secrets(settings) == found


def test_a_draft_never_keeps_a_typed_password(project):
    with pytest.raises(HTTPException) as e:
        _create(attributes="type: X\nattributes:\n  password: hunter2\n")
    assert e.value.status_code == 400 and "hunter2" not in e.value.detail and "Save it as a key" in e.value.detail
    with pytest.raises(HTTPException):
        _create(pieces=[{"component_id": "cron_schedule", "name": "a", "attributes": {"token": "abc"}}])
    assert drafts_service.list_drafts("p") == []


def test_a_name_with_accents_is_kept(project):
    _create(title="Café ☕")
    assert drafts_service.list_drafts("p")[0].title == "Café ☕"


def test_a_pipeline_lands_in_one_pull_request(project, monkeypatch):
    sent = {}

    class GitHub:
        def __init__(self, repo): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): pass
        async def files(self, ref): return ["src/shop/defs/morning/defs.yaml"]  # somebody else's
    home = SimpleNamespace(owner_repo="me/shop", default_branch="main", defs_subdir="src/shop/defs")

    async def files_for_steps(gh, h, ref, steps, since=None):
        sent["since"] = since
        return {f"{h.defs_subdir}/{n}/defs.yaml": yaml.safe_dump(s[1]) for n, s in steps.items()}

    async def send(h, files, title, body, **kw):
        sent.update(files=files, title=title)
        return {"pull_request": "https://github.com/me/shop/pull/1", "branch": "b"}

    async def give(value): return value
    monkeypatch.setattr(plus_change, "GitHub", GitHub)
    monkeypatch.setattr(plus_change, "home_of", lambda *a: give(home))
    monkeypatch.setattr(plus_change, "files_for_steps", files_for_steps)
    monkeypatch.setattr(plus_change, "send", send)
    monkeypatch.setattr(promotion_service.project_service, "get_project", lambda _id: project)
    monkeypatch.setattr(genie_service, "fetch_manifest", lambda: give({"components": [{"id": "asset_job"}, {"id": "cron_schedule"}]}))
    draft = _create(title="Morning", pieces=[{**PIECES[0], "needs_version": "0.10.344"}, *PIECES[1:]])
    said = asyncio.run(api.promote_endpoint("p", draft["id"]))
    assert said["pr_url"].endswith("/pull/1") and sent["title"] == "Add Morning" and sent["since"] == ["0.10.344"]
    assert list(sent["files"]) == ["src/shop/defs/morning_2/defs.yaml", "src/shop/defs/morning_schedule/defs.yaml"]
    assert drafts_service.get_draft("p", draft["id"]).status == "promoted"


def test_the_keys_to_pick_from_are_the_deployments(project, monkeypatch):
    from app.services import dagster_plus_client, dagster_plus_token

    async def query(*a, **k): return {"secretsOrError": {"secrets": [{"secretName": "B"}, {"secretName": "A"}, {"secretName": "B"}]}}
    monkeypatch.setattr(connections_api, "_project", lambda _id: project)
    monkeypatch.setattr(dagster_plus_client, "query", query)
    monkeypatch.setattr(dagster_plus_token, "project_token", lambda _p: "t")
    assert [k["name"] for k in asyncio.run(connections_api.saved_keys("p"))["keys"]] == ["A", "B"]
