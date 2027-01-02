"""Agents: the settings of the library components they use, and what they wait for a person to approve."""
import asyncio
import sqlite3
import time
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel

from ..services import agent_change, agent_evals, agent_steps, agent_tests, agent_tools, agent_try, connections, drafts_service, plus_change
from ..services import made_files, test_run
from ..services.project_service import project_service

router = APIRouter(prefix="/agents", tags=["agents"])


def _project(project_id: str):
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="That project isn't there any more.")
    return project, project_service._get_project_dir(project)


@router.get("/component-form/{component_id}")
async def component_form(component_id: str) -> dict[str, Any]:
    """The settings of a library component used inside an agent, where the rows come from the step before it."""
    from ..services.genie_service import _fetch_schema, fetch_manifest
    entry = next((c for c in (await fetch_manifest()).get("components", []) if c["id"] == component_id), None)
    schema = await _fetch_schema(entry["schema_url"]) if entry and entry.get("schema_url") else None
    if not schema:
        raise HTTPException(status_code=404, detail="Its settings couldn't be loaded. Check your internet connection and try again.")
    return agent_steps.component_fields(schema)


class Try(BaseModel):
    attributes: dict[str, Any]
    text: str = ""
    # Only this step, with what the others answered in the try with the id `after`.
    only: str | None = None
    after: str | None = None
    # What to say to that step: it carries on from what it did, instead of starting over.
    reply: str | None = None
    # Or with what they answered in a real run: {step: {"text", "picked"}}.
    given: dict[str, dict[str, Any]] | None = None


async def _rows_of_the_last_run(project_id: str, source: dict[str, Any]) -> None:
    """A table that ran but was never looked at has no copy of its rows here yet: looking at it makes one."""
    asset = str(source.get("upstream_asset_key") or "")
    if source.get("kind") != "upstream_asset" or not asset or await asyncio.to_thread(test_run.saved_rows, project_id, asset):
        return
    from .assets import preview_asset_data
    try:
        await preview_asset_data(project_id, asset)
    except HTTPException:
        pass  # there is nothing to show, which the try itself says


async def start_try(project_id: str, attributes: dict[str, Any], text: str, only: str | None = None, after: str | None = None, reply: str | None = None, given: dict[str, dict[str, Any]] | None = None) -> str:
    """Raises ValueError, in words for the person, when there is nothing to try it with."""
    from ..services.genie_service import fetch_manifest
    project, folder = _project(project_id)
    if not reply and not text.strip():
        await _rows_of_the_last_run(project_id, attributes.get("source") or {})
    source = {"kind": "literal", "text": reply} if reply else agent_try.source_for(attributes, text, lambda asset: test_run.saved_rows(project_id, asset))
    await connections.learn_default_keys(project)
    known = [{"type": c.component_type, "attributes": dict(c.attributes or {}), "key": agent_tools.key_of(c)} for c in project.components]
    known += agent_try.runs_tool(project, attributes, {k["key"] for k in known})
    changes_rows = [c["component_type"] for c in (await fetch_manifest()).get("components", []) if c.get("category") == "transformation" and c.get("component_type")]
    return agent_try.start(project_id, project_service._get_project_python_path(project), folder,
                           {"attributes": attributes, "source": source, "text": text, "resources": known, "components_that_run": changes_rows}, only, after, reply, given)


@router.post("/{project_id}/try")
async def try_agent(project_id: str, request: Try) -> dict[str, Any]:
    try:
        return {"id": await start_try(project_id, request.attributes, request.text, request.only, request.after, (request.reply or "").strip() or None, request.given)}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/try/{job_id}")
async def try_status(job_id: str) -> dict[str, Any]:
    found = agent_try.status(job_id)
    if found is None:
        raise HTTPException(status_code=404, detail="That try isn't there any more. Start it again.")
    return found


@router.get("/try/{job_id}/files/{file_id}")
async def try_file(job_id: str, file_id: str) -> FileResponse:
    """A chart or file that a try made."""
    return _as_file(agent_try.file_of(job_id, file_id))


@router.delete("/try/{job_id}")
async def stop_try(job_id: str) -> dict[str, Any]:
    await asyncio.to_thread(agent_try.stop, job_id)
    return {"ok": True}


@router.get("/{project_id}/deployed")
async def deployed(project_id: str) -> dict[str, Any]:
    """The agents in a Dagster+ deployment, with enough of their steps to draw them."""
    from ..services import live_resources
    from ..services.dagster_plus_client import ASSETS_THERE_QUERY, AGENTS_QUERY, DagsterPlusError, query
    from ..services.dagster_plus_token import project_token
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    where = (project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project))
    try:
        found, resources = await asyncio.gather(
            query(*where, ASSETS_THERE_QUERY, region=project.dagster_plus_region),
            query(*where, live_resources.CONNECTIONS_QUERY, region=project.dagster_plus_region), return_exceptions=True)
        if isinstance(found, BaseException):
            raise found
        keys = [{"path": n["assetKey"]["path"]} for n in found.get("assetNodes") or [] if agent_steps.is_agent(n)]
        data = await query(*where, AGENTS_QUERY, {"keys": keys}, region=project.dagster_plus_region) if keys else {}
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))
    # Without the resources an agent is drawn all the same, only without what it uses.
    return {"agents": agent_steps.deployed_agents(data.get("assetNodes") or [], None if isinstance(resources, BaseException) else resources)}


async def _deployed_agent(project_id: str, code_location: str, agent: str) -> tuple[Any, dict[str, Any]]:
    found = next((a for a in (await deployed(project_id))["agents"] if a["name"] == agent and a["code_location"] == code_location), None)
    if found is None:
        raise HTTPException(status_code=404, detail="Dagster+ doesn't have this agent any more.")
    return project_service.get_project(project_id), found


