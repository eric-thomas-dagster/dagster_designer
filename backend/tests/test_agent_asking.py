"""Agents that ask each other, with the library's own server and cards."""
import asyncio
import json
from types import SimpleNamespace

import pytest
import yaml

from app.services import agent_asking as asking, agent_tools

T = "dagster_community_components."


def _c(id, kind, **a):
    return SimpleNamespace(id=id, label=id, component_type=T + kind, attributes=a)


def _agent(id, *steps, asks="{input}", key="ANTHROPIC_API_KEY"):
    steps = steps or ({"id": "answer", "op": "llm_call", "api_key_env_var": key},)
    return _c(id, "AgenticPipelineComponent", asset_name_prefix=id, source={"kind": "literal", "text": asks}, steps=list(steps), outputs={"assets": [s["id"] for s in steps]})


def _library(folder, **props):
    at = folder / ".venv/lib/python3.12/site-packages/dagster_community_components/assets/ai/dagster_workflow_tools"
    at.mkdir(parents=True)
    (at / "schema.json").write_text(json.dumps({"attributes": {"allow": {}, **props}}))


@pytest.fixture
def shop(tmp_path, monkeypatch):
    """A project whose steps are really written to files, as `configure_component` and the delete do."""
    from app.api import projects, templates_registry as t
    from app.services.project_service import project_service
    _library(tmp_path, agents={})
    defs = tmp_path / "src/shop/defs"
    defs.mkdir(parents=True)
    (defs.parent / "__init__.py").write_text("")
    project = SimpleNamespace(id="p", name="Shop", components=[_agent("rules"), _agent("desk", key="OPENAI_API_KEY")])
    kinds = {"dagster_workflow_tools": "DagsterWorkflowToolsComponent", "agent_card": "AgentCardComponent"}
    refuse = []

    async def configure(component_id, request):
        name, attributes = request.instance_name, dict(request.config)
        if component_id in refuse:
            return {"success": False, "regenerate_error": "bad card"}
        (defs / name).mkdir(exist_ok=True)
        (defs / name / "defs.yaml").write_text(yaml.safe_dump({"type": T + kinds[component_id], "attributes": attributes}))
        project.components = [c for c in project.components if c.id != name] + [_c(name, kinds[component_id], **attributes)]
        return {"success": True}

    async def delete(project_id, component_id, cascade=False, refresh=True):
        (defs / component_id / "defs.yaml").unlink()
        project.components = [c for c in project.components if c.id != component_id]

    monkeypatch.setattr(t, "configure_component", configure)
    monkeypatch.setattr(projects, "delete_component_instance", delete)
    monkeypatch.setattr(project_service, "get_project", lambda _id: project)
    return SimpleNamespace(project=project, folder=tmp_path, defs=defs, refuse=refuse,
                           save=lambda component, about: asyncio.run(asking.save(project, tmp_path, component, component.title(), about)))


def test_one_server_lists_them_all_and_each_has_a_card(shop):
    shop.save("rules", " Returns  and shipping ")
    shop.save("desk", "Hello")
    server, card = asking.server_of(shop.project.components), asking.card_of(shop.project.components, "rules")
    a = server.attributes
    assert a["allow"] == ["ask_agent"] and a["definitions_module"] == "shop.definitions" and a["mcp_server_resource_key"] == "ask_agents"
    assert a["agents"] == [{"name": "rules", "asset_key": ["rules_answer"], "description": "Returns and shipping"}, {"name": "desk", "asset_key": ["desk_answer"], "description": "Hello"}]
    assert {"PATH", "HOME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"} <= set(a["mcp_extra_env_vars"])
    assert card.attributes["invocation"]["tool_args_template"]["agent"] == "rules" and card.attributes["name"] == "Rules"
    now = asking.state(shop.project.components, shop.folder, "rules")
    assert now["can"] and now["about"] == "Returns and shipping" and now["others"] == [{"component": "desk", "about": "Hello"}]
    # Changed later: still one server and one card.
    shop.save("rules", "Returns")
    assert len(shop.project.components) == 5 and asking.state(shop.project.components, shop.folder, "rules")["about"] == "Returns"


def test_nothing_is_left_when_the_last_one_stops(shop):
    shop.save("rules", "Returns")
    shop.save("desk", "Hello")
    shop.save("rules", None)
    assert [a["name"] for a in asking.listed(shop.project.components)] == ["desk"] and asking.card_of(shop.project.components, "rules") is None
    shop.save("desk", None)
    assert [c.id for c in shop.project.components] == ["rules", "desk"]


