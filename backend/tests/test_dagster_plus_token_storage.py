"""The signed-in Dagster+ account's token stays in the environment (the OS keychain on the desktop), never in project
files: projects resolve it from there, new connections don't store it, and an old copy is removed on open."""
import json

import pytest

from app.models.project import Project
from app.services import dagster_plus_token as dpt
from app.services.project_service import project_service

ACCOUNT = "account-token-value"


@pytest.fixture()
def signed_in(monkeypatch):
    monkeypatch.setenv(dpt.TOKEN_ENV, ACCOUNT)
    monkeypatch.setenv(dpt.ORG_ENV, "Acme")


@pytest.fixture()
def projects(tmp_path, monkeypatch):
    monkeypatch.setattr(project_service, "projects_dir", tmp_path)
    return tmp_path


def _proj(**kw):
    return Project(id="p1", name="P", directory_name="p", is_dagster_plus=True, dagster_plus_org="acme", **kw)


def test_project_without_its_own_token_uses_the_signed_in_account(signed_in):
    assert dpt.project_token(_proj()) == ACCOUNT


def test_a_pasted_token_wins_and_another_orgs_project_gets_nothing(signed_in):
    assert dpt.project_token(_proj(dagster_plus_token="pasted")) == "pasted"
    other = Project(id="p2", name="Q", directory_name="q", is_dagster_plus=True, dagster_plus_org="globex")
    assert dpt.project_token(other) == ""


def test_signed_out_falls_back_to_the_stored_token_only(monkeypatch):
    monkeypatch.delenv(dpt.TOKEN_ENV, raising=False)
    assert dpt.project_token(_proj()) == ""
    assert dpt.project_token(_proj(dagster_plus_token="pasted")) == "pasted"
    assert dpt.token_to_store("acme", "pasted") == "pasted"  # web app / no account: kept with the project as before


def test_connecting_with_the_account_token_stores_nothing(signed_in):
    assert dpt.token_to_store("acme", ACCOUNT) is None
    assert dpt.token_to_store("acme", "a-different-token") == "a-different-token"


def test_an_old_copy_of_the_account_token_is_removed_on_open(signed_in, projects):
    (projects / "p1.json").write_text(json.dumps(_proj(dagster_plus_token=ACCOUNT).model_dump(mode="json"), default=str))
    project = project_service.get_project("p1")
    assert project.dagster_plus_token is None and dpt.project_token(project) == ACCOUNT
    assert "dagster_plus_token" not in json.loads((projects / "p1.json").read_text())


def test_a_different_stored_token_is_left_in_place(signed_in, projects):
    (projects / "p1.json").write_text(json.dumps(_proj(dagster_plus_token="pasted").model_dump(mode="json"), default=str))
    assert project_service.get_project("p1").dagster_plus_token == "pasted"
    assert json.loads((projects / "p1.json").read_text())["dagster_plus_token"] == "pasted"


@pytest.mark.asyncio
async def test_connect_endpoint_keeps_the_account_token_out_of_the_project_file(signed_in, projects, monkeypatch):
    from app.api import projects as api
    from app.services import dagster_plus_client

    async def fake_query(*a, **k):
        return {}

    async def fake_probe(*a, **k):
        return "prod"

    monkeypatch.setattr(dagster_plus_client, "query", fake_query)
    monkeypatch.setattr(dagster_plus_client, "probe_default_deployment", fake_probe)
    created = await api.connect_dagster_plus(api.ConnectDagsterPlusRequest(name="Cloud", org="acme", token=""))
    stored = json.loads((projects / f"{created.id}.json").read_text())
    assert not stored.get("dagster_plus_token")
    assert dpt.project_token(project_service.get_project(created.id)) == ACCOUNT


def test_the_location_that_used_to_be_saved_is_left_behind(signed_in, projects, monkeypatch):
    """It was asked for when connecting and never used. Older project files have it, and an older window still sends it."""
    from fastapi.testclient import TestClient

    from app.main import app
    from app.services import dagster_plus_client

    (projects / "p1.json").write_text(json.dumps({**_proj().model_dump(mode="json"), "dagster_plus_location": "sales"}, default=str))
    old = project_service.get_project("p1")
    assert old.dagster_plus_org == "acme" and "dagster_plus_location" not in old.model_dump()

    async def fake_query(*a, **k):
        return {}

    monkeypatch.setattr(dagster_plus_client, "query", fake_query)
    body = {"name": "Cloud", "org": "acme", "deployment": "prod", "token": "", "location": "sales"}
    client = TestClient(app)
    assert client.post("/api/v1/projects/dagster-plus/test", json=body).json()["ok"]
    created = client.post("/api/v1/projects/dagster-plus/connect", json=body)
    assert created.status_code == 201 and created.json()["dagster_plus_org"] == "acme"
    assert "dagster_plus_location" not in json.loads((projects / f"{created.json()['id']}.json").read_text())