@router.get("/{project_id}/deployed/settings")
async def deployed_settings(project_id: str, code_location: str, agent: str) -> dict[str, Any]:
    """The agent's settings as its repository has them, with its instructions. Dagster+ leaves those out."""
    _, plan = await _plan(project_id, AgentChange(code_location=code_location, agent=agent, changes=[]))
    return {"attributes": plan["settings"]}


class DeployedChange(BaseModel):
    code_location: str
    agent: str
    step: str
    words: str


@router.post("/{project_id}/deployed/change")
async def change_deployed_answer(project_id: str, body: DeployedChange) -> dict[str, Any]:
    """Has a live agent change its last answer. This starts a run on Dagster+, and the steps after that one run again."""
    from ..services import agent_copy
    from ..services.dagster_plus_client import DagsterPlusError
    if not body.words.strip():
        raise HTTPException(status_code=400, detail="Say what has to change.")
    project, agent = await _deployed_agent(project_id, body.code_location, body.agent)
    try:
        return {"run_id": await agent_copy.change_answer(project, agent, body.step, body.words.strip())}
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


class DeployedRun(BaseModel):
    code_location: str
    agent: str
    input: str = ""
    input_tag: str = "agentic/input"


@router.post("/{project_id}/deployed/run")
async def run_deployed(project_id: str, body: DeployedRun) -> dict[str, Any]:
    """Runs a live agent on Dagster+, on what was typed."""
    from ..services import agent_copy
    from ..services.dagster_plus_client import DagsterPlusError
    project, agent = await _deployed_agent(project_id, body.code_location, body.agent)
    try:
        return {"run_id": await agent_copy.run(project, agent, body.input, body.input_tag)}
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/drafts/{draft_id}/compare")
async def compare_in_copy(project_id: str, draft_id: str) -> dict[str, Any]:
    """Runs a changed agent in its pull request's copy on Dagster+, next to what the live one said. Never touches the live one."""
    import re
    from ..services import agent_copy
    draft = drafts_service.get_draft(project_id, draft_id)
    pull = re.match(r"https://github\.com/([^/]+/[^/]+)/pull/(\d+)", (draft.promoted_pr_url if draft else None) or "")
    if not pull:
        raise HTTPException(status_code=404, detail="Open its pull request first, so Dagster+ makes a copy to run it in.")
    project, agent = await _deployed_agent(project_id, draft.location_name, draft.component_id)
    return agent_copy.compare(draft_id, project, agent, draft.location_name, pull[1], int(pull[2]))


@router.get("/{project_id}/drafts/{draft_id}/compare")
async def comparison(project_id: str, draft_id: str) -> dict[str, Any]:
    from ..services import agent_copy
    return agent_copy.status(draft_id) or {"state": "none"}


@router.get("/{project_id}/deployed/receipts")
async def deployed_receipts(project_id: str, code_location: str, asset: list[str] = Query(...)) -> dict[str, Any]:
    """Whether a deployed agent writes receipts, and whether its answers can be rated."""
    from ..services import plus_receipts
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        return await plus_receipts.state(project, code_location, asset)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/deployed/receipts")
async def set_up_receipts(project_id: str, code_location: str, agent: str | None = None, knowledge: str | None = None) -> dict[str, Any]:
    """Drafts what ratings need: parts of the component library, in one pull request that is only opened when the person says so.
    `knowledge`: has that knowledge base learn from ratings. Without either, only the store's own sensor."""
    from ..services import plus_receipts
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        edit = await plus_receipts.setup(project, code_location, agent, knowledge)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    shown = "\n".join(f"# {f['path']}\n{agent_change.difference(f['before'], f['after'])}" for f in edit["files"])
    return drafts_service.create_draft(
        project_id=project_id, location_name=code_location, deployment_name=project.dagster_plus_deployment, component_type="Receipts", component_id="receipts",
        attributes=shown, title="Set up receipts and ratings" if agent else f"Have {knowledge} learn from ratings" if knowledge else "Count how knowledge is used", edit=edit).model_dump()


@router.get("/{project_id}/deployed/knowledge")
async def deployed_knowledge(project_id: str, days: int = 30) -> dict[str, Any]:
    """The deployment's knowledge bases: how often each is looked up, and how its answers are rated."""
    from ..services import plus_knowledge
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    if not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    try:
        return await plus_knowledge.use(project, max(1, days))
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


def _asker(project: Any):
    """Asks this project's Dagster, or Dagster+. None: it is still starting."""
    from .projects import _run_dagster_graphql
    if project.is_dagster_plus:
        return lambda gql, values: plus_change._ask(project, gql, None, values)
    return lambda gql, values: _run_dagster_graphql(project, gql, values)


class KnowledgeChecks(BaseModel):
    asset: str
    code_location: str
    golden_set: list[dict[str, Any]]
    k: int = 5
    min_score: float = 0.6


@router.get("/{project_id}/knowledge-checks")
async def knowledge_checks_of(project_id: str, asset: str, code_location: str | None = None) -> dict[str, Any]:
    """How the checks of a knowledge base went, the newest first."""
    from ..services import knowledge_checks
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        return await knowledge_checks.read(_asker(project), asset, code_location)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/knowledge-checks/suggest")
async def suggest_knowledge_checks(project_id: str, asset: str) -> dict[str, Any]:
    """Questions that AI thinks of, from what is in it. Saves nothing."""
    from ..services import knowledge_checks
    from ..services.dagster_plus_client import DagsterPlusError
    from .knowledge_base import KnowledgeQuestion, read_knowledge_base
    project, _ = _project(project_id)
    try:
        if project.is_dagster_plus:
            passages = await knowledge_checks.sample(_asker(project), asset)
        else:
            inside = await read_knowledge_base(project_id, KnowledgeQuestion(asset_key=asset))
            if inside["status"] not in ("ok", "empty"):
                raise ValueError("A run is using it right now. Try again when the run finishes." if inside["status"] == "busy" else inside.get("error") or "What is in this kind of store can't be read here. Write the questions yourself.")
            passages = inside.get("passages") or []
        return {"questions": await knowledge_checks.suggest(passages, _ask)}
    except (ValueError, RuntimeError, DagsterPlusError) as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.get("/{project_id}/deployed/knowledge-checks")
