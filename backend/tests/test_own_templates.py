"""Templates people make from their own steps: kept on this computer, and never with a password in them."""
import json

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.main import app

TEMPLATE = {"title": "Shop numbers", "name": "shop_numbers", "names": ["post"], "own": True, "id": "", "category": "x", "form": [],
            "steps": [{"id": "post", "component": "slack_message_send", "makes": ["post"], "settings": {"asset_name": "post", "api_key": "sk-1234", "api_key_env_var": "SLACK_KEY",
                                                                                                         "upstream_asset_key": "note", "url": "postgres://me:hunter2@host/db"}}]}


@pytest.fixture
def web(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    return TestClient(app)


def test_one_is_kept_without_its_passwords_and_can_be_deleted(web, tmp_path):
    said = web.post("/api/v1/own-templates", json=TEMPLATE).json()
    assert said["left_out"] == ["post.api_key", "post.url"]
    kept = next((tmp_path / "own_templates").glob("*.json"))
    assert "sk-1234" not in kept.read_text(encoding="utf-8") and "hunter2" not in kept.read_text(encoding="utf-8")
    one = web.get("/api/v1/own-templates").json()["templates"][0]
    assert one == said["template"] and one["own"] and one["category"] == "Yours"
    assert one["steps"][0]["settings"] == {"asset_name": "post", "api_key_env_var": "SLACK_KEY", "upstream_asset_key": "note"}
    assert [f["setting"] for p in one["form"] for f in p["fields"]] == ["post.api_key", "post.url"]
    assert web.delete("/api/v1/own-templates/..%2Fsecret").status_code == 404
    assert web.delete(f"/api/v1/own-templates/{one['id']}").status_code == 200
    assert web.get("/api/v1/own-templates").json() == {"templates": []}


@pytest.mark.parametrize("change", [{"steps": []}, {"title": ""}, {"name": "../x"}, {"form": [{"title": "A"}]}, {"steps": [{"id": "a", "component": "os.system", "settings": {}}]}])
def test_a_file_that_is_no_template_is_refused(web, change):
    assert web.post("/api/v1/own-templates", json={**TEMPLATE, **change}).status_code == 422


def test_a_damaged_one_does_not_hide_the_others(web, tmp_path):
    web.post("/api/v1/own-templates", json=TEMPLATE)
    (tmp_path / "own_templates" / ("0" * 32 + ".json")).write_text(json.dumps([1]), encoding="utf-8")
    assert len(web.get("/api/v1/own-templates").json()["templates"]) == 1
