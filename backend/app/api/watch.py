"""Watch a database: list its tables through a saved connection, suggest checks, and save them with when they run."""
import asyncio
import shutil
from typing import Any

import yaml
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..services import connections, step_undo, watch
from ..services.project_service import project_service

router = APIRouter(prefix="/watch", tags=["watch"])
MOST_AT_ONCE = 200


def _project(project_id: str):
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="That project isn't there any more.")
    return project


def _connection(project, connection: str):
    found = next((c for c in project.components if connections.is_connection(c) and connections.key_of(c) == connection), None)
    if found is None or connections._family(found) not in connections.WATCHABLE:
        raise HTTPException(status_code=404, detail="That connection isn't there any more.")
    return found


@router.get("/{project_id}")
async def databases(project_id: str) -> dict[str, Any]:
    """The project's databases that can be watched, with what is watched in each already."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    return {"databases": [{**watch.watched(project, connections.key_of(c)), "service": connections.title_of(c)}
                          for c in project.components if connections.is_connection(c) and connections._family(c) in connections.WATCHABLE]}


class LookRequest(BaseModel):
    connection: str
    tables: list[dict[str, Any]]


async def _ask(project, connection: str, what: str, inside: Any = "") -> tuple[str, list[dict[str, Any]]]:
    try:
        return await connections.ask_to_watch(project, connection, what, inside)
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{project_id}/tables")
async def tables(project_id: str, connection: str) -> dict[str, Any]:
    project = _project(project_id)
    await connections.learn_default_keys(project)
    _connection(project, connection)
    _, found = await _ask(project, connection, "overview")
    return {"tables": found, "very_large": watch.VERY_LARGE}


@router.post("/{project_id}/look")
async def look(project_id: str, request: LookRequest) -> dict[str, Any]:
    """What to check in each table, from what its data looks like now."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    _connection(project, request.connection)
    inside = [{k: t.get(k) for k in ("schema", "name", "rows")} for t in request.tables]
    _, found = await _ask(project, request.connection, "profile", inside)
    before = {(t["schema"], t["name"]): t["checks"] for t in watch.watched(project, request.connection)["tables"]}
    out = []
    for t in found:
        saved = before.get((t["schema"], t["name"]))
        if "error" in t:
            out.append({"schema": t["schema"], "name": t["name"], "error": t["error"], "checks": saved or []})
        else:
            checks = watch.suggest(t)
            checks = checks if saved is None else watch.with_saved(checks, saved)
            out.append({"schema": t["schema"], "name": t["name"], "rows": t["rows"], "looked_at": t["looked_at"], "checks": checks})
        for c in out[-1]["checks"]:
            c["text"] = watch.words(c)
    return {"tables": out}


class SaveRequest(BaseModel):
    connection: str
    tables: list[dict[str, Any]]
    cron: str = "0 7 * * *"
    timezone: str = "UTC"


def _write(project, project_dir, step: str, attributes: dict[str, Any] | None) -> None:
    """A step's new settings, or the step gone (None)."""
    folder = next(iter([*project_dir.glob(f"src/*/defs/{step}"), *project_dir.glob(f"*/defs/{step}")]), None)
    if attributes is None:
        project.components = [c for c in project.components if c.id != step]
        if folder:
            shutil.rmtree(folder)
        return
    project.components = [c.model_copy(update={"attributes": attributes}) if c.id == step else c for c in project.components]
    if folder:
        f = folder / "defs.yaml"
        doc = yaml.safe_load(f.read_text(encoding="utf-8")) or {}
        doc["attributes"] = attributes
        f.write_text(yaml.safe_dump(doc, sort_keys=False, allow_unicode=True), encoding="utf-8")


@router.post("/{project_id}/save")
async def save(project_id: str, request: SaveRequest) -> dict[str, Any]:
    """Everything watched through one connection, replacing what was there. No tables: stop watching it."""
    from .projects import PutBackRequest, _put_back, _steps_lock, _validation_headline, refresh_project_assets
    from .templates_registry import BatchInstallItem, BatchInstallRequest, install_components_batch

    if len(request.tables) > MOST_AT_ONCE:
        raise HTTPException(status_code=400, detail=f"That's {len(request.tables)} tables. Pick up to {MOST_AT_ONCE}, so the checks finish in a reasonable time.")
    async with _steps_lock(project_id):
        project = _project(project_id)
        await connections.learn_default_keys(project)
        component = _connection(project, request.connection)
        kind = connections._DATABASES[connections._family(component)]
        checks_before = [f"{t['key']}:{c['id']}" for t in watch.watched(project, request.connection)["tables"] for c in t["checks"]]
        settings = watch.settings_for(project, request.connection, kind, request.tables, request.cron, request.timezone)
        run = settings.get(watch.SCHEDULE, {}).get("asset_check_keys", [])
        names = watch.step_names(request.connection)
        project_dir = project_service._get_project_dir(project)
        before = await asyncio.to_thread(step_undo.snapshot, project, project_dir)

        new = []
        for part, step in names.items():
            there = watch._find(project, step, part) is not None
            if there:
                _write(project, project_dir, step, settings.get(part))
            elif part in settings:
                new.append(BatchInstallItem(component_id=part, instance_name=step, attributes=settings[part]))
        for step, attributes in watch.alerts_after(project, checks_before, run).items():
            _write(project, project_dir, step, attributes)
        project_service._save_project(project)
        from ..services.asset_introspection_service import asset_introspection_service
        asset_introspection_service.clear_cache(project_id)

        why = None
        try:
            if new:
                done = await install_components_batch(BatchInstallRequest(project_id=project_id, items=new))
                if not done.get("ok") or done.get("valid") is False or not all(r.get("ok") for r in done["results"]):
                    why = done.get("error") or next((r.get("error") for r in done["results"] if not r.get("ok")), None) or "The checks couldn't be added."
            else:
                await refresh_project_assets(_project(project_id))
        except HTTPException as e:
            why = str(e.detail.get("message") if isinstance(e.detail, dict) else e.detail)
        except RuntimeError as e:
            why = _validation_headline(str(e))
        if why:
            after = await asyncio.to_thread(step_undo.snapshot, _project(project_id), project_dir)
            await _put_back(project_id, PutBackRequest(token=step_undo.keep(project_id, before, after)))
            raise HTTPException(status_code=400, detail=f"Nothing was changed, because the project stops loading with these checks: {why}")
    return {"tables": len(request.tables), "checks": run, "job": f"{names[watch.SCHEDULE]}_job" if run else None}