async def deployed_knowledge_checks(project_id: str, code_location: str, asset: str) -> dict[str, Any]:
    """What the checks of a deployed knowledge base ask, from its repository."""
    from ..services import knowledge_checks
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        return {"asks": await knowledge_checks.asked(project, code_location, asset)}
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/{project_id}/deployed/knowledge-checks")
async def draft_knowledge_checks(project_id: str, body: KnowledgeChecks) -> dict[str, Any]:
    """Drafts these questions for a deployed knowledge base, as a pull request that is only opened when the person says so."""
    from ..services import knowledge_checks, plus_receipts
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    wanted = {"golden_set": body.golden_set, "k": body.k, "min_score": body.min_score}
    try:
        edit = await plus_receipts.drafted(project, body.code_location, lambda files: knowledge_checks.together(files, body.asset, wanted))
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    shown = "\n".join(f"# {f['path']}\n{agent_change.difference(f['before'], f['after'])}" for f in edit["files"])
    return drafts_service.create_draft(
        project_id=project_id, location_name=body.code_location, deployment_name=project.dagster_plus_deployment, component_type="Knowledge checks", component_id="knowledge_checks",
        attributes=shown, title=f"Check what {body.asset} finds", edit=edit).model_dump()


class KnowledgeQuestionThere(BaseModel):
    asset: str
    code_location: str
    question: str = ""


@router.post("/{project_id}/deployed/knowledge-ask/draft")
async def draft_knowledge_ask(project_id: str, body: KnowledgeQuestionThere) -> dict[str, Any]:
    """Drafts the asset that can ask a deployed knowledge base, as a pull request that is only opened when the person says so."""
    from ..services import knowledge_ask, plus_receipts
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        edit = await plus_receipts.drafted(project, body.code_location, lambda files: knowledge_ask.together(files, body.asset), "You can ask once Dagster+ has deployed it.")
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    shown = "\n".join(f"# {f['path']}\n{agent_change.difference(f['before'], f['after'])}" for f in edit["files"])
    return drafts_service.create_draft(
        project_id=project_id, location_name=body.code_location, deployment_name=project.dagster_plus_deployment, component_type="Ask knowledge", component_id="knowledge_ask",
        attributes=shown, title=f"Ask {body.asset} from Designer and Dagster", edit=edit).model_dump()


