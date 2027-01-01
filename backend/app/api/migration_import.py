"""File > Import from...: turn another tool's export into a Dagster project with the matching migration skill in Claude Code.

GET  /migration-import/sources   the tools Designer can import from, and what each one expects
GET  /migration-import/status    whether the chosen AI program can do it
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

from ..services.claude_code_planner import planner_env
from ..services import ai_fix_service, ai_program, community_skill_service, dagster_ai_service
from ..services import migration_import_service as svc
from ..services import shared_python
from ..services.asset_introspection_service import asset_introspection_service, invalidate_project_caches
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


class ImportStatus(BaseModel):
    can_run: bool
    reason: str | None = None
    # Who does it, by name, for the page's wording.
    program: str = "Claude Code"
    # Whether the window asks which Claude does it: not for another program, nor when a model is set for this computer.
    picks_model: bool = False


class RunRequest(BaseModel):
    source: str
    input_path: str
    target: Literal["new", "existing"] = "new"
    project_name: str = ""
    project_id: str | None = None
    extra_instructions: str = Field("", max_length=4000)
    # Which Claude does it, when Claude Code does the work. Another program uses the model chosen in its own settings.
    model: str | None = Field(None, pattern=r"^claude-[a-z0-9-]{1,60}$")


@router.get("/sources", response_model=list[SourceInfo])
async def list_sources() -> list[SourceInfo]:
    return [
        SourceInfo(id=s.id, label=s.label, skill=s.skill, input_kind=s.input_kind, extensions=list(s.extensions), expects=s.expects)
        for s in svc.SOURCES.values()
    ]


@router.get("/status", response_model=ImportStatus)
async def import_status() -> ImportStatus:
    if other := ai_program.worker():
        reason = await asyncio.to_thread(ai_program.cannot_work, other)
        return ImportStatus(can_run=not reason, reason=reason, program=ai_program.name(other))
    found = bool(dagster_ai_service.find_claude_cli())
    return ImportStatus(can_run=found, reason=None if found else NOT_INSTALLED, picks_model=not svc.model_is_set())


def _event(**kw) -> str:
    return json.dumps({"type": "designer", **kw}) + "\n"


@router.post("/run")
async def run_import(req: RunRequest):
    try:
        source = svc.get_source(req.source)
        input_path = svc.check_input(source, req.input_path)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    other = ai_program.worker()
    if other and (reason := await asyncio.to_thread(ai_program.cannot_work, other)):
        raise HTTPException(status_code=400, detail=reason)
    called = ai_program.name(other or "claude")
    claude_bin = None if other else dagster_ai_service.find_claude_cli()
    if not claude_bin and not other:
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
            raise HTTPException(status_code=409, detail="AI is already working on that project.")
    else:
        if not req.project_name.strip():
            raise HTTPException(status_code=400, detail="Name the new project.")
        pkg = svc.package_name(req.project_name)
        lock = asyncio.Lock()

    async def _gen():
        async with lock:
            work = svc.new_work_dir()
            out = work / pkg  # create-dagster names the package after its folder
            yield _event(event="started", source=source.id, skill=source.skill, work_dir=str(work))
            try:
                yield _event(event="stage", message="Copying the export into a scratch folder…")
                staged = await asyncio.to_thread(svc.stage_input, input_path, work)
                beside = ""
                if source.id == "airflow":
                    brought, unknown = await asyncio.to_thread(shared_python.bring_along, input_path, staged)
                    beside = shared_python.note(brought, unknown, pkg)
                    if brought:
                        yield _event(event="stage", message=shared_python.told(brought))

                yield _event(event="stage", message=f"Getting the instructions for {source.label}, and an empty project ready…")
                env = svc.run_env(await asyncio.to_thread(dagster_ai_service.sign_in_env, planner_env(dict(os.environ))))
                _, before = await asyncio.gather(
                    community_skill_service.install(source.skill, svc.SKILL_MAX_FILES, work / ".claude" / "skills"),
                    asyncio.to_thread(svc.prepare_project, out, planner_env(dict(os.environ)), svc.packages_for(source, staged)),
                )
                data = await asyncio.to_thread(svc.keep_data, source, staged, out) if before is not None else []
                if source.data_env:
                    env[source.data_env] = (out / svc.DATA_FOLDER).as_posix()

                extra = req.extra_instructions
                if source.id == "dbt_cloud" and before is not None:
                    extra = await asyncio.to_thread(svc.keep_dbt_projects, extra, out, pkg)
                prompt = svc.build_prompt(
                    source, target=req.target, input_path=staged, out=out, pkg=pkg,
                    project_dir=project_dir, extra=extra, prepared=before is not None, with_tools=bool(other), data=data, beside=beside,
                )
                if other and before is None:
                    raise RuntimeError("The empty project couldn't be made. Check the internet connection and try again.")
                add_dirs = [project_dir] if project_dir else []
                yield _event(event="stage", message=f"{called} is reading the export and rewriting it…")
                returncode = None

                async def check_existing():
                    invalidate_project_caches(project.id)
                    return await asset_introspection_service.validate_project_defs_async(project)

                lines = svc.stream_with_tools(
                    other, source, prompt, work=work, out=out, project_dir=project_dir, check_existing=check_existing,
                ) if other else ai_fix_service.stream_task(
                    claude_bin, work, "build", prompt, env,
                    cli_args=svc.build_cli_args(prompt, add_dirs=add_dirs, model=req.model),
                    timeout=svc.RUN_TIMEOUT_SECONDS,
                )
                async for line in lines:
                    try:
                        evt = json.loads(line)
                    except ValueError:
                        evt = None
                    if isinstance(evt, dict) and evt.get("type") == "designer" and evt.get("event") == "finished":
                        returncode = evt.get("returncode")
                    yield line + "\n"

                if req.target == "existing":
                    await asyncio.to_thread(svc.keep_data, source, staged, project_dir)
                    await asyncio.to_thread(svc.point_to_data, source, project_dir)
                    yield _event(event="imported", project_id=project.id, target="existing")
                    return
                root = svc.find_project_root(out)
                if root is None or not svc.was_written(out, before):
                    yield json.dumps({
                        "type": "designer_error",
                        "detail": f"{called} finished without writing a Dagster project"
                                  + (f" (exit code {returncode})" if returncode else "")
                                  + f". The scratch folder is kept at {work} for a look.",
                    }) + "\n"
                    return
                yield _event(event="stage", message="Creating the Designer project and installing its dependencies…")
                shutil.rmtree(root / ".venv", ignore_errors=True)
                if before is None:
                    await asyncio.to_thread(svc.keep_data, source, staged, root)
                new_project = await asyncio.to_thread(project_service.import_project, str(root))
                await asyncio.to_thread(svc.point_to_data, source, project_service._get_project_dir(new_project))
                new_project.name = req.project_name.strip()
                new_project.description = f"Imported from {source.label} ({input_path.name})"
                project_service._save_project(new_project)
                shutil.rmtree(work, ignore_errors=True)
                yield _event(event="imported", project_id=new_project.id, target="new")
            except Exception as e:  # surface instead of a silently truncated stream
                yield json.dumps({"type": "designer_error", "detail": str(e)}) + "\n"

    return StreamingResponse(_gen(), media_type="application/x-ndjson")
