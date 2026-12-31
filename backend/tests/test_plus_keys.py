import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.api import dagster_plus_auth, env_vars
from app.main import app
from app.services import mcp_tools, plus_keys
from app.services.dagster_plus_client import SECRETS_QUERY, DagsterPlusError


@pytest.fixture
def plus(monkeypatch, tmp_path):
    (tmp_path / ".env").write_text("OPENAI_API_KEY=sk-hidden\nSLACK_BOT_TOKEN=xoxb-hidden\n", encoding="utf-8")
    (tmp_path / "pyproject.toml").write_text('[tool.dg.project]\ncode_location_name = "demo"\n', encoding="utf-8")
    monkeypatch.delenv("CRM_KEY", raising=False)
    names = ["CRM_KEY", "OPENAI_API_KEY", "SLACK_BOT_TOKEN"]
    project = SimpleNamespace(id="p", name="Demo", is_dagster_plus=False, components=[SimpleNamespace(id="s", attributes={"a": "{{ env('%s') }}" % n}) for n in names])
    monkeypatch.setattr(mcp_tools, "_secrets", lambda p: [{"name": n} for n in names])
    monkeypatch.setattr(mcp_tools.project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(env_vars.project_service, "get_project", lambda pid: project)
    monkeypatch.setattr(dagster_plus_auth, "signed_in_account", lambda: {"organization": "acme", "region": "us", "token": "tok"})
    monkeypatch.setattr("app.services.dagster_plus_token.account_token_for", lambda org: "tok" if org == "acme" else None)
    w = SimpleNamespace(project=project, secrets=[], asked=[], fail=None, unknown=False)

    async def query(org, deployment, token, q, variables=None, region=None, **k):
        if q == SECRETS_QUERY:
            if w.unknown:
                return {"secretsOrError": {"__typename": "UnauthorizedError", "message": "no"}}
            return {"secretsOrError": {"__typename": "Secrets", "secrets": w.secrets}}
        w.asked.append((org, deployment, variables))
        if w.fail:
            raise DagsterPlusError(w.fail)
        return {"createOrUpdateSecretForScopes": {"__typename": "CreateOrUpdateSecretSuccess"}}
    monkeypatch.setattr(plus_keys, "query", query)
    monkeypatch.setattr(env_vars, "dagster_plus_query", query)
    w.send = lambda **k: asyncio.run(plus_keys.send(project, "acme", "us", "tok", "prod", "demo", **k))
    return w


def _secret(name, locations=(), full=True):
    return {"id": name, "secretName": name, "secretValue": "v", "fullDeploymentScope": full, "locationNames": list(locations), "canViewSecretValue": True}


def test_keys_go_to_this_code_location_only_and_none_is_replaced(plus):
    plus.secrets = [_secret("SLACK_BOT_TOKEN"), _secret("OPENAI_API_KEY", ["another"])]
    assert plus.send() == {"sent": ["OPENAI_API_KEY"], "kept": ["SLACK_BOT_TOKEN"], "still_needed": ["CRM_KEY"], "problem": None}
    [(org, deployment, sent)] = plus.asked
    assert (org, deployment, sent["secretName"], sent["secretValue"], sent["locationName"]) == ("acme", "prod", "OPENAI_API_KEY", "sk-hidden", "demo")
    assert sent["scopes"] == {"fullDeploymentScope": True, "allBranchDeploymentsScope": False, "localDeploymentScope": False}


def test_nothing_goes_unless_asked_or_when_it_might_replace_something(plus):
    assert plus.send(wanted=False)["still_needed"] == ["CRM_KEY", "OPENAI_API_KEY", "SLACK_BOT_TOKEN"]
    plus.unknown = True
    out = plus.send()
    assert not out["sent"] and "permission" in out["problem"] and not plus.asked


def test_a_refusal_never_repeats_the_key(plus):
    plus.fail = "bad value sk-hidden for tok"
    out = plus.send()
    assert not out["sent"] and "hidden" not in str(out)


def test_a_project_on_this_computer_manages_its_deployments_keys(plus):
    client = TestClient(app)
    plus.secrets = [_secret("SLACK_BOT_TOKEN")]
    said = client.get("/api/v1/env/p/keys").json()
    assert said == {"keys": [{"name": "CRM_KEY", "filled_in": False}, {"name": "OPENAI_API_KEY", "filled_in": True}, {"name": "SLACK_BOT_TOKEN", "filled_in": True}], "location_name": "demo", "there": None}
    assert [v["key"] for v in client.post("/api/v1/env/p/scoped-fetch", json={"deployment": "prod"}).json()["variables"]] == ["SLACK_BOT_TOKEN"]
    assert client.post("/api/v1/env/p/send-keys", json={"deployment": "prod", "location_name": "demo"}).json()["sent"] == ["OPENAI_API_KEY"]
    assert client.post("/api/v1/env/p/send-keys", json={"deployment": "prod", "location_name": "demo", "organization": "other"}).status_code == 400


def test_the_page_can_ask_which_keys_are_there_already(plus):
    plus.secrets = [_secret("CRM_KEY"), _secret("OPENAI_API_KEY", ["another"]), _secret("NOT_OURS")]
    ask = lambda **q: TestClient(app).get("/api/v1/env/p/keys", params=q).json()
    assert ask()["there"] is None
    now = ask(deployment="prod", location_name="demo")
    assert now["there"] == ["CRM_KEY"] and "hidden" not in str(now)
    assert ask(deployment="prod", location_name="another")["there"] == ["CRM_KEY", "OPENAI_API_KEY"]


def test_a_deployments_keys_come_to_this_computer(plus, tmp_path, monkeypatch):
    import subprocess
    from app.services.dagster_plus_client import SECRET_VALUE_QUERY
    asked = plus_keys.query

    async def query(org, deployment, token, q, **k):
        return {"secretsOrError": {"secrets": [{"id": s["id"], "secretValue": s["secretValue"], "canViewSecretValue": s["canViewSecretValue"]} for s in plus.secrets]}} if q == SECRET_VALUE_QUERY else await asked(org, deployment, token, q, **k)
    monkeypatch.setattr(plus_keys, "query", query)
    plus.secrets = [
        {**_secret("DB_URL"), "id": "1", "secretValue": "live"}, {**_secret("DB_URL", full=False), "id": "2", "secretValue": "my own $1 #x", "localDeploymentScope": True},
        {**_secret("CRM_KEY"), "secretValue": "all"}, {**_secret("CRM_KEY", ["demo"]), "id": "4", "secretValue": "ours"}, {**_secret("OPENAI_API_KEY"), "secretValue": "sk-hidden"},
        _secret("SLACK_BOT_TOKEN"), _secret("OTHERS", ["another"]), _secret("BRANCH", full=False), {**_secret("SHUT"), "canViewSecretValue": False}]
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    client = TestClient(app)
    keys = client.get("/api/v1/env/p/bring-keys", params={"deployment": "prod"})
    assert {k["name"]: (k["here"], k["for_local"], k["used"], k["can_view"]) for k in keys.json()["keys"]} == {
        "CRM_KEY": ("no", False, True, True), "DB_URL": ("no", True, False, True), "OPENAI_API_KEY": ("same", False, True, True), "SHUT": ("no", False, False, False), "SLACK_BOT_TOKEN": ("other", False, True, True)}
    assert not any(v in keys.text for v in ("live", "my own", "ours", "hidden"))
    copied = client.post("/api/v1/env/p/bring-keys", json={"deployment": "prod", "names": ["DB_URL", "CRM_KEY", "SHUT", "OTHERS"]})
    assert copied.json() == {"copied": ["DB_URL", "CRM_KEY"]}
    from app.services.warehouse_recipe_service import read_env_file
    assert read_env_file(tmp_path) == {"OPENAI_API_KEY": "sk-hidden", "SLACK_BOT_TOKEN": "xoxb-hidden", "DB_URL": "my own $1 #x", "CRM_KEY": "ours"}
    assert (tmp_path / ".gitignore").read_text() == ".env\n"
    # From a form, only what isn't here yet: somebody may have filled it in since.
    assert client.post("/api/v1/env/p/bring-keys", json={"deployment": "prod", "names": ["SLACK_BOT_TOKEN"], "only_missing": True}).json() == {"copied": []}
    assert read_env_file(tmp_path)["SLACK_BOT_TOKEN"] == "xoxb-hidden"
    # One that is in the repository would share them.
    subprocess.run(["git", "-C", str(tmp_path), "add", "-f", ".env"], check=True)
    said = client.post("/api/v1/env/p/bring-keys", json={"deployment": "prod", "names": ["SLACK_BOT_TOKEN"]})
    assert said.status_code == 409 and "kept in git" in said.json()["detail"] and read_env_file(tmp_path)["SLACK_BOT_TOKEN"] == "xoxb-hidden"


def test_a_dagster_plus_projects_keys_go_to_its_sandbox(plus, tmp_path, monkeypatch):
    from app.services import designer_loc_service
    from app.services.dagster_plus_client import SECRET_VALUE_QUERY
    from app.services.warehouse_recipe_service import read_env_file

    async def query(org, deployment, token, q, **k):
        return {"secretsOrError": {"secrets": [{**s, "secretValue": "hidden"} for s in plus.secrets] if q == SECRET_VALUE_QUERY else plus.secrets}}
    monkeypatch.setattr(plus_keys, "query", query)
    monkeypatch.setattr(designer_loc_service, "DESIGNER_LOCS_ROOT", tmp_path / "locs")
    plus.project.is_dagster_plus, plus.project.dagster_plus_org, plus.project.dagster_plus_deployment, plus.project.dagster_plus_region = True, "acme", "prod", "us"
    monkeypatch.setattr("app.api.env_vars.project_dagster_plus_token", lambda p: "t")
    plus.secrets = [{**_secret(n), "id": n} for n in ("CRM_KEY", "OPENAI_API_KEY")]
    client, ask = TestClient(app), {"deployment": "prod"}
    said = client.get("/api/v1/env/p/bring-keys", params=ask)
    assert said.status_code == 409 and "isn't set up yet" in said.json()["detail"]
    box = designer_loc_service.get_state(plus.project.id).dir()
    step = box / "src" / box.name / "defs" / "crm"
    step.mkdir(parents=True)
    (box / "pyproject.toml").write_text("", encoding="utf-8")
    (step / "defs.yaml").write_text("type: x.Y\nattributes:\n  api_key_env_var: CRM_KEY\n", encoding="utf-8")
    assert [(k["name"], k["used"]) for k in client.get("/api/v1/env/p/bring-keys", params=ask).json()["keys"]] == [("CRM_KEY", True), ("OPENAI_API_KEY", False)]
    assert client.post("/api/v1/env/p/bring-keys", json={**ask, "names": ["CRM_KEY"]}).json() == {"copied": ["CRM_KEY"]}
    assert read_env_file(box) == {"CRM_KEY": "hidden"} and not (tmp_path / ".gitignore").exists()