@router.post("/{project_id}/deployed/knowledge-ask")
async def ask_deployed_knowledge(project_id: str, body: KnowledgeQuestionThere) -> dict[str, Any]:
    """Starts a run that looks a question up in a deployed knowledge base."""
    from ..services import knowledge_ask
    from ..services.dagster_plus_client import DagsterPlusError
    from ..services.mcp_protocol import ToolError
    from ..services.plus_live import _NotStarted
    project, _ = _project(project_id)
    try:
        return {"run_id": await knowledge_ask.ask(project, body.code_location, body.asset, body.question)}
    except (plus_change.ChangeError, ToolError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    except _NotStarted:
        raise HTTPException(status_code=502, detail="Dagster+ didn't answer, so it isn't certain that it started. Look at its runs before you try again.")
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.get("/{project_id}/deployed/knowledge-ask")
async def deployed_knowledge_answer(project_id: str, code_location: str, asset: str, question: str, run_id: str) -> dict[str, Any]:
    from ..services import knowledge_ask
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        return await knowledge_ask.answer(project, code_location, asset, question, run_id)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/deployed/knowledge-checks/run")
async def run_knowledge_checks(project_id: str, code_location: str, asset: str) -> dict[str, Any]:
    from ..services import knowledge_checks
    from ..services.dagster_plus_client import DagsterPlusError
    from ..services.mcp_protocol import ToolError
    from ..services.plus_live import _NotStarted
    project, _ = _project(project_id)
    try:
        return {"run_id": await knowledge_checks.run(project, code_location, asset)}
    except (plus_change.ChangeError, ToolError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    except _NotStarted:
        raise HTTPException(status_code=502, detail="Dagster+ didn't answer, so it isn't certain that it started. Look at its runs before you try again.")
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


class DeployedMemory(BaseModel):
    code_location: str
    agent: str
    steps: list[dict[str, Any]]
    storage_uri: str = ""


@router.get("/{project_id}/deployed/memory")
async def deployed_memory(project_id: str, code_location: str) -> dict[str, Any]:
    """Where the live agents of this project keep what they remember."""
    from ..services import agent_memory
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        return await agent_memory.deployed(project, code_location)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/{project_id}/deployed/memory")
async def draft_deployed_memory(project_id: str, body: DeployedMemory) -> dict[str, Any]:
    """Drafts a live agent that remembers people, or doesn't any more, as a pull request that is only opened when the person says so."""
    from ..services import agent_memory
    from ..services.dagster_plus_client import DagsterPlusError
    from .drafts import _no_secrets
    _no_secrets({"steps": body.steps, "storage_uri": body.storage_uri})
    project, _ = _project(project_id)
    try:
        edit = await agent_memory.draft(project, body.code_location, body.agent, body.steps, body.storage_uri)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    shown = "\n".join(f"# {f['path']}\n{agent_change.difference(f['before'], f['after'])}" for f in edit["files"])
    return drafts_service.create_draft(
        project_id=project_id, location_name=body.code_location, deployment_name=project.dagster_plus_deployment, component_type="Memory", component_id="agent_memory",
        attributes=shown, title=f"What {body.agent} remembers", edit=edit).model_dump()


class DeployedTests(BaseModel):
    code_location: str
    agent: str
    tests: list[dict[str, Any]] = []
    only: list[str] | None = None
    every_tool: bool = False


@router.get("/{project_id}/deployed/tests")
async def deployed_tests(project_id: str, code_location: str, agent: str) -> dict[str, Any]:
    """The tests of a deployed agent and how each went, as Dagster+ has them."""
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        return await agent_evals.deployed(project, code_location, agent)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/deployed/tests")
async def draft_tests(project_id: str, body: DeployedTests) -> dict[str, Any]:
    """Drafts these tests for a deployed agent, as a pull request that is only opened when the person says so."""
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        edit = await agent_evals.draft(project, body.code_location, body.agent, body.tests)
    except (plus_change.ChangeError, DagsterPlusError, ValueError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    shown = "\n".join(f"# {f['path']}\n{agent_change.difference(f['before'], f['after'])}" for f in edit["files"])
    return drafts_service.create_draft(
        project_id=project_id, location_name=body.code_location, deployment_name=project.dagster_plus_deployment, component_type="Agent tests", component_id="agent_tests",
        attributes=shown, title=f"Test {body.agent}", edit=edit).model_dump()


@router.post("/{project_id}/deployed/tests/suggest")
async def suggest_deployed_tests(project_id: str, body: DeployedTests) -> dict[str, Any]:
    """Tests that AI thinks of, from the agent's settings in its repository. Saves nothing."""
    settings = (await deployed_settings(project_id, body.code_location, body.agent))["attributes"]
    try:
        return {"tests": await agent_tests.suggest(settings, body.tests, [], _ask)}
    except (ValueError, RuntimeError) as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/deployed/tests/run")
async def run_deployed_tests(project_id: str, body: DeployedTests) -> dict[str, Any]:
    from ..services.dagster_plus_client import DagsterPlusError
    from ..services.mcp_protocol import ToolError
    from ..services.plus_live import _NotStarted
    project, _ = _project(project_id)
    try:
        return {"run_id": await agent_evals.run_deployed(project, body.code_location, body.agent, body.only, body.every_tool)}
    except (plus_change.ChangeError, ToolError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    except _NotStarted:
        raise HTTPException(status_code=502, detail="Dagster+ didn't answer, so it isn't certain that it started. Look at its runs before you try again.")
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.delete("/{project_id}/deployed/tests/run")
async def stop_deployed_tests(project_id: str, code_location: str, agent: str) -> dict[str, Any]:
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    try:
        await agent_evals.stop_deployed(project, code_location, agent)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))
    return {"ok": True}


@router.get("/{project_id}/deployed/last-run")
async def deployed_last_run(project_id: str, asset: list[str] = Query(...), input_tag: str = "agentic/input") -> dict[str, Any]:
    """What the steps of one deployed agent did the last time it ran. `asset`: the assets it saves."""
    from ..services import plus_change
    from ..services.dagster_plus_client import DagsterPlusError
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    try:
        return {"last": await agent_steps.read_last_run(lambda gql, values: plus_change._ask(project, gql, None, values), asset, input_tag)}
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.get("/{project_id}/last-run")
async def last_run(project_id: str, agent: str, asset: list[str] = Query(...), input_tag: str = "agentic/input") -> dict[str, Any]:
    """The same for an agent on this computer. `agent`: its name, which its assets start with."""
    from .projects import _run_dagster_graphql
    from .results import saved_text
    project, folder = _project(project_id)
    ready = True

    async def ask(gql: str, values: dict[str, Any]) -> dict[str, Any] | None:
        nonlocal ready
        said = await _run_dagster_graphql(project, gql, values)
        ready = ready and said is not None
        return said
    last = await agent_steps.read_last_run(ask, asset, input_tag)
    # Dagster keeps the start of a long answer; the file has all of it.
    for name, step in ((last or {}).get("steps") or {}).items():
        text = saved_text(folder, f"{agent}_{name}") if step["state"] == "done" else None
        if text and len(text) > len(step["text"]):
            step.update(text=text[:20_000], cut=len(text) > 20_000)
    return {"last": last, "ready": ready}  # not ready: Dagster is still starting for this project


@router.get("/{project_id}/unsent")
async def not_sent(project_id: str, asset: list[str] = Query(...)) -> dict[str, Any]:
    """Messages with an agent's answer that didn't go out the last time. `asset`: the assets it saves. For a project here and for Dagster+."""
    from ..services import agent_unsent
    from ..services.dagster_plus_client import DagsterPlusError
    from .projects import _run_dagster_graphql
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    try:
        found = await agent_unsent.unsent(lambda gql, values: _run_dagster_graphql(project, gql, values), asset)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))
    return {"messages": found or [], "ready": found is not None}


@router.get("/{project_id}/live")
async def live(project_id: str) -> dict[str, Any]:
    """The agents at work right now, step by step. Works for a project on this computer and for a Dagster+ deployment."""
    from ..services import agent_live
    from .projects import _run_dagster_graphql
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return {"agents": await agent_live.going(lambda gql, values: _run_dagster_graphql(project, gql, values))}


class Change(BaseModel):
    component: str
    step: str
    # What to change, in the person's own words.
    words: str


@router.post("/{project_id}/change")
async def change(project_id: str, request: Change) -> dict[str, Any]:
    """What a run needs to change the last answer of a step instead of making it again. Starts nothing."""
    from .results import saved_text
    project, folder = _project(project_id)
    agent = next((c for c in project.components if c.id == request.component), None)
    if agent is None or not request.words.strip():
        raise HTTPException(status_code=404, detail="That agent isn't in this project any more." if agent is None else "Say what has to change.")
    attributes = agent.attributes or {}
    prefix = attributes.get("asset_name_prefix")
    saved = [str(s["id"]) for s in attributes.get("steps") or [] if s.get("id")]
    try:
        return {"config": agent_steps.change_config(attributes, request.step, request.words.strip(), {i: saved_text(folder, f"{prefix}_{i}") or "" for i in saved})}
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))


