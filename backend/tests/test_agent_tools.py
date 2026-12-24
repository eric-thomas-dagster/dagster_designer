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


def test_what_the_library_marks_as_a_server_is_offered():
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


def test_the_lister_explains_what_went_wrong():
    sys.path.insert(0, str(agent_tools.SCRIPT.parent))
    import list_agent_tools as lister
    assert lister.missing_keys({"headers_env": {"Authorization": "SURELY_NOT_SET_1"}}) == ["SURELY_NOT_SET_1"]
    assert "isn't on this computer" in lister.reason(ExceptionGroup("g", [FileNotFoundError("npx")]))
    assert "in time" in lister.reason(TimeoutError())
    assert lister.turned_away({"type": "stdio"}) is False
    assert json.dumps(lister.reason(ValueError("x"))) == '"ValueError: x"'
