"""Setting up a connection: where its key comes from, whether it can be tried straight away, and picking real values from it."""
import asyncio
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import pytest

from app.api import connections as api
from app.services import connections, key_help


def test_the_slack_link_makes_an_app_with_the_permissions_the_steps_need():
    link = parse_qs(urlparse(key_help.where("slack_resource")["url"]).query)
    app = json.loads(link["manifest_json"][0])
    assert link["new_app"] == ["1"] and len(app["display_information"]["description"]) <= 140
    assert {"chat:write", "channels:read", "channels:history", "groups:history", "reactions:read", "files:write"} <= set(app["oauth_config"]["scopes"]["bot"])
    assert app["features"]["bot_user"]["display_name"]


def test_every_link_is_secure_and_says_what_to_do():
    for name in key_help._WHERE:
        found = key_help.where(name)
        assert found["url"].startswith("https://") and found["label"] and found["steps"]
    assert key_help.where("ftp_resource") is None


@pytest.mark.parametrize("kind,settings,ready", [
    ("SlackResourceComponent", {"token_env_var": "SLACK_TOKEN"}, True),
    ("SlackResourceComponent", {"webhook_url_env_var": "HOOK"}, False),
    ("PostgresResourceComponent", {}, True), ("StripeResourceComponent", {"api_key_env_var": "SLACK_TOKEN"}, False)])
def test_its_tried_only_when_there_is_something_to_try(tmp_path, monkeypatch, kind, settings, ready):
    monkeypatch.delenv("SLACK_BOT_TOKEN", raising=False)
    (tmp_path / ".env").write_text("SLACK_TOKEN=x\n", encoding="utf-8")
    assert connections.ready_to_test(SimpleNamespace(id="s", component_type=f"p.{kind}", attributes=settings), settings, tmp_path) is ready


def test_a_list_that_cant_be_had_says_why_instead_of_failing(monkeypatch):
    async def no(*_a, **_k):
        raise connections.LookupProblem("Slack didn't accept this key.")
    monkeypatch.setattr(api, "_project", lambda _: None)
    monkeypatch.setattr(connections, "look_up", no)
    assert asyncio.run(api.values_to_pick("p", "slack_channels", "slack")) == {"values": [], "found": 0, "error": "Slack didn't accept this key."}
