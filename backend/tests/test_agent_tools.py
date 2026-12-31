"""Registering MCP servers for a project's agents."""
import asyncio
import json
import sys
from types import SimpleNamespace as NS

import pytest

from app.services import agent_tools
from app.services.connections import LookupProblem
from app.services.warehouse_recipe_service import read_env_file

LIB = "dagster_community_components."
MANIFEST = {"components": [
    {"id": "mcp_tool_call", "category": "source", "component_type": LIB + "McpToolCallComponent", "schema_url": "x/mcp_tool_call"},
    {"id": "mcp_server_resource", "name": "MCP Server Resource", "category": "resource", "component_type": LIB + "MCPServerResourceComponent", "produces": ["resource"]},
    {"id": "sentry_mcp_server", "name": "Sentry MCP Server", "category": "ai", "component_type": LIB + "SentryMcpServerComponent", "produces": ["resource"], "summary": "Issues"},
    {"id": "tavily_tool_server", "name": "Tavily Tool Server", "category": "ai", "component_type": LIB + "TavilyToolServerComponent", "produces": ["resource"]},
    {"id": "checkpoint", "name": "Checkpoint", "category": "ai", "component_type": LIB + "CheckpointComponent", "produces": ["asset", "resource"]},
    {"id": "knowledge_search_server", "name": "Knowledge Search Server", "category": "ai", "component_type": LIB + "KnowledgeSearchServerComponent", "produces": ["resource"]},
    {"id": "slack_resource", "name": "Slack Resource", "category": "resource", "component_type": LIB + "SlackResourceComponent", "produces": ["resource"]},
]}


@pytest.fixture(autouse=True)
def library(monkeypatch):
    from app.services import genie_service

    async def manifest():
        return MANIFEST

    async def schema(url, client=None):
        if url.endswith("field_index.json"):
            return {"components": {"tavily_tool_server": ["mcp_server_resource_key"], "checkpoint": ["mcp_server_resource_key"], "knowledge_search_server": ["mcp_server_resource_key"]}}
        return {"attributes": {"server_resource_key": {"x-dagster-resource-type": ["MCPServerResource", "SentryMcpServer"]}}}
    monkeypatch.setattr(genie_service, "fetch_manifest", manifest)
    monkeypatch.setattr(genie_service, "_fetch_schema", schema)


def step(id, kind, **attributes):
    return NS(id=id, component_type=LIB + kind, attributes=attributes)


def test_what_the_library_marks_as_a_server_is_offered(monkeypatch):
    async def pypi(latest):
        return {"latest": latest}

    monkeypatch.setattr(agent_tools.library_versions, "pypi_info", lambda: pypi("0.10.310"))
    assert "gmail_sign_in" not in {o["id"] for o in asyncio.run(agent_tools.offered())}  # its sign-in came one version later
    monkeypatch.setattr(agent_tools.library_versions, "pypi_info", lambda: pypi("0.10.311"))
    offered = {o["id"]: o["name"] for o in asyncio.run(agent_tools.offered())}
    assert offered["sentry_mcp_server"] == "Sentry" and offered["tavily_tool_server"] == "Tavily"
    assert set(offered) == {*agent_tools.FORMS, "sentry_mcp_server", "tavily_tool_server"}


def test_registered_servers_and_who_uses_them():
    project = NS(id="p", components=[
        step("wiki", "MCPServerResourceComponent", resource_key="wiki", url="https://wiki.test/mcp"),
        step("search", "TavilyToolServerComponent", resource_key="search_tools", mcp_server_resource_key="search"),
        step("docs_lookup", "KnowledgeSearchServerComponent", resource_key="d", mcp_server_resource_key="docs_lookup"),
        step("slack", "SlackResourceComponent", resource_key="slack"),
        step("agent", "AgenticPipelineComponent", steps=[{"mcp_servers": [{"server_resource_key": "search"}]}]),
    ])
    rows = asyncio.run(agent_tools.in_project(project))
    assert [(r["name"], r["form"], r["used_by"]) for r in rows] == [("wiki", "web_server", []), ("search", "tavily_tool_server", ["agent"])]