def test_the_server_stays_while_an_agent_uses_it(shop):
    shop.save("rules", "Returns")
    desk = next(c for c in shop.project.components if c.id == "desk")
    desk.attributes["steps"][0]["mcp_servers"] = [{"server_resource_key": "ask_agents"}]
    assert asking.state(shop.project.components, shop.folder, "rules")["asked_by"] == ["desk"]
    shop.save("rules", None)
    assert asking.server_of(shop.project.components).attributes["agents"] == []


def test_a_card_that_breaks_the_project_leaves_nothing_behind(shop):
    shop.refuse.append("agent_card")
    with pytest.raises(ValueError, match="bad card"):
        shop.save("rules", "Returns")
    assert [c.id for c in shop.project.components] == ["rules", "desk"]


def test_the_list_follows_what_agents_save_and_need(shop):
    shop.save("rules", "Returns")
    rules = next(c for c in shop.project.components if c.id == "rules")
    rules.attributes = _agent("rules", {"id": "yes", "op": "llm_call", "api_key_env_var": "GEMINI_API_KEY"}, {"id": "no", "op": "llm_call"}).attributes
    assert asking.follow(shop.project, shop.folder) and not asking.follow(shop.project, shop.folder)
    kept = yaml.safe_load(next(shop.defs.glob("ask_agents/defs.yaml")).read_text())["attributes"]
    assert kept["agents"][0]["asset_key"] == ["rules_yes", "rules_no"] and "GEMINI_API_KEY" in kept["mcp_extra_env_vars"] and "ANTHROPIC_API_KEY" not in kept["mcp_extra_env_vars"] and kept["definitions_module"] == "shop.definitions"
    # A deleted agent takes its card along, and the server when nobody needs it.
    assert asking.goes_with(shop.project.components, rules) == ["rules_card", "ask_agents"]
    shop.project.components.remove(rules)
    asking.follow(shop.project, shop.folder)
    assert asking.listed(shop.project.components) == []


def test_the_server_stays_as_long_as_somebody_can_ask(shop):
    shop.save("rules", "Returns")
    rules, desk = (next(c for c in shop.project.components if c.id == id) for id in ("rules", "desk"))
    desk.attributes["steps"][0]["mcp_servers"] = [{"server_resource_key": "ask_agents"}]
    assert asking.goes_with(shop.project.components, rules) == ["rules_card"]
    shop.project.components.remove(rules)
    asking.follow(shop.project, shop.folder)
    # The one that asked was the last to need it.
    assert asking.goes_with(shop.project.components, desk) == ["ask_agents"]
    # One that asks and is asked keeps it when it isn't asked any more.
    shop.save("desk", "Hello")
    shop.save("desk", None)
    assert asking.server_of(shop.project.components) is not None and asking.listed(shop.project.components) == []


def test_says_what_is_in_the_way(shop, tmp_path_factory):
    with pytest.raises(ValueError, match="come to it for"):
        shop.save("rules", "  ")
    with pytest.raises(ValueError, match="Leave out"):
        shop.save("rules", "{{ x }}")
    next(c for c in shop.project.components if c.id == "rules").attributes["source"] = {"kind": "literal", "text": "Always this"}
    with pytest.raises(ValueError, match="isn't asked anything"):
        shop.save("rules", "Returns")
    old = tmp_path_factory.mktemp("old")
    _library(old)
    assert not asking.can(old)


def test_the_tool_is_called_by_what_it_does():
    server = _c("ask_agents", "DagsterWorkflowToolsComponent", **asking.settings([], "shop", [{"name": "shop_rules", "asset_key": ["a"], "description": "x"}]))
    assert agent_tools._in_words(server, None, {}) == {"service": "Other agents", "about": "Can ask shop rules"}


def test_the_lookup_of_runs_gets_what_the_project_needs_to_load(shop):
    from app.services.agent_asking import follow
    runs = _c("runs_lookup", "DagsterInstanceToolsComponent", mcp_server_resource_key="runs_lookup", definitions_module="shop.definitions")
    plain = _c("other", "DagsterInstanceToolsComponent", mcp_server_resource_key="other")
    shop.project.components += [runs, plain]
    for c in (runs, plain):
        (shop.defs / c.id).mkdir()
        (shop.defs / c.id / "defs.yaml").write_text(yaml.safe_dump({"type": c.component_type, "attributes": c.attributes}))
    assert follow(shop.project, shop.folder)
    want = ["PATH", "HOME", "USERPROFILE", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]
    assert runs.attributes["mcp_extra_env_vars"] == want
    assert yaml.safe_load((shop.defs / "runs_lookup/defs.yaml").read_text())["attributes"]["mcp_extra_env_vars"] == want
    assert "mcp_extra_env_vars" not in plain.attributes
    assert not follow(shop.project, shop.folder)
    shop.project.components = [c for c in shop.project.components if c.id != "desk"]
    assert follow(shop.project, shop.folder) and "OPENAI_API_KEY" not in runs.attributes["mcp_extra_env_vars"]
