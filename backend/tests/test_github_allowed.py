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
