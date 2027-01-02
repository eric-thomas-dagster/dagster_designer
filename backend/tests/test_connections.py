"""A project's shared connections, and looking up real names through them."""
import asyncio
import importlib.util
import json
import sqlite3
import subprocess
import sys
from types import SimpleNamespace

import httpx
import pytest

from app.services import connections


def step(sid, kind, **attributes):
    return SimpleNamespace(id=sid, component_type=f"dagster_community_components.{kind}", attributes=attributes)


@pytest.fixture(autouse=True)
def nothing_kept():
    connections.forget_lists()


@pytest.fixture
def project(monkeypatch, tmp_path):
    for s in connections.SERVICES.values():
        for name in s.env:
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(connections.project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(connections.project_service, "_get_project_python_path", lambda p: sys.executable)

    async def nothing_to_learn(p):
        pass
    monkeypatch.setattr(connections, "learn_default_keys", nothing_to_learn)  # it reads the component library
    return SimpleNamespace(id="p", components=[])


def answers(monkeypatch, reply):
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, json=reply(request))
    real = httpx.AsyncClient
    monkeypatch.setattr(connections.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler)))
    return seen


def look(project, *a, **k):
    return asyncio.run(connections.look_up(project, *a, **k))


def test_a_connection_knows_which_steps_use_it(project):
    project.components = [step("slack", "SlackResourceComponent", resource_key="team_slack"),
                          step("post", "SlackPost", resource_key="team_slack"), step("other", "Summarize", asset_name="team_slack")]
    assert connections.in_project(project) == [
        {"connection": "team_slack", "step": "slack", "component": "SlackResourceComponent", "used_by": ["post"]}]


def test_a_connection_handed_to_a_function_counts_as_used(project):
    project.components = [step("redis", "RedisResourceComponent", resource_key="news_redis"),
                          step("news", "TaskGraphJobComponent", steps=[{"id": "export", "resources": {"store": "news_redis"}}]),
                          step("other", "TaskGraphJobComponent", steps=[{"id": "export", "kwargs": {"store": "news_redis"}}])]
    assert connections.in_project(project)[0]["used_by"] == ["news"]


def test_slack_channels_come_from_the_connections_own_key(project, monkeypatch, tmp_path):
    (tmp_path / ".env").write_text("MY_SLACK=xoxb-real\nSLACK_BOT_TOKEN=xoxb-other\n", encoding="utf-8")
    project.components = [step("slack", "SlackResourceComponent", resource_key="team_slack", token_env_var="MY_SLACK")]

    def reply(request):
        if "private_channel" in request.url.params["types"]:
            return {"ok": False, "error": "missing_scope", "needed": "groups:read"}
        if request.url.params.get("cursor") == "2":
            return {"ok": True, "channels": [{"id": "C2", "name": "sales-emea", "is_member": True}]}
        return {"ok": True, "channels": [{"id": "C1", "name": "general"}], "response_metadata": {"next_cursor": "2"}}
    seen = answers(monkeypatch, reply)
    out = look(project, "slack_channels", search="#sales")
    assert out["values"] == [{"id": "C2", "name": "#sales-emea", "app_is_a_member": True}] and out["connection"] == "team_slack"
    assert {r.headers["authorization"] for r in seen} == {"Bearer xoxb-real"}


def test_slack_people_leave_out_bots_and_who_left(project, monkeypatch, tmp_path):
    (tmp_path / ".env").write_text("MY_SLACK=xoxb-real\n", encoding="utf-8")
    project.components = [step("slack", "SlackResourceComponent", resource_key="team_slack", token_env_var="MY_SLACK")]
    answers(monkeypatch, lambda request: {"ok": True, "members": [
        {"id": "U1", "real_name": "Ann Lee"}, {"id": "U2", "name": "gone", "deleted": True}, {"id": "U3", "name": "robot", "is_bot": True}, {"id": "USLACKBOT", "real_name": "Slackbot"}]})
    assert look(project, "slack_people")["values"] == [{"id": "U1", "name": "Ann Lee"}]