def test_a_key_goes_into_env_and_only_its_name_into_the_settings(tmp_path):
    made = agent_tools.settings_from("web_server", {"url": "https://wiki.test/mcp", "key": "abc"}, "wiki", tmp_path)
    assert made == {"resource_key": "wiki", "name": "wiki", "type": "http", "url": "https://wiki.test/mcp", "headers_env": {"Authorization": "WIKI_KEY"}}
    assert read_env_file(tmp_path)["WIKI_KEY"] == "Bearer abc"
    # changed later, without typing the key again; other settings stay
    again = agent_tools.settings_from("web_server", {"url": "https://new.test/mcp"}, "wiki", tmp_path, {**made, "inspection_asset_name": "x"})
    assert again["headers_env"] == made["headers_env"] and again["url"] == "https://new.test/mcp" and again["inspection_asset_name"] == "x"
    # another header takes the key as it is
    agent_tools.settings_from("web_server", {"url": "https://b.test", "key": "k1", "header": "X-Key"}, "b", tmp_path)
    assert read_env_file(tmp_path)["B_KEY"] == "k1"


def test_a_program_and_its_key(tmp_path):
    made = agent_tools.settings_from("program_server", {"command": r'"C:\Program Files\x.exe" -y some-package', "key_name": "API_TOKEN", "key": "s"}, "x", tmp_path)
    assert made["command"] == [r"C:\Program Files\x.exe", "-y", "some-package"] and made["type"] == "stdio"
    assert made["env"] == {"API_TOKEN": "{{ env.API_TOKEN }}"}
    shown, has_key = agent_tools.values_of("program_server", made, read_env_file(tmp_path))
    assert shown["key_name"] == "API_TOKEN" and has_key and "s" not in shown.values()
    assert agent_tools.settings_from("program_server", {**shown, "key": ""}, "x", tmp_path, made) == made


def test_a_key_that_is_here_already_is_used_by_its_name(tmp_path):
    (tmp_path / ".env").write_text("WIKI_KEY='Bearer abc'\nRAW=abc\n")
    named = lambda name, form="web_server", **more: agent_tools.settings_from(form, {"url": "https://wiki.test/mcp", "command": "x", "key": {"variable": name}, **more}, "wiki", tmp_path)
    assert named("WIKI_KEY")["headers_env"] == {"Authorization": "WIKI_KEY"}
    assert named("RAW", header="X-Key")["headers_env"] == {"X-Key": "RAW"}
    assert named("RAW", "program_server", key_name="API_TOKEN")["env"] == {"API_TOKEN": "{{ env.RAW }}"}
    assert read_env_file(tmp_path) == {"WIKI_KEY": "Bearer abc", "RAW": "abc"}
    # one that has to be sent another way is written next to it, never over it
    (tmp_path / ".env").write_text("WIKI_KEY=abc\n")
    assert named("WIKI_KEY")["headers_env"] == {"Authorization": "WIKI_KEY_2"}
    assert read_env_file(tmp_path) == {"WIKI_KEY": "abc", "WIKI_KEY_2": "Bearer abc"}
    with pytest.raises(LookupProblem, match="GONE isn't saved"):
        named("GONE")


@pytest.mark.parametrize("form,values", [
    ("web_server", {"url": "wiki"}), ("program_server", {"command": ""}), ("program_server", {"command": 'a "b'}),
    ("program_server", {"command": "x", "key": "s"}), ("program_server", {"command": "x", "key_name": "A"}), ("github_server", {}),
])
def test_what_is_missing_is_said(tmp_path, form, values):
    with pytest.raises(LookupProblem):
        agent_tools.settings_from(form, values, "x", tmp_path)


def test_a_server_that_names_itself_gets_both_names(tmp_path):
    schema = {"attributes": {"resource_key": {"type": "string"}, "mcp_server_resource_key": {"type": "string"}}}
    made = agent_tools.library_settings(schema, "Tavily", {}, "search", tmp_path, None)
    assert made == {"resource_key": "search_tools", "mcp_server_resource_key": "search"}


