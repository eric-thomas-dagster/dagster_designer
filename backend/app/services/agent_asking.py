"""Agents that ask each other, with the library's own parts: one `dagster_workflow_tools` that may only ask the agents listed in it, which any
agent can use as a tool, and an `agent_card` for each of those agents, which "find the right agent and ask it" picks from."""
import json
from pathlib import Path
from typing import Any

import yaml

SERVER, TOOLS, CARD = "ask_agents", "dagster_workflow_tools", "agent_card"
_TAG = "agentic/input"
# The asked agent runs in a program of its own, which only gets the variables it is told about.
_ALWAYS = ["PATH", "HOME", "USERPROFILE"]


def _kind(component: Any) -> str:
    return str(component.component_type or "").rsplit(".", 1)[-1].removesuffix("Component")


def _is_agent(component: Any) -> bool:
    return _kind(component) == "AgenticPipeline"


def can(folder: Path) -> bool:
    """This project's component library has what it takes."""
    from ..api.templates_registry import installed_component_schema_props
    return "agents" in (installed_component_schema_props(folder, TOOLS, None) or {})


def takes_questions(attributes: dict[str, Any]) -> bool:
    """What goes in is what it is asked."""
    return "{input}" in json.dumps([attributes.get("source"), attributes.get("steps")]) and (attributes.get("run_input_tag") or _TAG) == _TAG


def answers(attributes: dict[str, Any]) -> list[str]:
    """The assets it saves, in the order of its steps: with several ways through, the last one that has an answer is the answer."""
    saved = [str(a) for a in (attributes.get("outputs") or {}).get("assets") or []]
    order = [str(s.get("id")) for s in attributes.get("steps") or [] if isinstance(s, dict)]
    return [f"{attributes.get('asset_name_prefix')}_{a}" for a in sorted(saved, key=lambda a: order.index(a) if a in order else -1)]


def server_of(components: list[Any]) -> Any:
    return next((c for c in components if _kind(c) == "DagsterWorkflowTools" and (c.attributes or {}).get("mcp_server_resource_key") == SERVER), None)


def listed(components: list[Any]) -> list[dict[str, Any]]:
    server = server_of(components)
    return [a for a in ((server.attributes or {}).get("agents") or []) if isinstance(a, dict) and a.get("name")] if server else []


def _uses(component: Any) -> bool:
    return f'"server_resource_key": "{SERVER}"' in json.dumps((component.attributes or {}).get("steps"), default=str)


def state(components: list[Any], folder: Path, component: str) -> dict[str, Any]:
    agent = next(c for c in components if c.id == component)
    there = {str(a["name"]): str(a.get("description") or "") for a in listed(components)}
    return {"can": can(folder), "takes_questions": takes_questions(agent.attributes or {}), "about": there.get(component), "server": SERVER,
            "others": [{"component": c.id, "about": there.get(c.id)} for c in components if _is_agent(c) and c.id != component],
            "asked_by": [c.id for c in components if _is_agent(c) and c.id != component and _uses(c)] if component in there else []}


def settings(components: list[Any], module: str, agents: list[dict[str, Any]], now: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"resource_key": f"{SERVER}_tools", "definitions_module": f"{module}.definitions", **(now or {}), "allow": ["ask_agent"], "agents": agents,
            "mcp_server_resource_key": SERVER, "mcp_extra_env_vars": _variables(components)}


def _variables(components: list[Any]) -> list[str]:
    """What a program that loads this project has to be handed: every variable a step reads. The lists themselves don't count."""
    from .mcp_tools import env_names
    keys = set().union(*(env_names({k: v for k, v in (c.attributes or {}).items() if k != "mcp_extra_env_vars"}) for c in components)) - set(_ALWAYS)
    return [*_ALWAYS, *sorted(keys)]


def _about_runs(components: list[Any]) -> list[tuple[Any, dict[str, Any]]]:
    """The tools that look at this project's runs and also load it, to know what depends on what, with what they should say now."""
    found = ((c, c.attributes or {}) for c in components if _kind(c) == "DagsterInstanceTools" and (c.attributes or {}).get("definitions_module"))
    return [(c, new) for c, was in found if (new := {**was, "mcp_extra_env_vars": _variables(components)}) != was]


def card(component: str, name: str, about: str) -> dict[str, Any]:
    return {"agent_id": component, "name": name, "description": about, "skills": [{"id": "answer", "name": name, "description": about}], "group_name": "agent_cards",
            "invocation": {"mcp_server": {"server_resource_key": SERVER}, "tool_name": "ask_agent", "response_text_path": "$.answer",
                           "tool_args_template": {"agent": component, "question": "{prompt}\n\n{extra.src_text}"}}}


def card_of(components: list[Any], component: str) -> Any:
    return next((c for c in components if _kind(c) == "AgentCard" and (c.attributes or {}).get("agent_id") == component
                 and ((c.attributes.get("invocation") or {}).get("mcp_server") or {}).get("server_resource_key") == SERVER), None)


