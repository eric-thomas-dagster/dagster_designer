"""Agents: the settings of the library components they use, and what they wait for a person to approve."""
import asyncio
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from ..services import agent_steps, agent_tools, agent_try, connections
from ..services import test_run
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


async def start_try(project_id: str, attributes: dict[str, Any], text: str) -> str:
    """Raises ValueError, in words for the person, when there is nothing to try it with."""
    from ..services.genie_service import fetch_manifest
    project, folder = _project(project_id)
    source = agent_try.source_for(attributes, text, lambda asset: test_run.saved_rows(project_id, asset))
    await connections.learn_default_keys(project)
    known = [{"type": c.component_type, "attributes": dict(c.attributes or {}), "key": agent_tools.key_of(c)} for c in project.components]
    changes_rows = [c["component_type"] for c in (await fetch_manifest()).get("components", []) if c.get("category") == "transformation" and c.get("component_type")]
    return agent_try.start(project_id, project_service._get_project_python_path(project), folder,
                           {"attributes": attributes, "source": source, "text": text, "resources": known, "components_that_run": changes_rows})


@router.post("/{project_id}/try")
async def try_agent(project_id: str, request: Try) -> dict[str, Any]:
    try:
        return {"id": await start_try(project_id, request.attributes, request.text)}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/try/{job_id}")
async def try_status(job_id: str) -> dict[str, Any]:
    found = agent_try.status(job_id)
    if found is None:
        raise HTTPException(status_code=404, detail="That try isn't there any more. Start it again.")
    return found


@router.delete("/try/{job_id}")
async def stop_try(job_id: str) -> dict[str, Any]:
    await asyncio.to_thread(agent_try.stop, job_id)
    return {"ok": True}


@router.get("/{project_id}/deployed")
async def deployed(project_id: str) -> dict[str, Any]:
    """The agents in a Dagster+ deployment, with enough of their steps to draw them."""
    from ..services import live_resources
    from ..services.dagster_plus_client import AGENT_TAGS_QUERY, AGENTS_QUERY, DagsterPlusError, query
    from ..services.dagster_plus_token import project_token
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    where = (project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project))
    try:
        found, resources = await asyncio.gather(
            query(*where, AGENT_TAGS_QUERY, region=project.dagster_plus_region),
            query(*where, live_resources.RESOURCES_QUERY, region=project.dagster_plus_region), return_exceptions=True)
        if isinstance(found, BaseException):
            raise found
        keys = [{"path": n["assetKey"]["path"]} for n in found.get("assetNodes") or [] if agent_steps.is_agent(n)]
        data = await query(*where, AGENTS_QUERY, {"keys": keys}, region=project.dagster_plus_region) if keys else {}
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))
    # Without the resources an agent is drawn all the same, only without what it uses.
    return {"agents": agent_steps.deployed_agents(data.get("assetNodes") or [], None if isinstance(resources, BaseException) else resources)}


@router.get("/{project_id}/deployed/last-run")
async def deployed_last_run(project_id: str, asset: list[str] = Query(...)) -> dict[str, Any]:
    """What the steps of one deployed agent did the last time it ran. `asset`: the assets it saves."""
    from ..services import plus_change, plus_live
    from ..services.dagster_plus_client import DagsterPlusError
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    try:
        found = await plus_change._ask(project, plus_live._RESULT, None, {"keys": [{"path": a.split("/")} for a in asset]})
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))
    return {"last": agent_steps.last_run(found.get("assetNodes") or [])}


@router.get("/{project_id}/approvals")
async def approvals(project_id: str) -> dict[str, Any]:
    project, folder = _project(project_id)
    return {"approvals": await asyncio.to_thread(agent_steps.waiting, project, folder)}


class Decision(BaseModel):
    component: str
    step: str
    key: str
    fingerprint: str
    approved: bool
    reason: str = ""


@router.post("/{project_id}/approvals")
async def decide(project_id: str, d: Decision) -> dict[str, Any]:
    project, folder = _project(project_id)
    try:
        await asyncio.to_thread(agent_steps.decide, project, folder, d.component, d.step, d.key, d.fingerprint, d.approved, d.reason)
    except LookupError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"ok": True}
