"""Knowledge-base health for the designer: what the context receipt store says about the knowledge bases in a project."""

from __future__ import annotations

import asyncio
import json
import subprocess
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..services import knowledge_apps, knowledge_reader
from ..services.connections import LookupProblem
from ..services import receipt_health_service as health
from ..services import receipt_store
from ..services.project_service import project_service
from .mcp_server import require_local

router = APIRouter(prefix="/projects/{project_id}/knowledge-base", tags=["knowledge-base"])


@router.get("/health")
async def knowledge_base_health(project_id: str, asset: str | None = None, days: int = 30) -> dict[str, Any]:
    """How much each knowledge base is used and how well that goes, from the project's receipt store. Empty until something was looked up."""
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    own = next((c.attributes or {} for c in project.components if receipt_store.is_store(c)), {})
    if str(own.get("backend") or "sqlite").lower() != "sqlite":
        return {"status": "unsupported_backend", "knowledge_bases": [], "detail": f"What gets used is kept in {own.get('backend')}, which can't be shown here."}
    path = receipt_store.place(project, project_service._get_project_dir(project))

    def read() -> list[dict[str, Any]]:
        return [health.asset_health(path, a, days=max(1, days)) for a in ([asset] if asset else health.list_assets(path))]
    try:
        reports = await asyncio.to_thread(read)
    except health.ReceiptStoreUnavailable:
        reports = []
    return {"status": "ok" if reports else "empty", "knowledge_bases": reports, "detail": "" if reports else "Nothing has been looked up yet."}


class KnowledgeQuestion(BaseModel):
    asset_key: str
    op: str = "passages"  # passages: what's in it | search: the closest to `query` | warm: get ready to search
    query: str = ""


@router.post("/read")
async def read_knowledge_base(project_id: str, question: KnowledgeQuestion) -> dict[str, Any]:
    """What is in a knowledge base right now, read from its store. ``status`` is ok, empty (not built yet), busy (a run has it
    open), unsupported (this kind of store can't be read here) or error."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if question.op not in ("passages", "search", "warm") or (question.op == "search" and not question.query.strip()):
        raise HTTPException(status_code=422, detail="Type something to look for.")
    try:
        spec = knowledge_reader.knowledge_base_spec(project.components, question.asset_key)
    except LookupError as e:
        return {"status": "error", "error": str(e)}
    if spec is None:
        return {"status": "unsupported"}
    try:
        return await asyncio.to_thread(
            knowledge_reader.ask, project_service._get_project_python_path(project), project_service._get_project_dir(project),
            {"op": question.op, "query": question.query.strip()[:2000], "spec": spec})
    except knowledge_reader.WorkerError as e:
        return {"status": "error", "error": str(e)}


async def _outside(project_id: str, tool: str) -> tuple[str, dict[str, Any], dict[str, Any], str | None]:
    """(what apps call it, what an app here runs, what a teammate's app runs, why a teammate can't)"""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    folder, python = project_service._get_project_dir(project), project_service._get_project_python_path(project)
    try:
        server, component_id, settings = await asyncio.to_thread(knowledge_apps.server_of, project, tool, python, folder)
        name = knowledge_apps.name_for(project.name, str(settings.get("knowledge_base") or settings.get("graph_name") or tool))
        why = knowledge_apps.why_only_here(server)
        return name, knowledge_apps.here(server, folder, python), {} if why else knowledge_apps.there(server, component_id, settings, folder), why
    except LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/outside/{tool}")
async def outside(project_id: str, tool: str, request: Request) -> dict[str, Any]:
    """The AI apps on this computer and whether they have this knowledge base, and what to paste into any other app."""
    require_local(request)
    name, entry, team, why = await _outside(project_id, tool)

    def paste(what: dict[str, Any]) -> str:
        return json.dumps({"mcpServers": {name: what}}, indent=2, ensure_ascii=False)
    return {"name": name, "apps": await asyncio.to_thread(knowledge_apps.listed, name, entry), "paste": paste(entry), "team": paste(team) if team else None, "only_here": why}


class OutsideChange(BaseModel):
    connect: bool


@router.put("/outside/{tool}/{app}")
async def change_outside(project_id: str, tool: str, app: str, body: OutsideChange, request: Request) -> dict[str, Any]:
    require_local(request)
    if app not in knowledge_apps.APPS:
        raise HTTPException(status_code=404, detail="Designer doesn't know that app.")
    name, entry, _team, _why = await _outside(project_id, tool)
    try:
        said = await asyncio.to_thread(knowledge_apps.change, app, name, entry, body.connect)
    except (OSError, ValueError, subprocess.TimeoutExpired) as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return {"message": said, "apps": await asyncio.to_thread(knowledge_apps.listed, name, entry)}
