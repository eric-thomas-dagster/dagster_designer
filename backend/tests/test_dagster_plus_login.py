"""Browser sign-in to Dagster+: the loopback callback the Dagster+ /cli-auth page posts to, and the endpoints around it."""
import json
import os
import time
import urllib.error
import urllib.request
from urllib import parse

import pytest
from fastapi.testclient import TestClient

from app.api import dagster_plus_auth
from app.main import app
from app.services import dagster_plus_login
from app.services.dagster_plus_login import DagsterPlusLoginManager, auth_url

FAKE_TOKEN = "user:not-a-real-token-0000"


def _port_and_nonce(url: str) -> tuple[int, str]:
    nxt = parse.unquote(parse.parse_qs(parse.urlparse(url).query)["next"][0])  # /cli-auth/<nonce>?port=<port>
    path, _, query = nxt.partition("?")
    return int(parse.parse_qs(query)["port"][0]), path.rsplit("/", 1)[1]


def _post(port: int, body: dict, path: str = "/callback") -> tuple[int, dict]:
    req = urllib.request.Request(
        f"http://localhost:{port}{path}", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def _wait(manager, attempt_id, status="done"):
    for _ in range(50):
        if manager.get(attempt_id).status == status:
            return
        time.sleep(0.05)
    raise AssertionError(f"never reached {status}: {manager.get(attempt_id).status}")


def test_auth_url_matches_the_dagster_cli():
    assert auth_url("ABC123", 4567, "us") == "https://dagster.cloud?next=/cli-auth/ABC123%3Fport%3D4567"
    assert auth_url("ABC123", 4567, "eu").startswith("https://eu.dagster.cloud?next=")


def test_callback_rejects_a_wrong_nonce_then_accepts_the_right_one():
    manager = DagsterPlusLoginManager()
    attempt = manager.start("us")
    port, nonce = _port_and_nonce(attempt.url)
    assert _post(port, {"nonce": "WRONG", "organization": "acme", "token": FAKE_TOKEN})[0] == 400
    assert _post(port, {"nonce": nonce, "organization": "acme"})[0] == 400
    assert _post(port, {"nonce": nonce, "organization": "acme", "token": FAKE_TOKEN}, path="/other")[0] == 404
    assert manager.get(attempt.id).status == "pending"
    assert _post(port, {"nonce": nonce, "organization": "acme", "token": FAKE_TOKEN}) == (200, {"ok": True})
    _wait(manager, attempt.id)
    claimed = manager.claim(attempt.id)
    assert claimed.organization == "acme" and claimed.token == FAKE_TOKEN
    assert manager.claim(attempt.id) is None  # only once
    assert FAKE_TOKEN not in repr(claimed)


@pytest.fixture
def isolated_env(tmp_path, monkeypatch):
    monkeypatch.setattr(dagster_plus_auth, "_env_path", lambda: tmp_path / ".env")
    monkeypatch.setattr(dagster_plus_login, "login_manager", DagsterPlusLoginManager())
    monkeypatch.setattr(dagster_plus_auth, "login_manager", dagster_plus_login.login_manager)
    for name in (dagster_plus_auth.TOKEN_ENV, dagster_plus_auth.ORG_ENV, dagster_plus_auth.REGION_ENV):
        monkeypatch.delenv(name, raising=False)
    return tmp_path / ".env"


def test_sign_in_finish_session_and_sign_out(isolated_env):
    client = TestClient(app)
    assert client.get("/api/v1/dagster-plus/auth/session").json()["signed_in"] is False

    start = client.post("/api/v1/dagster-plus/auth/start", json={"region": "eu"}).json()
    assert start["url"].startswith("https://eu.dagster.cloud?next=")
    port, nonce = _port_and_nonce(start["url"])
    assert client.post(f"/api/v1/dagster-plus/auth/login/{start['login_id']}/finish", json={}).status_code == 409
    assert _post(port, {"nonce": nonce, "organization": "acme", "token": FAKE_TOKEN})[0] == 200
    _wait(dagster_plus_login.login_manager, start["login_id"])
    assert client.get(f"/api/v1/dagster-plus/auth/login/{start['login_id']}").json()["status"] == "done"

    # Desktop flow: the keychain takes the token, so it is not written to .env.
    done = client.post(f"/api/v1/dagster-plus/auth/login/{start['login_id']}/finish", json={"persist": False}).json()
    assert done == {"organization": "acme", "region": "eu", "token": FAKE_TOKEN}
    env_text = isolated_env.read_text()
    assert "acme" in env_text and FAKE_TOKEN not in env_text
    session = client.get("/api/v1/dagster-plus/auth/session").json()
    assert session["signed_in"] and session["organization"] == "acme" and session["region"] == "eu"
    assert FAKE_TOKEN not in json.dumps(session)

    # Web fallback: no keychain, so save it to .env.
    assert client.post("/api/v1/dagster-plus/auth/persist").status_code == 200
    assert FAKE_TOKEN in isolated_env.read_text()

    client.post("/api/v1/dagster-plus/auth/logout")
    assert client.get("/api/v1/dagster-plus/auth/session").json()["signed_in"] is False
    assert FAKE_TOKEN not in isolated_env.read_text() and "acme" not in isolated_env.read_text()
    assert os.environ.get(dagster_plus_auth.TOKEN_ENV) is None


def test_reuse_dg_sign_in(isolated_env, monkeypatch):
    client = TestClient(app)
    monkeypatch.setattr(dagster_plus_auth, "_cli_config", lambda: None)
    assert client.get("/api/v1/dagster-plus/auth/cli").json() == {"available": False, "organization": None, "region": None}
    assert client.post("/api/v1/dagster-plus/auth/cli/use", json={"persist": False}).status_code == 404

    monkeypatch.setattr(dagster_plus_auth, "_cli_config", lambda: ("acme", "eu", "user:secret"))
    status = client.get("/api/v1/dagster-plus/auth/cli").json()
    assert status == {"available": True, "organization": "acme", "region": "eu"}
    assert "secret" not in json.dumps(status)
    r = client.post("/api/v1/dagster-plus/auth/cli/use", json={"persist": False}).json()
    assert (r["organization"], r["region"], r["token"]) == ("acme", "eu", "user:secret")
    s = client.get("/api/v1/dagster-plus/auth/session").json()
    assert (s["signed_in"], s["organization"], s["region"]) == (True, "acme", "eu")
