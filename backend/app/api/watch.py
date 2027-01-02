"""Watch a database: list its tables through a saved connection, suggest checks, and save them with when they run."""
import asyncio
import shutil
from collections.abc import Callable
from typing import Any

import yaml
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from ..services import connections, step_undo, watch, watch_more
from ..services.project_service import project_service
from ..services.local_only import local_only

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
            out.append({"schema": t["schema"], "name": t["name"], "rows": t["rows"], "looked_at": t["looked_at"], "checks": checks,
                        "columns": [{"name": c["name"], "family": c["family"]} for c in t["columns"]], "time": next(iter(t["times"]), None)})
        for c in out[-1]["checks"]:
            c["text"] = watch.words(c)
    return {"tables": out}


@router.post("/{project_id}/columns")
async def columns(project_id: str, request: LookRequest) -> dict[str, Any]:
    """The columns of some tables, by name and type. No data is read."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    _connection(project, request.connection)
    if len(request.tables) > MOST_AT_ONCE:
        raise HTTPException(status_code=400, detail=f"Pick up to {MOST_AT_ONCE} tables.")
    _, found = await _ask(project, request.connection, "columns_of", [{k: t.get(k) for k in ("schema", "name")} for t in request.tables])
    return {"tables": found}


class TryRequest(BaseModel):
    connection: str
    schema_name: str = ""
    name: str
    check: dict[str, Any]
    taken: list[str] = []


async def _tried(project, request: TryRequest) -> dict[str, Any]:
    kind = connections._DATABASES[connections._family(_connection(project, request.connection))]
    try:
        check = watch_more.build(kind, request.schema_name, request.name, request.check, request.taken)
    except watch_more.CannotCheck as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    _, (answer,) = await _ask(project, request.connection, "try", [watch_more.query_of(kind, request.schema_name, request.name, check)])
    if "error" in answer:
        raise HTTPException(status_code=400, detail=f"The database can't answer this check: {answer['error']}")
    return {**check, "text": watch.words(check), **({"note": n} if (n := watch_more.note(check, answer["found"])) else {})}


@router.post("/{project_id}/try")
async def try_check(project_id: str, request: TryRequest) -> dict[str, Any]:
    """A new check as it would be saved, after asking the database once whether it is so now. Changes nothing."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    return {"check": await _tried(project, request)}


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


@router.post("/{project_id}/save", dependencies=[Depends(local_only)])
async def save(project_id: str, request: SaveRequest) -> dict[str, Any]:
    """Everything watched through one connection, replacing what was there. No tables: stop watching it."""
    return await _save(project_id, request.connection, lambda now: request)


class AddRequest(BaseModel):
    asset: str
    checks: list[dict[str, Any]]
    timezone: str = "UTC"


@router.post("/{project_id}/add", dependencies=[Depends(local_only)])
async def add(project_id: str, request: AddRequest) -> dict[str, Any]:
    """More checks on one watched table; everything else stays."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    connection, _ = _watched_table(project, request.asset)

    def more(now: dict[str, Any]) -> SaveRequest:
        table = next((t for t in now["tables"] if t["key"] == request.asset), None)
        if table is None:
            raise HTTPException(status_code=404, detail="That table isn't being watched any more.")
        new = {c["id"]: c for c in request.checks}
        table["checks"] = [c for c in table["checks"] if c["id"] not in new] + list(new.values())
        return SaveRequest(connection=connection, tables=now["tables"], cron=now["cron"] or "0 7 * * *", timezone=now["timezone"] or request.timezone)
    return await _save(project_id, connection, more)


async def remove(project_id: str, asset: str, check: str) -> None:
    """One check of a watched table less."""
    connection, _ = _watched_table(_project(project_id), asset)

    def less(now: dict[str, Any]) -> SaveRequest:
        for t in now["tables"]:
            if t["key"] == asset:
                t["checks"] = [c for c in t["checks"] if c["id"] != check]
        return SaveRequest(connection=connection, tables=now["tables"], cron=now["cron"] or "0 7 * * *", timezone=now["timezone"] or "UTC")
    await _save(project_id, connection, less)


def _watched_table(project, asset: str) -> tuple[str, dict[str, Any]]:
    found = watch.table_of(project, asset)
    if found is None:
        raise HTTPException(status_code=404, detail="That table isn't being watched any more.")
    return found


async def look_at(project_id: str, asset: str) -> dict[str, Any]:
    """How a watched table's data looks now."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    connection, t = _watched_table(project, asset)
    _, (found,) = await _ask(project, connection, "profile", [{"schema": t["schema"], "name": t["name"]}])
    if "error" in found:
        raise HTTPException(status_code=400, detail=f"{t['name']} couldn't be read: {found['error']}")
    return found


async def add_monitor(project_id: str, asset: str, name: str, kind: str, params: dict[str, Any], cron: str | None = None) -> None:
    """A check from the screens that suggest checks for any asset, on a watched table."""
    project = _project(project_id)
    connection, t = _watched_table(project, asset)
    try:
        asked = watch_more.from_monitor(kind, params, await look_at(project_id, asset))
    except watch_more.CannotCheck as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    check = await _tried(project, TryRequest(connection=connection, schema_name=t["schema"], name=t["name"], check={**asked, "id": name}, taken=[c["id"] for c in t["checks"]]))
    await add(project_id, AddRequest(asset=asset, checks=[{**check, **({"cron": cron} if cron else {})}]))


async def _save(project_id: str, connection: str, change: Callable[[dict[str, Any]], SaveRequest]) -> dict[str, Any]:
    """`change` gets what is watched now, once nobody else is changing it, and says what it has to be."""
    from .projects import PutBackRequest, _put_back, _steps_lock, _validation_headline, refresh_project_assets
    from .templates_registry import BatchInstallItem, BatchInstallRequest, install_components_batch

    async with _steps_lock(project_id):
        project = _project(project_id)
        await connections.learn_default_keys(project)
        component = _connection(project, connection)
        request = change(watch.watched(project, connection))
        if len(request.tables) > MOST_AT_ONCE:
            raise HTTPException(status_code=400, detail=f"That's {len(request.tables)} tables. Pick up to {MOST_AT_ONCE}, so the checks finish in a reasonable time.")
        kind = connections._DATABASES[connections._family(component)]
        checks_before = [f"{t['key']}:{c['id']}" for t in watch.watched(project, request.connection)["tables"] for c in t["checks"]]
        settings = watch.settings_for(project, request.connection, kind, request.tables, request.cron, request.timezone)
        wanted = watch.wanted_steps(connection, settings)
        schedules = {step: s for step, (part, s) in wanted.items() if part == watch.SCHEDULE}
        run = [key for s in schedules.values() for key in s["asset_check_keys"]]
        project_dir = project_service._get_project_dir(project)
        before = await asyncio.to_thread(step_undo.snapshot, project, project_dir)

        there = watch.steps_of(project, connection)
        for step in there:
            _write(project, project_dir, step, wanted[step][1] if step in wanted else None)
        new = [BatchInstallItem(component_id=part, instance_name=step, attributes=s) for step, (part, s) in wanted.items() if step not in there]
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
    return {"tables": len(request.tables), "checks": run, "jobs": [f"{step}_job" for step in schedules]}
