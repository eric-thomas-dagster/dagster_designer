"""Explain or fix a project's validation errors with Claude Code + the
dagster-expert skill (see services/ai_fix_service.py for the safety model)."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..core.uv_binary import env_with_bundled_uv_on_path, project_subprocess_env
from ..services import ai_fix_service as svc
from ..services import ai_program, dagster_ai_service, genie_service, program_worker
from ..services.asset_introspection_service import asset_introspection_service, invalidate_project_caches
from ..services.project_service import project_service

router = APIRouter(tags=["ai-fix"])


class AiFixStatus(BaseModel):
    claude_found: bool
    skill_installed: bool
    can_run: bool
    reason: str | None = None
    # Who does it, by name, for the page's wording.
    program: str = "Claude Code"


class AiFixRunRequest(BaseModel):
    mode: svc.Mode
    error_text: str = ""
    # mode="build": what the user asked for. error_text then carries why the catalog planner couldn't do it (optional).
    task: str = ""


class ChangedFile(BaseModel):
    path: str
    status: str  # modified | added | deleted
    diff: str


class AiFixResult(BaseModel):
    changes: list[ChangedFile]
    valid: bool
    validation_error: str | None = None


def _local_project(project_id: str):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=400, detail="AI fix is only available for local projects.")
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")
    return project, project_dir


@router.get("/ai-fix/status", response_model=AiFixStatus)
async def ai_fix_status() -> AiFixStatus:
    if other := ai_program.worker():
        reason = await asyncio.to_thread(ai_program.cannot_work, other)
        return AiFixStatus(claude_found=False, skill_installed=False, can_run=not reason, reason=reason, program=ai_program.name(other))
    st = await dagster_ai_service.status()
    found, installed = st["cli_available"], st["dagster_expert_installed"]
    reason = None
    if not found:
        reason = "Claude Code isn't installed (or isn't on the PATH Designer can see)."
    elif not installed:
        reason = "The dagster-expert skill isn't installed in Claude Code yet."
    return AiFixStatus(claude_found=found, skill_installed=installed, can_run=found and installed, reason=reason)


async def _with_tools(program: str, project, project_dir: Path, mode: svc.Mode, prompt: str):
    """Codex, Vibe or OpenCode does it through Designer's own tools. They can change only what a snapshot covers, so Undo always undoes all of it."""
    async def check(_args) -> str:
        invalidate_project_caches(project.id)
        ok, error = await asset_introspection_service.validate_project_defs_async(project)
        return "OK: the project loads." if ok else f"The project doesn't load:\n{error}"

    try:
        components = (await genie_service.fetch_manifest())["components"]
    except Exception:  # offline: it can still read the project and put it right
        components = []
    folder = program_worker.Folder("", project_dir, writable=mode != "explain", only=tuple(svc.TRACKED_ROOTS))
    async for line in program_worker.stream(
        program, svc.prompt_for_tools(prompt), [folder], change=mode != "explain", components=components, timeout=svc.RUN_TIMEOUT_SECONDS,
        check=program_worker.Tool("Load the project and say whether that works, with the error if not.", check, "Checking the project"),
    ):
        yield line


@router.post("/projects/{project_id}/ai-fix/run")
async def ai_fix_run(project_id: str, req: AiFixRunRequest):
    """Newline-delimited JSON: Designer events ({"type":"designer",...}) wrapped
    around the CLI's own stream-json lines. For mode=fix the first event carries
    the snapshot id needed by /result, /undo and /keep."""
    project, project_dir = _local_project(project_id)
    if req.mode == "build":
        if not req.task.strip():
            raise HTTPException(status_code=400, detail="Nothing to build: no task was given.")
    elif not req.error_text.strip():
        raise HTTPException(status_code=400, detail="No validation error text to work from.")
    other = ai_program.worker()
    if other and (reason := await asyncio.to_thread(ai_program.cannot_work, other)):
        raise HTTPException(status_code=400, detail=reason)
    claude_bin = None if other else dagster_ai_service.find_claude_cli()
    if not claude_bin and not other:
        raise HTTPException(status_code=400, detail="Claude Code CLI not found.")
    lock = svc.project_lock(project_id)
    if lock.locked():
        raise HTTPException(status_code=409, detail="An AI fix is already running for this project.")

    # `dg` must resolve to the project's own venv; NOT fast_load -- the agent runs
    # `dg check defs`, which needs the whole component registry.
    env = await asyncio.to_thread(dagster_ai_service.sign_in_env, env_with_bundled_uv_on_path(project_subprocess_env(project_dir)))
    env["DAGSTER_HOME"] = str(project_dir / ".designer_dagster_home")
    prompt = svc.build_prompt(
        req.mode, req.error_text, project.name,
        project_service.get_project_root_module(project),
        getattr(project, "component_install_mode", None) or "as_package",
        task=req.task,
    )

    async def _gen():
        async with lock:
            snapshot_id = None
            if req.mode in ("fix", "build"):
                snapshot_id = svc.create_snapshot(project_id, project_dir)
            yield json.dumps({"type": "designer", "event": "started", "mode": req.mode, "snapshot_id": snapshot_id}) + "\n"
            try:
                lines = _with_tools(other, project, project_dir, req.mode, prompt) if other else svc.stream_task(claude_bin, project_dir, req.mode, prompt, env)
                async for line in lines:
                    yield line + "\n"
            except Exception as e:  # surface instead of a silently truncated stream
                yield json.dumps({"type": "designer_error", "detail": str(e)}) + "\n"

    return StreamingResponse(_gen(), media_type="application/x-ndjson")


def _snapshot_or_404(project_id: str, snapshot_id: str) -> None:
    try:
        svc._snapshot_dir(project_id, snapshot_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.get("/projects/{project_id}/ai-fix/{snapshot_id}/result", response_model=AiFixResult)
async def ai_fix_result(project_id: str, snapshot_id: str) -> AiFixResult:
    """What the fix changed, plus a fresh validation of the result."""
    project, project_dir = _local_project(project_id)
    _snapshot_or_404(project_id, snapshot_id)
    changes = svc.diff_snapshot(project_id, project_dir, snapshot_id)
    invalidate_project_caches(project_id)
    ok, error = await asset_introspection_service.validate_project_defs_async(project)
    return AiFixResult(changes=[ChangedFile(**c) for c in changes], valid=bool(ok), validation_error=error)


@router.post("/projects/{project_id}/ai-fix/{snapshot_id}/undo")
async def ai_fix_undo(project_id: str, snapshot_id: str):
    project, project_dir = _local_project(project_id)
    _snapshot_or_404(project_id, snapshot_id)
    touched = svc.restore_snapshot(project_id, project_dir, snapshot_id)
    invalidate_project_caches(project_id)
    return {"restored": touched}


@router.post("/projects/{project_id}/ai-fix/{snapshot_id}/keep")
async def ai_fix_keep(project_id: str, snapshot_id: str):
    """Accept the changes: refresh the project's graph from the fixed code, then
    drop the snapshot."""
    project, project_dir = _local_project(project_id)
    _snapshot_or_404(project_id, snapshot_id)
    svc.discard_snapshot(project_id, snapshot_id)
    invalidate_project_caches(project_id)
    return {"kept": True}
