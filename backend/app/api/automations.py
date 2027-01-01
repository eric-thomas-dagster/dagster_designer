"""The schedules and sensors of a project, on this computer or live on Dagster+: whether each is on, turning it on or off, and when it runs."""
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from ..services import automations
from ..services.project_service import project_service

router = APIRouter(prefix="/automations", tags=["automations"])


class Turn(BaseModel):
    kind: Literal["schedule", "sensor"]
    name: str
    code_location: str | None = None
    on: bool


class When(BaseModel):
    name: str
    code_location: str
    now: str | None = None
    cron: str
    timezone: str | None = None


def _project(project_id: str) -> Any:
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


async def _found(project: Any, as_loaded: bool = False) -> list[dict[str, Any]]:
    try:
        return await automations.found(project, as_loaded)
    except automations.Unavailable as e:
        raise HTTPException(status_code=503, detail=str(e)) from None


@router.get("/{project_id}")
async def listed(project_id: str) -> dict[str, Any]:
    rows = await _found(_project(project_id))
    return {"automations": [{**{k: v for k, v in r.items() if not k.startswith("_")}, "code_location": r["_where"]["repositoryLocationName"], "repository": r["_where"]["repositoryName"]} for r in rows]}


@router.get("/{project_id}/past")
async def past(project_id: str, kind: Literal["schedule", "sensor"], name: str, code_location: str, repository: str, every: bool = False) -> dict[str, Any]:
    try:
        return await automations.past(_project(project_id), kind, name, code_location, repository, every)
    except automations.Unavailable as e:
        raise HTTPException(status_code=503, detail=str(e)) from None


@router.get("/{project_id}/tasks")
async def tasks(project_id: str, job: str, code_location: str | None = None) -> dict[str, Any]:
    try:
        return {"tasks": await automations.tasks(_project(project_id), job, code_location)}
    except automations.Unavailable as e:
        raise HTTPException(status_code=503, detail=str(e)) from None


@router.get("/{project_id}/timeline")
async def timeline(project_id: str, days: int = Query(1, ge=1, le=7)) -> dict[str, Any]:
    try:
        return {"past": await automations.timeline(_project(project_id), days)}
    except automations.Unavailable as e:
        raise HTTPException(status_code=503, detail=str(e)) from None


@router.post("/{project_id}/turn")
async def turn(project_id: str, body: Turn) -> dict[str, bool]:
    project = _project(project_id)
    one = None
    for as_loaded in (True, False):  # Dagster mostly knows it already, also while it is still loading a change to it
        one = next((r for r in await _found(project, as_loaded) if (r["kind"], r["name"]) == (body.kind, body.name)
                    and body.code_location in (None, r["_where"]["repositoryLocationName"])), None)
        if one:
            break
    if one is None:
        raise HTTPException(status_code=404, detail=f"There is no {body.kind} called '{body.name}' any more.")
    try:
        return {"on": one["on"] if one["on"] == body.on else await automations.turn(project, one, body.on)}
    except automations.Unavailable as e:
        raise HTTPException(status_code=409, detail=str(e)) from None


@router.post("/{project_id}/when")
async def when(project_id: str, body: When) -> dict[str, Any]:
    """Another time for a live schedule, as a pull request."""
    from ..services import plus_live
    from ..services.mcp_tools import ToolError
    project = _project(project_id)
    if not project.is_dagster_plus:
        raise HTTPException(status_code=400, detail="This project is on this computer. Change the schedule's own settings.")
    try:
        sent = await plus_live.change_when(project, body.code_location, body.name, body.now, body.cron, body.timezone)
    except ToolError as e:
        raise HTTPException(status_code=409, detail=str(e)) from None
    return {"pull_request": sent["pull_request"], "number": sent["number"]}