def test_the_tools_are_asked_for_once(tmp_path, monkeypatch):
    asked = []
    monkeypatch.setattr(agent_tools, "_ask", lambda *a: asked.append(a) or {"name": "wiki", "tools": []})
    monkeypatch.setattr(agent_tools, "_known", {})
    wiki, project = step("wiki", "MCPServerResourceComponent", resource_key="wiki"), NS(id="p")
    ask = lambda **kw: asyncio.run(agent_tools.tools_of(project, wiki, sys.executable, tmp_path, **kw))  # noqa: E731
    ask(), ask()
    assert len(asked) == 1
    ask(fresh=True)
    wiki.attributes["url"] = "https://other.test"
    ask()
    assert len(asked) == 3


def test_a_server_is_told_where_the_projects_connections_are(tmp_path, monkeypatch):
    asked = []
    monkeypatch.setattr(agent_tools, "_ask", lambda python, folder, request: asked.append(request["defs"]) or {"error": "x"})
    tables = step("tables", "ContextSqlToolServerComponent", resource_key="t", mcp_server_resource_key="tables", sql_resource_key="shop")
    ask = lambda: asyncio.run(agent_tools.tools_of(NS(id="p2"), tables, sys.executable, tmp_path))  # noqa: E731
    ask()
    (tmp_path / "shop" / "defs").mkdir(parents=True)
    ask()
    (tmp_path / "src" / "shop" / "defs").mkdir(parents=True)
    ask()
    assert asked == [str(tmp_path), str(tmp_path / "shop" / "defs"), str(tmp_path / "src" / "shop" / "defs")]


def test_the_lister_explains_what_went_wrong():
    sys.path.insert(0, str(agent_tools.SCRIPT.parent))
    import list_agent_tools as lister
    assert lister.missing_keys({"headers_env": {"Authorization": "SURELY_NOT_SET_1"}}) == ["SURELY_NOT_SET_1"]
    assert "isn't on this computer" in lister.reason(ExceptionGroup("g", [FileNotFoundError("npx")]))
    assert "in time" in lister.reason(TimeoutError())
    assert lister.turned_away({"type": "stdio"}) is False
    assert json.dumps(lister.reason(ValueError("x"))) == '"ValueError: x"'


def test_a_server_with_a_login_needs_one_that_worked_for_its_address(monkeypatch):
    from app.services import server_sign_in
    url = "https://mcp.linear.app/mcp"
    monkeypatch.setattr(server_sign_in, "_jobs", {"j1": {"id": "j1", "url": url, "state": "done", "tools": ["find", "make"]}})
    with pytest.raises(LookupProblem, match="Sign in first"):
        agent_tools.signed_in_settings("other_sign_in", {"url": url}, "linear", None)
    with pytest.raises(LookupProblem, match="Sign in first"):
        agent_tools.signed_in_settings("other_sign_in", {"url": "https://other.example/mcp"}, "linear", "j1")
    made = agent_tools.signed_in_settings("other_sign_in", {"url": url}, "linear", "j1")
    fewer = agent_tools.signed_in_settings("other_sign_in", {"url": url, "tools": ["find", "gone"]}, "linear", "j1")
    assert fewer["allow"] == ["find"]
    # Later: only what was allowed is known, unless the sign-in kept the whole list.
    more = {"url": url, "tools": ["find", "make"]}
    assert agent_tools.signed_in_settings("other_sign_in", more, "linear", None, fewer)["allow"] == ["find"]
    monkeypatch.setattr(server_sign_in, "tools_of", lambda folder: ["find", "make"])
    assert agent_tools.signed_in_settings("other_sign_in", more, "linear", None, fewer)["allow"] == ["find", "make"]
    assert agent_tools.signed_in_settings("other_sign_in", {"url": url}, "linear", None, fewer)["allow"] == ["find"]
    with pytest.raises(LookupProblem, match="at least one"):
        agent_tools.signed_in_settings("other_sign_in", {"url": url, "tools": []}, "linear", "j1")
    assert made == {"resource_key": "linear", "url": url, "oauth_dir": "~/.dagster-designer/sign-ins/j1", "allow": ["find", "make"]}
    assert agent_tools.signed_in_settings("other_sign_in", {"url": url, "instructions": "Be brief"}, "linear", None, made) == made | {"instructions": "Be brief"}
    with pytest.raises(LookupProblem, match="Sign in first"):
        agent_tools.signed_in_settings("other_sign_in", {"url": "https://other.example/mcp"}, "linear", None, made)