def test_a_big_slack_shows_every_channel_and_the_apps_own_first(project, monkeypatch, tmp_path):
    (tmp_path / ".env").write_text("MY_SLACK=xoxb-real\n", encoding="utf-8")
    project.components = [step("slack", "SlackResourceComponent", resource_key="team_slack", token_env_var="MY_SLACK")]

    def reply(request):
        if request.url.path.endswith("users.conversations"):
            return {"ok": True, "channels": [{"id": "G9", "name": "zz-agent", "is_private": True}]}
        page = int(request.url.params.get("cursor") or 0)  # short pages, as Slack gives them
        return {"ok": True, "channels": [{"id": f"C{page:02d}{i:02d}", "name": f"team-{page:02d}-{i:02d}"} for i in range(20)], "response_metadata": {"next_cursor": str(page + 1) if page < 12 else ""}}
    seen = answers(monkeypatch, reply)
    out = look(project, "slack_channels")
    assert out["found"] == 13 * 20 + 1 and out["values"][0] == {"id": "G9", "name": "#zz-agent", "private": True, "app_is_a_member": True}
    asked = len(seen)
    assert look(project, "slack_channels", search="team-12-19")["values"][0]["id"] == "C1219"
    assert look(project, "slack_channels", search="C1219")["values"][0]["name"] == "#team-12-19"
    assert len(seen) == asked  # a search doesn't read it all again


def test_an_empty_key_is_asked_for_not_guessed(project, tmp_path):
    with pytest.raises(connections.LookupProblem, match="no Slack connection yet"):
        look(project, "slack_channels")
    project.components = [step("slack", "SlackResourceComponent", token_env_var="MY_SLACK")]
    with pytest.raises(connections.LookupProblem, match="MY_SLACK is still empty"):
        look(project, "slack_channels")


def test_the_right_kind_of_connection_is_needed(project):
    project.components = [step("slack", "SlackResourceComponent"), step("a", "PostgresResourceComponent"), step("b", "DuckDBResourceComponent")]
    with pytest.raises(connections.LookupProblem, match="is a Slack connection"):
        look(project, "tables", "slack")
    with pytest.raises(connections.LookupProblem, match="one of: a, b"):
        look(project, "tables")


def test_a_key_is_never_sent_to_another_address(project, monkeypatch, tmp_path):
    (tmp_path / ".env").write_text("GITHUB_TOKEN=ghp_real\n", encoding="utf-8")
    seen = answers(monkeypatch, lambda r: [])
    for base in ("https://evil.example", "https://api.github.com.evil.example"):
        project.components = [step("gh", "GithubResourceComponent", api_base_url=base)]
        with pytest.raises(connections.LookupProblem, match="Only the public service"):
            look(project, "github_repositories")
    assert not seen


def test_secrets_stay_out_of_errors(project, tmp_path):
    (tmp_path / ".env").write_text("DB=postgresql://me:p%40ss-word@nowhere.invalid/x\nPLAIN=hunter2secret\n", encoding="utf-8")
    env = connections._Env(tmp_path)
    env.need("PLAIN")
    assert "hunter2" not in env.hide("login failed for hunter2secret")
    assert env.hide("postgresql://me:p%40ss@h/x") == "postgresql://me:(hidden)@h/x"
    with pytest.raises(connections.LookupProblem) as e:
        look(project, "tables", "DB")
    assert "ss-word" not in str(e.value)


def test_a_sqlite_database(project, tmp_path):
    with sqlite3.connect(tmp_path / "shop.db") as con:
        con.execute("CREATE TABLE orders (id INTEGER, region TEXT)")
    project.components = [step("db", "SQLUrlResourceComponent", connection_url="sqlite:///{{ project_root }}/shop.db")]
    assert look(project, "tables")["values"] == [{"name": "orders"}]
    assert look(project, "columns", inside="orders")["values"] == [{"name": "id", "type": "INTEGER"}, {"name": "region", "type": "TEXT"}]
    project.components[0].attributes["connection_url"] = "sqlite:///missing.db"
    with pytest.raises(connections.LookupProblem, match="no database file"):
        look(project, "tables")
    assert not (tmp_path / "missing.db").exists()


@pytest.mark.skipif(importlib.util.find_spec("duckdb") is None, reason="duckdb isn't installed here")
def test_a_duckdb_database(project, tmp_path):
    subprocess.run([sys.executable, "-c", "import duckdb;c=duckdb.connect('w.duckdb');c.execute('create schema s');"
                    "c.execute('create table s.sales(amount double)');c.execute('create table t(a int)')"], cwd=tmp_path, check=True)
    project.components = [step("db", "DuckDBResourceComponent", database="w.duckdb")]
    assert look(project, "tables")["values"] == [{"name": "t", "schema": "main"}, {"name": "sales", "schema": "s"}]
    assert look(project, "tables", inside="s")["values"] == [{"name": "sales", "schema": "s"}]
    assert look(project, "columns", inside="s.sales")["values"] == [{"name": "amount", "type": "DOUBLE"}]