class Histories(BaseModel):
    # What to call each agent in the answer, and the assets it saves.
    agents: dict[str, list[str]]


@router.post("/{project_id}/history")
async def history(project_id: str, request: Histories) -> dict[str, Any]:
    """The last runs of these agents: what each cost, how long it took and whether it finished. Reads only."""
    from ..services import agent_history as past
    from ..services import remembered
    from ..services.dagster_plus_client import DagsterPlusError, query
    from ..services.dagster_plus_token import project_token
    from .projects import _run_dagster_graphql
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    assets = list(dict.fromkeys(a for made in request.agents.values() for a in made))
    if not assets:
        return {"agents": {name: {"runs": [], "more": False} for name in request.agents}, "ready": True}
    asked = [{"keys": [{"path": a.split("/")} for a in assets[i:i + 40]], "limit": past.RUNS_EACH} for i in range(0, len(assets), 40)]
    failed: dict[str, Any] | None = None
    home = project_service._get_project_dir(project) / ".designer_dagster_home"
    mark = None if project.is_dagster_plus else await asyncio.to_thread(remembered.runs_mark, home)
    if mark and (kept := await asyncio.to_thread(remembered.recall, home, "agents2", request.agents)) is not None:
        return {"agents": kept, "ready": True}  # nothing has run since
    if project.is_dagster_plus:
        where = (project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project))
        try:
            parts = await asyncio.gather(*(query(*where, past.HISTORY_QUERY, values, region=project.dagster_plus_region) for values in asked))
        except DagsterPlusError as e:
            raise HTTPException(status_code=502, detail=str(e))
    else:
        *parts, failed = await asyncio.gather(*(_run_dagster_graphql(project, past.HISTORY_QUERY, values) for values in asked),
                                              _run_dagster_graphql(project, past.RUNS_QUERY, {"limit": 100}))
        if any(p is None for p in parts):
            return {"agents": {}, "ready": False}  # Dagster is still starting for this project
    nodes = [n for p in parts for n in (p.get("assetsOrError") or {}).get("nodes") or []]
    found = past.histories(request.agents, nodes, ((failed or {}).get("runsOrError") or {}).get("results"))
    if mark:
        await asyncio.to_thread(remembered.keep, home, "agents2", request.agents, found, mark)
    return {"agents": found, "ready": True}


async def _run_of(project: Any, folder: Any, run_id: str) -> dict[str, Any] | None:
    """The run as Dagster has it, with what it looked up put to its name. None: Dagster is still starting for this project."""
    from ..services import agent_receipts, receipt_store
    from .projects import _run_dagster_graphql
    said = await _run_dagster_graphql(project, agent_receipts.RECEIPT_QUERY, {"id": run_id})
    if said is None:
        return None
    run = said.get("runOrError") or {}
    if run.get("__typename") != "Run":
        raise HTTPException(status_code=404, detail="Dagster doesn't have that run any more.")
    if run.get("startTime"):
        await asyncio.to_thread(receipt_store.claim, receipt_store.place(project, folder), run_id, run["startTime"], run.get("endTime") or time.time(), agent_receipts.searched(run))
    return run


async def _ratings(project: Any, where: Any, agents: list[list[str]]) -> dict[str, Any]:
    """What people thought of the answers: from Dagster+ for a deployment, else from the project's own receipt store."""
    from ..services import plus_ratings, receipt_store
    if project.is_dagster_plus:
        return await plus_ratings.ratings(project, agents) if agents else {}
    return await asyncio.to_thread(receipt_store.ratings, where)


async def _receipt(project: Any, folder: Any, run_id: str, assets: list[str], input_tag: str = "agentic/input") -> dict[str, Any] | None:
    """None: Dagster is still starting for this project."""
    from ..services import agent_receipts, receipt_store
    run = await _run_of(project, folder, run_id)
    if run is None:
        return None
    from .results import saved_text
    out = agent_receipts.receipt(run, assets, input_tag)
    for step in out["steps"]:
        # Dagster keeps the start of a long answer. The file has all of it, when it is still this run's.
        whole = saved_text(folder, step["asset"]) if step.get("cut") and not project.is_dagster_plus else None
        if whole and whole.startswith(step["text"]):
            step.update(text=whole[:20_000], cut=len(whole) > 20_000)
    where = receipt_store.place(project, folder)
    if project.is_dagster_plus:
        looked = agent_receipts.lookups(run, assets)
    else:
        looked = await asyncio.to_thread(receipt_store.lookups, where, [run_id])
    rated = (await _ratings(project, where, [assets])).get(assets[0], {}).get(run_id) if assets else None
    return {**out, "lookups": looked, "rating": rated, "files": made_files.shown(await asyncio.to_thread(made_files.of_run, project, folder, run_id))}


@router.get("/{project_id}/receipt")
async def receipt(project_id: str, run_id: str, asset: list[str] = Query(...), input_tag: str = "agentic/input") -> dict[str, Any]:
    """One run of an agent: what went in, what each step did and answered, what it looked up, and what people thought of it. `asset`: what the agent saves."""
    project, folder = _project(project_id)
    found = await _receipt(project, folder, run_id, asset, input_tag)
    return {"receipt": found, "ready": found is not None}


