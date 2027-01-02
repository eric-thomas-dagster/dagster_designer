"""After signing in with GitHub, whether Designer's app may open any repository yet."""
from types import SimpleNamespace

from app.services import github_auth_service as auth, promotion_config


def test_only_the_app_sign_in_can_miss_its_repositories(monkeypatch):
    signed = SimpleNamespace(github_token_source="github_app", github_client_id="", github_token="x")
    monkeypatch.setattr(promotion_config, "load", lambda: signed)
    monkeypatch.setattr(promotion_config, "get_github_token", lambda: "x")
    monkeypatch.delenv("DAGSTER_DESIGNER_GITHUB_CLIENT_ID", raising=False)
    said = SimpleNamespace(status_code=200, json=lambda: {"total_count": 0})
    monkeypatch.setattr(auth.httpx, "get", lambda *a, **k: said)
    assert auth.allowed() == {"missing": True, "url": promotion_config.ALLOW_URL}
    said.json = lambda: {"total_count": 2}
    assert not auth.allowed()["missing"]
    said.status_code = 500
    assert not auth.allowed()["missing"]
    signed.github_token_source = "gh_cli"
    monkeypatch.setattr(auth.httpx, "get", lambda *a, **k: 1 / 0)
    assert not auth.allowed()["missing"]


def test_a_sign_in_from_the_github_cli_is_asked_for_again(monkeypatch):
    signed = SimpleNamespace(github_token_source="gh_cli", github_login="ann", github_token="old", github_refresh_token="", github_token_expires_at=0)
    monkeypatch.setattr(promotion_config, "load", lambda: signed)
    monkeypatch.setattr(auth.shutil, "which", lambda _: "gh")
    monkeypatch.setattr(auth, "_from_gh", {})
    asked = []
    said = SimpleNamespace(returncode=0, stdout="new\n")
    monkeypatch.setattr(auth.subprocess, "run", lambda command, **_: asked.append(command) or said)
    assert promotion_config.get_github_token() == "new" == promotion_config.get_github_token()
    assert len(asked) == 1 and asked[0][-2:] == ["--user", "ann"]  # the account chosen here, whichever the CLI uses now
    auth._from_gh.clear()
    said.returncode = 1
    assert promotion_config.get_github_token() == "old"