def test_a_postgres_connection_becomes_an_address_with_its_password_escaped(project, tmp_path):
    (tmp_path / ".env").write_text("PG=a@b/c\n", encoding="utf-8")
    project.components = [step("pg", "PostgresResourceComponent", host="h", database="d", username="u", password_env_var="PG", sslmode="require")]
    _, request = connections._database(project, connections._Env(tmp_path), None)
    assert json.loads(json.dumps(request)) == {"kind": "postgresql", "connect": {
        "username": "u", "password": "a@b/c", "host": "h", "database": "d", "query": {"sslmode": "require"}}}


def test_a_connection_that_doesnt_say_its_name_uses_its_components_own(monkeypatch):
    from app.services import genie_service

    async def manifest():
        return {"components": [{"component_type": "x.SlackResourceComponent", "schema_url": "u"}]}

    async def schema(url):
        return {"attributes": {"resource_key": {"default": "slack_resource"}}}
    monkeypatch.setattr(genie_service, "fetch_manifest", manifest)
    monkeypatch.setattr(genie_service, "_fetch_schema", schema)
    monkeypatch.setattr(connections, "_default_keys", {})
    mine = step("my_slack", "SlackResourceComponent")
    post = step("post", "SlackPostComponent", resource_key="slack_resource")
    p = SimpleNamespace(components=[mine, post])
    asyncio.run(connections.learn_default_keys(p))
    assert [(c["connection"], c["used_by"]) for c in connections.in_project(p)] == [("slack_resource", ["post"])]


@pytest.mark.parametrize("kind, key, host, first", [("mistral_models", "MISTRAL_API_KEY", "api.mistral.ai", "mistral/m1"),
                                                    ("nvidia_models", "NVIDIA_NIM_API_KEY", "integrate.api.nvidia.com", "nvidia_nim/m1"),
                                                    ("xai_models", "XAI_API_KEY", "api.grok.com", "xai/m1")])
def test_mistral_nvidia_and_grok_models_are_named_the_way_steps_need_them(project, monkeypatch, tmp_path, kind, key, host, first):
    (tmp_path / ".env").write_text(f"{key}=k1\n", encoding="utf-8")
    seen = answers(monkeypatch, lambda r: {"data": [{"id": "m1"}]})
    assert first in json.dumps(look(project, kind))
    assert seen[0].url.host == host and seen[0].headers["authorization"] == "Bearer k1"


def test_a_slack_bot_that_only_posts_works(project, monkeypatch, tmp_path):
    from app.api import connections as api
    (tmp_path / ".env").write_text("MY_SLACK=xoxb-real\n", encoding="utf-8")
    project.components = [step("slack", "SlackResourceComponent", resource_key="team_slack", token_env_var="MY_SLACK")]
    monkeypatch.setattr(api, "_project", lambda _: project)
    said = {"ok": False, "error": "missing_scope", "needed": "channels:read,groups:read"}
    answers(monkeypatch, lambda request: said)
    out = asyncio.run(api.test_connection("p", "slack"))
    assert out["ok"] and "type a channel's ID" in out["message"]
    with pytest.raises(connections.MayNotList) as e:
        look(project, "slack_channels")
    assert "bottom of its details" in str(e.value) and "channels:read permission" in str(e.value) and "groups:read" not in str(e.value)
    said["error"] = "token_revoked"
    assert not asyncio.run(api.test_connection("p", "slack"))["ok"]


def test_one_thing_is_not_said_as_many():
    assert connections.counted(1, "tables in a database") == "1 table in a database"
    assert connections.counted(1, "people in Slack") == "1 person in Slack"
    assert connections.counted(1, "columns of a table") == "1 column of a table"
    assert connections.counted(2, "GitHub repositories") == "2 GitHub repositories"


def test_a_live_connection_lists_with_a_key_kept_here(monkeypatch):
    from app.api import connections as api
    asked = []
    here = SimpleNamespace(id="p", is_dagster_plus=True, components=[])

    async def look_up(project, what, **k):
        asked.append(k["connection"])
        return {"values": [{"name": "general"}], "found": 1}
    monkeypatch.setattr(api, "_project", lambda _id: here)
    monkeypatch.setattr(api.connections, "look_up", look_up)
    monkeypatch.setattr(api.connections, "key_here", lambda _p, service: None)
    said = asyncio.run(api.values_to_pick("p", "slack_channels", "team_slack"))
    assert "only on Dagster+" in said["error"] and not asked
    monkeypatch.setattr(api.connections, "key_here", lambda _p, service: service.env[0])
    assert asyncio.run(api.values_to_pick("p", "slack_channels", "team_slack"))["found"] == 1 and asked == ["SLACK_BOT_TOKEN"]