def _as_file(found: dict[str, Any] | None) -> FileResponse:
    if found is None:
        raise HTTPException(status_code=404, detail="That file isn't there any more. Ask for it again.")
    picture = found["type"] in made_files.PICTURES  # anything else is saved, never opened as a page of this app
    return FileResponse(str(found["path"]), media_type=found["type"] or None, filename=found["name"], content_disposition_type="inline" if picture else "attachment",
                        headers={"X-Content-Type-Options": "nosniff"})


@router.get("/{project_id}/runs/{run_id}/files/{file_id}")
async def run_file(project_id: str, run_id: str, file_id: str) -> FileResponse:
    """A chart or file that an agent made in a real run on this computer."""
    project, folder = _project(project_id)
    return _as_file(next((f for f in await asyncio.to_thread(made_files.of_run, project, folder, run_id) if f["id"] == file_id), None))


class Rating(BaseModel):
    run_id: str
    # The agent, by the first thing it saves.
    asset: str
    # None takes the rating back.
    good: bool | None = None
    note: str = ""
    version: str | None = None


@router.get("/{project_id}/ratings")
async def ratings(project_id: str) -> dict[str, Any]:
    from ..services import receipt_store
    project, folder = _project(project_id)
    from ..services.dagster_plus_client import DagsterPlusError
    try:
        saves = [a["assets"] for a in (await deployed(project_id))["agents"] if a["assets"]] if project.is_dagster_plus else []
        return {"ratings": await _ratings(project, receipt_store.place(project, folder), saves)}
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/ratings")
async def rate(project_id: str, r: Rating) -> dict[str, Any]:
    """Keeps whether a run did its job: in the project's receipt store, or on Dagster+ for an agent that runs there."""
    from ..services import receipt_store
    if not r.run_id.strip() or not r.asset.strip():
        raise HTTPException(status_code=422, detail="Say which run it is about.")
    project, folder = _project(project_id)
    if project.is_dagster_plus:
        from ..services import plus_ratings
        from ..services.dagster_plus_client import DagsterPlusError
        from ..services.mcp_protocol import ToolError
        from ..services.plus_live import _NotStarted
        try:
            await plus_ratings.rate(project, await _run_of(project, folder, r.run_id), r.run_id, r.asset, r.good)
        except plus_ratings.NotSetUp as e:
            raise HTTPException(status_code=409, detail=str(e))
        except _NotStarted:
            raise HTTPException(status_code=502, detail="Dagster+ didn't answer in time. Try again in a minute.")
        except (DagsterPlusError, ToolError) as e:
            raise HTTPException(status_code=502, detail=str(e))
        return {"ok": True}
    try:
        await _run_of(project, folder, r.run_id)
    except Exception:  # noqa: BLE001 -- the rating counts without what it looked up
        pass
    await asyncio.to_thread(receipt_store.rate, receipt_store.place(project, folder), r.run_id, r.asset, r.good, r.note, r.version)
    return {"ok": True}


class Advice(BaseModel):
    """`component`: an agent in this project. `code_location` and `agent`: one that is live on Dagster+. `assets`: what it saves."""
    component: str | None = None
    code_location: str = ""
    agent: str = ""
    assets: list[str]
    # What goes wrong, in the person's own words.
    says: str = ""
    # False: only what counting shows, which asks no AI.
    ask: bool = False


@router.post("/{project_id}/advice")
async def advice(project_id: str, request: Advice) -> dict[str, Any]:
    """What an agent's last runs wasted or got wrong, and with `ask` how its instructions could be better. Changes nothing."""
    from ..services import agent_advice
    from ..services.dagster_plus_client import DagsterPlusError, query
    from ..services.dagster_plus_token import project_token
    from .projects import _run_dagster_graphql
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    values = {"keys": [{"path": a.split("/")} for a in request.assets], "limit": agent_advice.RUNS}
    try:
        if project.is_dagster_plus:
            said = await query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project), agent_advice.QUERY, values, region=project.dagster_plus_region)
        else:
            said = await _run_dagster_graphql(project, agent_advice.QUERY, values)
        if said is None:
            return {"found": [], "runs": 0, "suggestions": None, "ready": False}  # Dagster is still starting for this project
        runs = agent_advice.runs_of((said.get("assetsOrError") or {}).get("nodes") or [])
        rated: dict[str, Any] = {}
        if runs and request.assets:
            from ..services import receipt_store
            try:
                rated = (await _ratings(project, receipt_store.place(project, project_service._get_project_dir(project)), [request.assets])).get(request.assets[0], {})
            except (DagsterPlusError, OSError, sqlite3.Error):
                pass  # what its runs did still says something
        rated = {run: r for run, r in rated.items() if r.get("good") is not None}  # not those that weren't kept
        found = agent_advice.found(runs, rated)
        out = {"found": found, "runs": max((len(r) for r in runs.values()), default=0), "suggestions": None, "ready": True}
        if not request.ask:
            return out
        if project.is_dagster_plus:
            attributes = await agent_change.settings_of(project, request.code_location, request.agent)
        else:
            attributes = next((c.attributes or {} for c in project.components if c.id == request.component), None)
        if attributes is None:
            raise HTTPException(status_code=404, detail="That agent isn't in this project any more.")
        if not agent_advice.instructions(attributes):
            raise HTTPException(status_code=409, detail="None of its steps has instructions to improve.")
        if not runs and not request.says.strip():
            raise HTTPException(status_code=409, detail="It hasn't saved a run yet. Run it first, or say what goes wrong.")
        return {**out, "suggestions": await agent_advice.suggest(attributes, runs, found, request.says, rated)}
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))
    except plus_change.ChangeError as e:
        raise HTTPException(status_code=409, detail=str(e))


class Edit(BaseModel):
    field: str
    find: str = ""
    replace: str = ""


class StepChange(BaseModel):
    """`reads`: an earlier step to read instead. `model`: another model to ask. `edits`: other words in its instructions."""
    step: str
    reads: str | None = None
    model: str | None = None
    edits: list[Edit] | None = None