def current(components: list[Any]) -> dict[str, Any] | None:
    """What the list of agents should say now: what they save, which keys they need, and which are gone. None: it says that already."""
    server = server_of(components)
    if server is None:
        return None
    there, now = {c.id: c for c in components if _is_agent(c)}, server.attributes or {}
    agents = [{**a, "asset_key": answers(there[a["name"]].attributes or {})} for a in listed(components) if a["name"] in there]
    out = settings(components, "", agents, {k: v for k, v in now.items() if k != "agents"})
    return out if out != now else None


def follow(project: Any, folder: Path) -> bool:
    """Brings the list, what the tools need to load the project, and what is watched up to date after a step changed or went. In the
    files and in `project`, which the caller saves."""
    new = current(project.components)
    changed = [(server_of(project.components), new)] if new is not None else []
    from . import agent_warnings
    return any([agent_warnings.follow(project, folder), *(_rewrite(folder, c, attributes) for c, attributes in [*changed, *_about_runs(project.components)])])


def _rewrite(folder: Path, component: Any, attributes: dict[str, Any]) -> bool:
    from ..core.project_files import find_defs_dir
    where = find_defs_dir(folder, component.id)
    file = where / "defs.yaml" if where else None
    if file is None or not file.exists():
        return False
    was = yaml.safe_load(file.read_text(encoding="utf-8")) or {}
    file.write_text(yaml.safe_dump({**was, "attributes": attributes}, sort_keys=False, allow_unicode=True), encoding="utf-8")
    component.attributes = attributes
    return True


def goes_with(components: list[Any], agent: Any) -> list[str]:
    """What only exists because this agent can be asked, or can ask."""
    if not _is_agent(agent):
        return []
    its, server, asked = card_of(components, agent.id), server_of(components), [a["name"] for a in listed(components)]
    if agent.id not in asked and not _uses(agent):
        return []
    last = asked in ([], [agent.id]) and not any(_uses(c) for c in components if c.id != agent.id)
    return [c.id for c in (its, server if last else None) if c is not None]


async def _put(project: Any, component_id: str, name: str, attributes: dict[str, Any], refresh: bool = True) -> None:
    from fastapi import HTTPException
    from ..api.templates_registry import InstallComponentRequest, configure_component
    try:
        wrote = await configure_component(component_id, InstallComponentRequest(project_id=project.id, config=attributes, instance_name=name, refresh=refresh))
    except HTTPException as e:
        raise ValueError(str(e.detail)) from e
    if not wrote.get("success") or wrote.get("regenerate_error"):
        raise ValueError(f"It wasn't saved, because the project doesn't load with it: {wrote.get('regenerate_error') or wrote.get('message')}")


async def save(project: Any, folder: Path, component: str, name: str, about: str | None) -> None:
    """Lets the others ask this agent, for what `about` says, or no longer. Raises ValueError in words for the person."""
    from ..api.projects import delete_component_instance
    from ..api.templates_registry import detect_project_structure
    from ..core.project_files import find_defs_dir
    agent = next(c for c in project.components if c.id == component)
    before, server, its = listed(project.components), server_of(project.components), card_of(project.components, component)
    if about is None:
        if component not in [a["name"] for a in before]:
            return
        gone = [c for c in goes_with(project.components, agent) if c != server.id or not _uses(agent)]  # it stays, and can still ask
        if server.id not in gone:
            await _put(project, TOOLS, server.id, settings(project.components, "", [a for a in before if a["name"] != component], {k: v for k, v in server.attributes.items() if k != "agents"}), refresh=not gone)
        for i, step in enumerate(gone):
            await delete_component_instance(project.id, step, cascade=True, refresh=i == len(gone) - 1)
        return
    about = " ".join(about.split())
    if not about:
        raise ValueError("Say what the others should come to it for.")
    if any(mark in about for mark in ("{{", "{%", "{#")):
        raise ValueError("Leave out {{, {% and {#, because Dagster would read those as a setting to fill in.")
    if not can(folder):
        raise ValueError("This project's component library can't do this yet. Update it first.")
    if not takes_questions(agent.attributes or {}):
        raise ValueError("It isn't asked anything yet. Change what goes in first.")
    module = detect_project_structure(folder, project.name.replace(" ", "_").replace("-", "_"))[1]
    entry = {"name": component, "asset_key": answers(agent.attributes or {}), "description": about}
    agents = [entry if a["name"] == component else a for a in before] if component in [a["name"] for a in before] else [*before, entry]

    def free(wanted: str) -> str:
        there = {c.id for c in project.components}
        return next(n for n in (wanted, *(f"{wanted}_{i}" for i in range(2, 100))) if n not in there and find_defs_dir(folder, n) is None)

    await _put(project, TOOLS, server.id if server else free(SERVER), settings(project.components, module, agents, {k: v for k, v in server.attributes.items() if k != "agents"} if server else None), refresh=False)
    try:
        await _put(project, CARD, its.id if its else free(f"{component}_card"), card(component, name, about))
    except ValueError:
        # Neither without the other.
        if server:
            await _put(project, TOOLS, server.id, server.attributes, refresh=False)
        else:
            from .project_service import project_service
            made = server_of((project_service.get_project(project.id) or project).components)
            if made:
                await delete_component_instance(project.id, made.id)
        raise
