"""Sign in with GitHub: device flow, silent renewal of GitHub App tokens, and keeping the sign-in on settings saves."""

import time

import pytest

from app.services import github_auth_service as gh
from app.services import promotion_config as pc


@pytest.fixture(autouse=True)
def tmp_config(tmp_path, monkeypatch):
    monkeypatch.setattr(pc, "CONFIG_PATH", tmp_path / "promotion.json")
    monkeypatch.delenv("DAGSTER_DESIGNER_GITHUB_TOKEN", raising=False)
    monkeypatch.setenv("DAGSTER_DESIGNER_GITHUB_CLIENT_ID", "Iv1.test")
    gh._flows.clear()
    monkeypatch.setattr(gh, "_login_for", lambda token: "octocat")


def fake_github(monkeypatch, responses):
    """responses: list of dicts returned by successive form POSTs; records what was sent."""
    sent = []

    def post(url, data):
        sent.append((url, data))
        return responses.pop(0)

    monkeypatch.setattr(gh, "_post_form", post)
    return sent


def test_device_flow_github_app(monkeypatch):
    sent = fake_github(monkeypatch, [
        {"device_code": "dc", "user_code": "WDJB-MJHT", "verification_uri": "https://github.com/login/device", "interval": 5, "expires_in": 900},
        {"error": "authorization_pending"},
        {"error": "slow_down", "interval": 10},
        {"access_token": "ghu_abc", "refresh_token": "ghr_xyz", "expires_in": 28800},
    ])
    start = gh.start_device_flow()
    assert start["user_code"] == "WDJB-MJHT"
    assert sent[0][1] == {"client_id": "Iv1.test", "scope": "repo"}
    assert gh.poll_device_flow(start["flow_id"])["status"] == "pending"
    assert gh.poll_device_flow(start["flow_id"]) == {"status": "pending", "interval": 10}
    done = gh.poll_device_flow(start["flow_id"])
    assert done == {"status": "done", "login": "octocat", "source": "github_app"}
    cfg = pc.load()
    assert cfg.github_token == "ghu_abc" and cfg.github_refresh_token == "ghr_xyz"
    assert cfg.github_token_expires_at > time.time() + 28000
    assert pc.get_github_token() == "ghu_abc"


def test_device_flow_oauth_app_and_denied(monkeypatch):
    fake_github(monkeypatch, [
        {"device_code": "dc", "user_code": "A", "interval": 5, "expires_in": 900},
        {"access_token": "gho_abc", "scope": "repo"},
        {"device_code": "dc2", "user_code": "B", "interval": 5, "expires_in": 900},
        {"error": "access_denied"},
    ])
    f = gh.start_device_flow()
    assert gh.poll_device_flow(f["flow_id"])["source"] == "oauth_app"
    assert pc.load().github_token_expires_at == 0
    f2 = gh.start_device_flow()
    assert gh.poll_device_flow(f2["flow_id"])["status"] == "denied"
    assert gh.poll_device_flow(f2["flow_id"])["status"] == "expired"  # flow is gone after it ends


def test_no_client_id_is_a_clear_error(monkeypatch):
    monkeypatch.delenv("DAGSTER_DESIGNER_GITHUB_CLIENT_ID")
    monkeypatch.setattr(pc, "BUILTIN_GITHUB_CLIENT_ID", "")
    assert gh.status()["device_flow_available"] is False
    with pytest.raises(RuntimeError, match="Client ID"):
        gh.start_device_flow()


def test_expiring_github_app_token_is_renewed(monkeypatch):
    pc.save(pc.PromotionConfig(github_token="ghu_old", github_token_source="github_app", github_login="octocat",
                               github_refresh_token="ghr_old", github_token_expires_at=time.time() + 60))
    sent = fake_github(monkeypatch, [{"access_token": "ghu_new", "refresh_token": "ghr_new", "expires_in": 28800}])
    assert pc.get_github_token() == "ghu_new"
    assert sent[0][1] == {"client_id": "Iv1.test", "grant_type": "refresh_token", "refresh_token": "ghr_old"}
    cfg = pc.load()
    assert cfg.github_refresh_token == "ghr_new" and cfg.github_login == "octocat"
    # Fresh token: no further refresh.
    assert pc.get_github_token() == "ghu_new"


def test_refused_refresh_keeps_old_token(monkeypatch):
    pc.save(pc.PromotionConfig(github_token="ghu_old", github_refresh_token="ghr_old", github_token_expires_at=time.time() - 10))
    fake_github(monkeypatch, [{"error": "bad_refresh_token"}])
    assert pc.get_github_token() == "ghu_old"


def test_saving_settings_keeps_the_sign_in():
    import asyncio
    from app.api import promotion as api

    pc.save(pc.PromotionConfig(github_token="ghu_abc", github_token_source="github_app", github_login="octocat",
                               github_refresh_token="ghr_xyz", github_token_expires_at=time.time() + 9999))
    mapping = pc.RepoMapping(org="acme", location="loc", owner_repo="acme/data", defs_subdir="src/defs")
    asyncio.run(api.save_config(api.SaveConfigBody(github_token="", mappings=[mapping])))
    cfg = pc.load()
    assert cfg.github_refresh_token == "ghr_xyz" and cfg.mappings[0].owner_repo == "acme/data"
    # Pasting a token replaces the sign-in.
    asyncio.run(api.save_config(api.SaveConfigBody(github_token="github_pat_x", mappings=[mapping], github_client_id="Iv1.mine")))
    cfg = pc.load()
    assert (cfg.github_token, cfg.github_token_source, cfg.github_refresh_token, cfg.github_client_id) == ("github_pat_x", "pasted", "", "Iv1.mine")