class AgentChange(BaseModel):
    code_location: str
    agent: str
    changes: list[StepChange]
    title: str = ""


class AgentEdit(BaseModel):
    """`attributes`: all of the agent's settings, as they should be."""
    code_location: str
    agent: str
    attributes: dict[str, Any]


async def _plan(project_id: str, body: AgentChange | AgentEdit) -> tuple[Any, dict[str, Any]]:
    from ..services.dagster_plus_client import DagsterPlusError
    project, _ = _project(project_id)
    if not project.is_dagster_plus:
        raise HTTPException(status_code=400, detail="This is for agents that are live on Dagster+.")
    try:
        if isinstance(body, AgentEdit):
            return project, await agent_change.edited(project, body.code_location, body.agent, body.attributes)
        return project, await agent_change.plan(project, body.code_location, body.agent, [c.model_dump(exclude_none=True) for c in body.changes])
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/{project_id}/change/plan")
async def plan_change(project_id: str, body: AgentChange) -> dict[str, Any]:
    """The lines that would change in a live agent's repository. Nothing is saved or sent."""
    _, plan = await _plan(project_id, body)
    return {k: plan[k] for k in ("repository", "path", "url", "difference", "sandbox")}


@router.post("/{project_id}/change/draft")
async def draft_change(project_id: str, body: AgentChange) -> dict[str, Any]:
    """Keeps the change as a draft. Its pull request is only opened when the person says so."""
    project, plan = await _plan(project_id, body)
    return _draft_of(project_id, project, body, plan, body.title)


@router.post("/{project_id}/deployed/draft")
async def draft_edit(project_id: str, body: AgentEdit) -> dict[str, Any]:
    """An agent that is live on Dagster+, edited as a whole: kept as a draft with only the lines that change."""
    from .drafts import _no_secrets
    _no_secrets(body.attributes)
    project, plan = await _plan(project_id, body)
    return _draft_of(project_id, project, body, plan)


def _draft_of(project_id: str, project: Any, body: AgentChange | AgentEdit, plan: dict[str, Any], title: str = "") -> dict[str, Any]:
    return drafts_service.create_draft(
        project_id=project_id, location_name=body.code_location, deployment_name=project.dagster_plus_deployment, component_type="AgenticPipelineComponent",
        component_id=body.agent, attributes=plan["difference"], title=title or f"Change {body.agent}", edit={k: plan[k] for k in ("path", "before", "after")}).model_dump()


async def _asking(project_id: str, project: Any) -> tuple[Any, Any]:
    """The project whose agents ask a person, and the Python that reads what they ask. On Dagster+ its agents come from their repository."""
    import sys
    from pathlib import Path

    from ..services import plus_approvals
    python = project_service._get_project_python_path(project)
    if project.is_dagster_plus:
        async def live() -> list[dict[str, Any]]:
            return (await deployed(project_id))["agents"]
        project = await plus_approvals.stand_in(project, live)
    return project, python if python.exists() else Path(sys.executable)


@router.get("/{project_id}/approvals")
async def approvals(project_id: str) -> dict[str, Any]:
    from ..services import cloud_approvals
    project, folder = _project(project_id)
    project, python = await _asking(project_id, project)
    here, (there, problems) = await asyncio.gather(
        asyncio.to_thread(agent_steps.waiting, project, folder),
        asyncio.to_thread(cloud_approvals.waiting, project, folder, python))
    return {"approvals": sorted(here + there, key=lambda a: str(a["asked_at"]), reverse=True), "problems": problems}


def _agent(project_id: str, component: str):
    project, folder = _project(project_id)
    agent = next((c for c in project.components if c.id == component), None)
    if agent is None:
        raise HTTPException(status_code=404, detail="That agent isn't in this project any more.")
    return project, folder, dict(agent.attributes or {})


@router.get("/{project_id}/retries/{component}")
def retries_of(project_id: str, component: str) -> dict[str, Any]:
    """Whether Dagster can try this agent again by itself, and which of its steps would then do everything twice."""
    from ..services import agent_retries
    _, folder, attributes = _agent(project_id, component)
    return {"can": agent_retries.can(folder), "twice": agent_retries.done_twice(attributes)}


async def _versions(project: Any, folder: Any, file: Any) -> dict[str, Any]:
    from ..services import agent_keeping, agent_versions
    await agent_keeping.settled(folder)
    out = await asyncio.to_thread(agent_versions.state, file)
    each = [out["now"], *out["versions"]]
    names = await asyncio.to_thread(agent_versions.name_them, project_service._get_project_python_path(project), folder, [e["settings"] for e in each])
    for e, name in zip(each, names):
        e["version"] = name
    await connections.learn_default_keys(project)
    made = [str((n.data or {}).get("asset_key") or n.id) for n in project.graph.nodes]
    return {**out, "known": sorted({*made, *(agent_tools.key_of(c) for c in project.components)})}


def _agent_file(project_id: str, component: str):
    from ..services import agent_versions
    project, folder, attributes = _agent(project_id, component)
    file = agent_versions.file_of(folder, component)
    if file is None:
        raise HTTPException(status_code=404, detail="This agent has no file of its own in the project.")
    return project, folder, file, attributes


@router.get("/{project_id}/versions/{component}")
async def versions(project_id: str, component: str) -> dict[str, Any]:
    """Earlier versions of an agent, from the project's git repository. `known`: what its settings can name in the project as it is now."""
    project, folder, file, _ = _agent_file(project_id, component)
    return await _versions(project, folder, file)


@router.post("/{project_id}/versions/{component}")
async def keep_version(project_id: str, component: str) -> dict[str, Any]:
    """Keeps the agent as it is now in the project's git repository on this computer, because the person asks for it."""
    from ..services import agent_versions
    project, folder, file, attributes = _agent_file(project_id, component)
    try:
        await asyncio.to_thread(agent_versions.keep, file, str(attributes.get("asset_name_prefix") or component))
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return await _versions(project, folder, file)


