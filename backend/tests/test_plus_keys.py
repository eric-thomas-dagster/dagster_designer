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