def _sign_in(tmp_path, monkeypatch, script, prepare=lambda: None):
    import time
    from app.services import server_sign_in
    (tmp_path / "s.py").write_text(script, encoding="utf-8")
    monkeypatch.setattr(server_sign_in, "SCRIPT", tmp_path / "s.py")
    job = server_sign_in.start(sys.executable, tmp_path, "https://x.example/mcp", prepare)
    for _ in range(200):
        now = server_sign_in.status(job)
        if now["state"] in ("done", "error"):
            return now
        time.sleep(0.05)
    raise AssertionError(now)


def test_a_sign_in_reports_its_page_and_how_it_went(tmp_path, monkeypatch):
    said = "print('@@LINK \"https://x.example/authorize\"', flush=True)\nprint('@@SIGNED true', flush=True)\n"
    now = _sign_in(tmp_path, monkeypatch, said + "print('@@DONE {\"tools\": [\"find\"]}', flush=True)")
    assert now == {"state": "done", "link": "https://x.example/authorize", "signed": True, "error": None, "tools": ["find"]}
    assert _sign_in(tmp_path, monkeypatch, "print('@@DONE {\"error\": \"No.\"}', flush=True)")["error"] == "No."
    assert "stopped" in _sign_in(tmp_path, monkeypatch, "pass")["error"]
    assert _sign_in(tmp_path, monkeypatch, "pass", lambda: "No internet.")["error"] == "No internet."


def test_the_steps_that_can_use_a_connection(monkeypatch):
    from app.services import connections, genie_service

    async def index(url, client=None):
        login = {"field": "resource_key", "types": ["ServiceLoginResource"]}
        return {"connections": {"mcp_tool_call": [login | {"service": "PayPal"}],
                                "checkpoint": [{"field": "slack", "types": ["SlackResource"]}], "slack_resource": [{"field": "x", "types": ["SlackResource"]}]}}
    monkeypatch.setattr(genie_service, "_fetch_schema", index)
    ids = lambda c: [(s["id"], s["field"]) for s in asyncio.run(connections.steps_for(c))]  # noqa: E731
    assert ids(step("p", "ServiceLoginResourceComponent", service="PayPal")) == [("mcp_tool_call", "resource_key")]
    assert ids(step("p", "ServiceLoginResourceComponent", service="Stripe")) == []
    assert ids(step("s", "SlackResourceComponent")) == [("checkpoint", "slack")]


def test_higgsfield_is_a_known_address_of_the_general_server(monkeypatch):
    from app.services import server_sign_in
    url = agent_tools.FORMS["higgsfield_sign_in"]["sign_in"]
    monkeypatch.setattr(server_sign_in, "_jobs", {"j1": {"id": "j1", "url": url, "state": "done", "tools": ["make_video"]}})
    made = agent_tools.signed_in_settings("higgsfield_sign_in", {}, "studio", "j1")
    assert made == {"resource_key": "studio", "url": url, "oauth_dir": "~/.dagster-designer/sign-ins/j1", "allow": ["make_video"]}
    assert agent_tools._sign_in_of("hosted_mcp_server", url) == "higgsfield_sign_in"
    assert agent_tools._sign_in_of("hosted_mcp_server", "https://mcp.linear.app/mcp") == "other_sign_in"
    assert agent_tools._sign_in_of("notion_mcp_server", None) == "notion_sign_in"
    assert agent_tools._sign_in_of("tavily_tool_server", None) is None