class Asking(BaseModel):
    # What the others should come to it for. None: they can't ask it any more.
    about: str | None = None
    name: str = ""


@router.get("/{project_id}/asking/{component}")
def asking(project_id: str, component: str) -> dict[str, Any]:
    """Whether other agents can ask this one, and which ones it could ask."""
    from ..services import agent_asking
    project, folder, _ = _agent(project_id, component)
    return agent_asking.state(project.components, folder, component)


@router.put("/{project_id}/asking/{component}")
async def set_asking(project_id: str, component: str, request: Asking) -> dict[str, Any]:
    from ..services import agent_asking
    project, folder, _ = _agent(project_id, component)
    try:
        await agent_asking.save(project, folder, component, request.name.strip() or component, request.about)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return asking(project_id, component)


class Memory(BaseModel):
    # Where to keep it: empty for a folder of the project, or an address in cloud storage. None: where it is.
    where: str | None = None


@router.get("/{project_id}/memory")
async def memory(project_id: str) -> dict[str, Any]:
    """What this project's agents remember about people."""
    from ..services import agent_memory
    project, folder = _project(project_id)
    return await asyncio.to_thread(agent_memory.state, project.components, project_service._get_project_python_path(project), folder)


@router.put("/{project_id}/memory")
async def set_memory(project_id: str, request: Memory) -> dict[str, Any]:
    from ..services import agent_memory
    project, folder = _project(project_id)
    try:
        await agent_memory.save(project, folder, request.where)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return await memory(project_id)


@router.delete("/{project_id}/memory/{person}")
async def forget_memory(project_id: str, person: str, fact: str | None = None) -> dict[str, Any]:
    """Deletes one fact about a person, or everything."""
    from ..services import agent_memory
    project, folder = _project(project_id)
    try:
        await asyncio.to_thread(agent_memory.forget, project.components, project_service._get_project_python_path(project), folder, person, fact)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return await memory(project_id)


class Tests(BaseModel):
    tests: list[dict[str, Any]]
    looking: list[str] | None = None
    without: list[str] = []


class RunTests(BaseModel):
    # What to try when that isn't the agent as it is saved: without the tools that change something.
    attributes: dict[str, Any] | None = None
    # Only these tests.
    only: list[str] | None = None
    # Let them write, send and change things for real.
    every_tool: bool = False
    # Which of its tools only look, and which don't. Left out: that isn't known.
    looking: list[str] | None = None
    without: list[str] = []


def _looks(request: Tests | RunTests) -> list[str] | None:
    """What the step has to say about tools. None: nothing is known, so what it says stays."""
    return None if request.looking is None else agent_evals.looking_tools(request.looking, request.without) or []


class SuggestTests(BaseModel):
    # What it was given in earlier runs.
    seen: list[str] = []


@router.get("/{project_id}/tests/{component}")
async def tests(project_id: str, component: str) -> dict[str, Any]:
    """An agent's tests, how each went the last time, and whether they are running."""
    project, folder, attributes = _agent(project_id, component)
    return await agent_evals.state(project, folder, component, attributes)


@router.put("/{project_id}/tests/{component}")
async def save_tests(project_id: str, component: str, request: Tests) -> dict[str, Any]:
    project, folder, attributes = _agent(project_id, component)
    try:
        await agent_evals.save(project, folder, component, attributes, request.tests, _looks(request))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    project, folder, attributes = _agent(project_id, component)
    return await agent_evals.state(project, folder, component, attributes)


async def _ask(system: str, prompt: str) -> str:
    from .projects import _call_llm
    return await _call_llm(system, prompt)


@router.post("/{project_id}/tests/{component}/run")
async def run_tests(project_id: str, component: str, request: RunTests) -> dict[str, Any]:
    """Tries the agent on each and checks its answers. It goes on after this has answered."""
    project, folder, attributes = _agent(project_id, component)
    try:
        await agent_evals.begin(project, folder, component, attributes, request.only, request.every_tool, _looks(request), request.attributes, lambda a, text: start_try(project_id, a, text), _ask)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    project, folder, attributes = _agent(project_id, component)
    return await agent_evals.state(project, folder, component, attributes)


@router.delete("/{project_id}/tests/{component}/run")
async def stop_tests(project_id: str, component: str) -> dict[str, Any]:
    project, folder, _ = _agent(project_id, component)
    try:
        await agent_evals.stop(project, folder, component)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"ok": True}


@router.post("/{project_id}/tests/{component}/suggest")
async def suggest_tests(project_id: str, component: str, request: SuggestTests) -> dict[str, Any]:
    """Tests that AI thinks of. Saves nothing."""
    project, folder, attributes = _agent(project_id, component)
    try:
        return {"tests": await agent_tests.suggest(attributes, agent_evals.tests_of(project, folder, component), request.seen, _ask)}
    except (ValueError, RuntimeError) as e:
        raise HTTPException(status_code=502, detail=str(e))


class Decision(BaseModel):
    component: str
    step: str
    key: str
    fingerprint: str
    approved: bool
    reason: str = ""


@router.post("/{project_id}/approvals")
async def decide(project_id: str, d: Decision) -> dict[str, Any]:
    from ..services import cloud_approvals
    project, folder = _project(project_id)
    project, python = await _asking(project_id, project)
    answer = (d.component, d.step, d.key, d.fingerprint, d.approved, d.reason)
    try:
        if not await asyncio.to_thread(cloud_approvals.decide, project, folder, python, *answer):
            await asyncio.to_thread(agent_steps.decide, project, folder, *answer)
    except LookupError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"ok": True}
