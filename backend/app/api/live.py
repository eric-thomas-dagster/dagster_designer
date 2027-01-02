"""Live refresh and opening projects from the OS.

- GET  /projects/{id}/watch           server-sent events: batches of files changed in the project's folder outside Designer.
- POST /projects/{id}/sync-from-disk  apply such a batch to the stored component list (see services/disk_sync.py).
- POST /projects/resolve-folder       which project a folder on disk is (see services/open_folder.py).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from ..core.config import settings
from ..services import disk_sync, project_watcher
from ..services.open_folder import resolve_folder
from ..services.project_service import project_service
from ..services.local_only import local_only

router = APIRouter(prefix="/projects", tags=["live"])


def _sse(event: str, data) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


@router.get("/{project_id}/watch")
async def watch_project(project_id: str, request: Request):
    """Stream outside changes to the project's files. Events: `ready` once watching, `changes` ({"changes": [{kind, path}]}; first what was added while the project was closed),
    `agent` while a connected AI builds or tries one (project_watcher.show_agent),
    `unavailable` if the folder can't be watched; a comment line every few seconds keeps the connection alive."""
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    if getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=404, detail="A Dagster+ project has no local folder to watch")
    root = project_service._get_project_dir(project)
    if not root.is_dir():
        raise HTTPException(status_code=404, detail="This project has no folder on this machine")

    async def stream():
        yield _sse("ready", {"path": str(root)})
        try:
            if changes := await asyncio.to_thread(disk_sync.missed, project_service, project):
                yield _sse("changes", {"changes": changes})
            async for batch in project_watcher.watch_project(project_id, root, request.is_disconnected):
                if batch is None:
                    yield ": keep-alive\n\n"
                    continue
                for seen in (c for c in batch if c["kind"] == "agent"):
                    yield _sse("agent", {k: v for k, v in seen.items() if k not in ("kind", "path")})
                if changes := [c for c in batch if c["kind"] != "agent"]:
                    yield _sse("changes", {"changes": changes})
        except Exception as e:  # e.g. the OS ran out of watches; the page falls back to refreshing on focus
            yield _sse("unavailable", {"reason": str(e)})

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


class SyncFromDiskRequest(BaseModel):
    changes: list[dict] = Field(default_factory=list, description="A batch from /watch: [{kind, path}]")


@router.post("/{project_id}/sync-from-disk", dependencies=[Depends(local_only)])
async def sync_from_disk(project_id: str, request: SyncFromDiskRequest):
    """Add, update or remove the components whose defs.yaml the batch names. Returns what changed."""
    project, summary = disk_sync.sync_components(project_service, project_id, request.changes)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return summary


class ResolveFolderRequest(BaseModel):
    path: str


@router.post("/resolve-folder")
async def resolve_project_folder(request: ResolveFolderRequest):
    try:
        return resolve_folder(Path(settings.projects_dir), request.path)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class RowsOf(BaseModel):
    table: str = Field(pattern=r"^[^;'\"\s]+$", max_length=400)
    key: str


@router.get("/{project_id}/live-rows/keys")
def live_rows_keys(project_id: str) -> dict:
    """The database addresses a live table could be read with. Never their values."""
    from ..services import live_rows
    return {"keys": live_rows.keys(project_id)}


@router.get("/{project_id}/live-rows/table")
async def live_table(project_id: str, asset_key: str) -> dict:
    """The table a live step says it makes, or null."""
    from ..services import live_rows
    from ..services.dagster_plus_client import DagsterPlusError
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    try:
        return {"table": await live_rows.table_of(project, asset_key)}
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/live-rows")
async def read_live_rows(project_id: str, body: RowsOf) -> dict:
    """The first rows of a table a live project made. It only reads."""
    from ..services import live_rows
    try:
        return await live_rows.read(project_id, body.table, body.key)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