def test_the_general_server_is_told_apart_by_its_name_and_where_it_runs():
    names = {o["id"]: o for o in asyncio.run(agent_tools.offered())}

    def words(kind="MCPServerResourceComponent", **a):
        return asyncio.run(agent_tools.words_for(step("s", kind, **a), names))
    assert words(resource_key="status_page", command=["C:\\p\\python.exe", "tools/care_tools.py", "status_page"]) == {
        "service": "Status page", "about": "A program on this computer: care_tools.py"}
    assert words(resource_key="wiki", url="https://wiki.test/mcp") == {"service": "Wiki", "about": "On the web, at wiki.test"}
    assert words(resource_key="wiki", url="https://wiki.test/mcp", instructions="Only read. Never write.")["about"] == "Only read."
    assert words(resource_key="gh", url=agent_tools.FORMS["github_server"]["url"])["service"] == "GitHub"
    assert words("SentryMcpServerComponent", resource_key="errors") == {"service": "Sentry", "about": "Issues"}


def test_a_copied_server_brings_its_program(tmp_path):
    there, here = tmp_path / "there", tmp_path / "here"
    for f in (there / "tools", there / ".venv", here / ".venv"):
        f.mkdir(parents=True)
    (there / "tools" / "care.py").write_text("x = 1", encoding="utf-8")
    for p in (there, here):
        (p / ".venv" / "python.exe").write_text(p.name, encoding="utf-8")
    settings = {"command": [str(there / ".venv" / "python.exe"), "tools/care.py", "billing"], "type": "stdio"}
    made = agent_tools.bring_files(settings, there, here)
    assert made["command"] == [str(here.resolve() / ".venv" / "python.exe"), "tools/care.py", "billing"]
    assert (here / "tools" / "care.py").read_text(encoding="utf-8") == "x = 1"
    (here / "tools" / "care.py").write_text("mine", encoding="utf-8")
    with pytest.raises(LookupProblem, match="different tools/care.py"):
        agent_tools.bring_files(settings, there, here)
    assert (here / "tools" / "care.py").read_text(encoding="utf-8") == "mine"
    assert agent_tools.bring_files({"command": ["npx", "../secret", "-y"]}, there, here)["command"] == ["npx", "../secret", "-y"]


def test_context_sql_asks_in_plain_words_and_only_for_the_chosen_database(tmp_path):
    from app.services import connection_form
    only = {"x-dagster-visible-when": {"field": "warehouse", "values": ["postgresql"]}}
    schema = {"component_type": LIB + "ContextSqlToolServerComponent", "attributes": {
        "resource_key": {"type": "string"}, "mcp_server_resource_key": {"type": "string"}, "sql_resource_key": {"type": "string"},
        "duckdb_path": {"type": "string"}, "context_local_dir": {"type": "string"}, "context_repo": {"type": "string"},
        "warehouse": {"type": "string", "enum": ["postgresql", "snowflake"]},
        "postgresql_host_env_var": {"type": "string", "description": "warehouse='postgresql': env var holding the host.", **only},
        "postgresql_password_env_var": {"type": "string", "description": "warehouse='postgresql': env var holding the password.", **only}}}
    fields = {f["name"]: f for f in connection_form.fields(agent_tools.form_schema(schema))}
    assert "sql_resource_key" not in fields and fields["duckdb_path"]["path"] and fields["context_local_dir"]["folder"]
    assert fields["postgresql_host_env_var"]["help"] == "Host." and fields["postgresql_host_env_var"]["open"]
    assert not fields["postgresql_password_env_var"]["open"]
    with pytest.raises(LookupProblem, match="where the data is"):
        agent_tools.library_settings(schema, "context_sql", {"context_local_dir": "ctx"}, "sql", tmp_path, None)
    made = agent_tools.library_settings(schema, "context_sql", {"context_local_dir": "ctx", "duckdb_path": "shop.duckdb"}, "sql", tmp_path, None)
    assert made["duckdb_path"] == "shop.duckdb" and made["mcp_server_resource_key"] == "sql"
