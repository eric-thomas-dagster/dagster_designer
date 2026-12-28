"""File > Import from...: turn another tool's export into a Dagster project with the matching migration skill in Claude Code.

GET  /migration-import/sources   the tools Designer can import from, and what each one expects
GET  /migration-import/status    whether Claude Code is installed (and which skills are already there)
POST /migration-import/run       newline-delimited JSON: Designer events around Claude Code's own stream-json lines
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
from typing import Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from ..core.uv_binary import env_with_bundled_uv_on_path
from ..services import ai_fix_service, community_skill_service, dagster_ai_service
from ..services import migration_import_service as svc
from ..services.project_service import project_service

router = APIRouter(prefix="/migration-import", tags=["migration-import"])

NOT_INSTALLED = (
    "Claude Code isn't installed (or isn't on the PATH Designer can see). Import from another tool runs the migration skill in "
    "your own Claude Code: install it from https://claude.com/claude-code, sign in once in a terminal, then try again."
)


class SourceInfo(BaseModel):
    id: str
    label: str
    skill: str
    input_kind: str
    extensions: list[str]
    expects: str
    skill_installed: bool


class ImportStatus(BaseModel):
    claude_found: bool
    reason: str | None = None


class RunRequest(BaseModel):
    source: str
    input_path: str
    target: Literal["new", "existing"] = "new"
    project_name: str = ""
    project_id: str | None = None
    extra_instructions: str = Field("", max_length=4000)


@router.get("/sources", response_model=list[SourceInfo])
async def list_sources() -> list[SourceInfo]:
    return [
        SourceInfo(
            id=s.id, label=s.label, skill=s.skill, input_kind=s.input_kind, extensions=list(s.extensions), expects=s.expects,
            skill_installed=community_skill_service.installed(s.skill),
        )
        for s in svc.SOURCES.values()
    ]


@router.get("/status", response_model=ImportStatus)
async def import_status() -> ImportStatus:
    found = bool(dagster_ai_service.find_claude_cli())
    return ImportStatus(claude_found=found, reason=None if found else NOT_INSTALLED)


def _event(**kw) -> str:
    return json.dumps({"type": "designer", **kw}) + "\n"


@router.post("/run")
async def run_import(req: RunRequest):
    try:
        source = svc.get_source(req.source)
        input_path = svc.check_input(source, req.input_path)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    claude_bin = dagster_ai_service.find_claude_cli()
    if not claude_bin:
        raise HTTPException(status_code=400, detail=NOT_INSTALLED)

    project = project_dir = None
    if req.target == "existing":
        project = project_service.get_project(req.project_id or "")
        if not project:
            raise HTTPException(status_code=404, detail="Choose the project to import into.")
        if getattr(project, "is_dagster_plus", False):
            raise HTTPException(status_code=400, detail="Import into a local project, not a Dagster+ one.")
        project_dir = project_service._get_project_dir(project)
        if not project_dir.exists():
            raise HTTPException(status_code=404, detail="That project's folder is missing.")
        pkg = project_service.get_project_root_module(project)
        lock = ai_fix_service.project_lock(project.id)
        if lock.locked():
            raise HTTPException(status_code=409, detail="Claude Code is already working on that project.")
    else:
        if not req.project_name.strip():
            raise HTTPException(status_code=400, detail="Name the new project.")
        pkg = svc.package_name(req.project_name)
        lock = asyncio.Lock()

    async def _gen():
        async with lock:
            work = svc.new_work_dir()
            out = work / "project"
            yield _event(event="started", source=source.id, skill=source.skill, work_dir=str(work))
            try:
                yield _event(event="stage", message="Copying the export into a scratch folder…")
                staged = await asyncio.to_thread(svc.stage_input, input_path, work)

                yield _event(event="stage", message=f"Installing the {source.skill} skill into Claude Code…")
                await community_skill_service.install(source.skill, svc.SKILL_MAX_FILES)
                skill_dir = community_skill_service.skill_dir(source.skill)

                prompt = svc.build_prompt(
                    source, target=req.target, input_path=staged, out=out, pkg=pkg, skill_dir=skill_dir,
                    project_dir=project_dir, extra=req.extra_instructions,
                )
                add_dirs = [skill_dir] + ([project_dir] if project_dir else [])
                env = await asyncio.to_thread(dagster_ai_service.sign_in_env, env_with_bundled_uv_on_path(dict(os.environ)))
                yield _event(event="stage", message=f"Running {svc.skill_command(source)} in Claude Code…")
                returncode = None
                async for line in ai_fix_service.stream_task(
                    claude_bin, work, "build", prompt, env,
                    cli_args=svc.build_cli_args(source, prompt, add_dirs=add_dirs),
                    timeout=svc.RUN_TIMEOUT_SECONDS,
                ):
                    try:
                        evt = json.loads(line)
                    except ValueError:
                        evt = None
                    if isinstance(evt, dict) and evt.get("type") == "designer" and evt.get("event") == "finished":
                        returncode = evt.get("returncode")
                    yield line + "\n"

                if req.target == "existing":
                    yield _event(event="imported", project_id=project.id, target="existing")
                    return
                root = svc.find_project_root(out)
                if root is None:
                    yield json.dumps({
                        "type": "designer_error",
                        "detail": "Claude Code finished without writing a Dagster project"
                                  + (f" (exit code {returncode})" if returncode else "")
                                  + f". The scratch folder is kept at {work} for a look.",
                    }) + "\n"
                    return
                yield _event(event="stage", message="Creating the Designer project and installing its dependencies…")
                shutil.rmtree(root / ".venv", ignore_errors=True)
                new_project = await asyncio.to_thread(project_service.import_project, str(root))
                new_project.name = req.project_name.strip()
                new_project.description = f"Imported from {source.label} ({input_path.name})"
                project_service._save_project(new_project)
                shutil.rmtree(work, ignore_errors=True)
                yield _event(event="imported", project_id=new_project.id, target="new")
            except Exception as e:  # surface instead of a silently truncated stream
                yield json.dumps({"type": "designer_error", "detail": str(e)}) + "\n"

    return StreamingResponse(_gen(), media_type="application/x-ndjson")
