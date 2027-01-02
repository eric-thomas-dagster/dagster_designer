"""dbt models made on the transform screen: open one's steps (or start new ones from a model), preview them, save them as a model."""

import asyncio
import re
import subprocess
import threading
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from ..services import dbt_edit, dbt_on_dagster, dbt_outside, dbt_steps
from ..services.project_service import project_service
from ..services.warehouse_recipe_service import _DBT_ADAPTER_DIALECT
from ..services.local_only import local_only
from .projects import _find_dbt_projects, _load_dbt_artifact, dbt_show_rows

router = APIRouter(prefix="/projects", tags=["dbt"])

# A DuckDB file lets one program in at a time: previews of a dbt project take turns, and wait a little for a run that has it.
_TURNS: dict[Path, threading.Lock] = defaultdict(threading.Lock)
_BUSY = "Could not set lock on file"


class _Place:
    """One dbt project of a Dagster project, wherever its files are."""

    def __init__(self, project_id: str, rel: str):
        self.project = project_service.get_project(project_id)
        if not self.project:
            raise HTTPException(status_code=404, detail="Project not found")
        self.root = project_service._get_project_dir(self.project)
        self.about = next((p for p in _find_dbt_projects(self.root) if p.relative_path == rel), None)
        if not self.about:
            raise HTTPException(status_code=404, detail="That dbt project isn't in this Dagster project any more.")
        self.rel, self.repo = rel, dbt_outside.repository(self.root, rel)
        self.files = dbt_outside.folder_to_read(self.root, rel)
        self.manifest = _load_dbt_artifact(self.files / "target" / "manifest.json")
        if not self.manifest:
            raise HTTPException(status_code=409, detail=f"Dagster hasn't copied {self.repo.shown} yet. Get the latest version first." if self.repo else
                                "dbt hasn't read this project yet. Run one of its models, then try again.")

    @property
    def dialect(self) -> str:
        kind = (self.manifest.get("metadata") or {}).get("adapter_type")
        if kind not in _DBT_ADAPTER_DIALECT:
            raise HTTPException(status_code=409, detail=f"Steps can't be written as SQL for {kind or 'this warehouse'} yet.")
        return _DBT_ADAPTER_DIALECT[kind]

    def node(self, uid: str) -> dict:
        found = (self.manifest.get("nodes") or {}).get(uid)
        if not found:
            raise HTTPException(status_code=404, detail="That model isn't in this dbt project any more.")
        return found

    def sql(self, start: str, operations: list[dict], counted: bool = False) -> str:
        try:
            said, name = dbt_steps.start_of(self.manifest, start)
            return dbt_steps.sql_of(said, name, operations, self.dialect, counted=counted)
        except dbt_steps.StepsError as e:
            raise HTTPException(status_code=400, detail=str(e))

    def show(self, sql: str, limit: int) -> subprocess.CompletedProcess:
        # Without writing its files: what the page shows comes from them, and this model isn't one of the project's yet.
        def once() -> subprocess.CompletedProcess | None:
            return dbt_edit.run_dbt(self.root, self.files, "--quiet", "--no-write-json", "show", "--inline", sql, "--limit", str(limit), "--output", "json",
                                    *dbt_outside.dbt_options(self.root, self.rel))

        try:
            with _TURNS[self.files]:
                r = once()
                for wait in (1, 2, 4):
                    if r is None or not r.returncode or _BUSY not in r.stdout + r.stderr:
                        break
                    time.sleep(wait)
                    r = once()
        except subprocess.TimeoutExpired:
            raise HTTPException(status_code=504, detail="The warehouse took longer than three minutes to answer.")
        if r is None:
            raise HTTPException(status_code=409, detail="dbt isn't installed in this project yet.")
        return r


def _why(r: subprocess.CompletedProcess) -> str:
    """What the warehouse said, without what dbt puts around it."""
    said = dbt_edit.what_it_said(r)
    if _BUSY in said:
        return "Something else is using the database file right now, such as a run. Try again when it is done."
    lines = [line.strip() for line in said.splitlines() if line.strip() and not re.match(r"\s*(Encountered an error|\[?(ERROR|error)\]?:? ?Encountered an error|Runtime Error|Database Error in|compiled code at)", line)]
    return "\n".join(lines)[:600] or "dbt gave no reason."


def _described(place: _Place, start: str, model: dict | None = None, operations: list[dict] | None = None) -> dict[str, Any]:
    try:
        _, name = dbt_steps.start_of(place.manifest, start)
    except dbt_steps.StepsError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"dbt_path": place.rel, "dbt_project": place.about.name, "dialect": place.dialect, "start": start, "start_name": name,
            "operations": operations or [], "model": model and {"unique_id": model["unique_id"], "name": model["name"]},
            "sent_to": place.repo.shown if place.repo else None}


@router.get("/{project_id}/dbt-steps")
def open_steps(project_id: str, dbt_path: str, start: str | None = None, model: str | None = None) -> dict:
    """What the transform screen needs: for new steps that begin at `start`, or for the ones of a model made with steps."""
    place = _Place(project_id, dbt_path)
    if not model:
        return _described(place, start or "")
    node = place.node(model)
    steps = dbt_steps.steps_in((node.get("config") or {}).get("meta") or node.get("meta"))
    if not steps:
        raise HTTPException(status_code=409, detail=f"{node['name']} was written as SQL, so it opens as SQL.")
    file = place.files / node["original_file_path"]
    if not file.is_file() or dbt_steps.by_hand(file.read_text(encoding="utf-8"), steps):
        raise HTTPException(status_code=409, detail=f"Somebody changed the SQL of {node['name']} by hand since its steps were saved, so the steps no longer say "
                                                    "what it does. Change it as SQL.")
    return _described(place, steps["start"], node, steps["operations"])


@router.get("/{project_id}/dbt-steps/starts")
def starts(project_id: str, dbt_path: str) -> dict:
    """What new steps can begin at: every model, seed and snapshot, and the tables dbt reads from outside."""
    m = _Place(project_id, dbt_path).manifest
    made = [{"unique_id": u, "name": n["name"], "kind": n["resource_type"]} for u, n in (m.get("nodes") or {}).items() if n.get("resource_type") in dbt_steps.MADE]
    read = [{"unique_id": u, "name": f"{n['source_name']}.{n['name']}", "kind": "source"} for u, n in (m.get("sources") or {}).items()]
    return {"starts": sorted(made + read, key=lambda s: s["name"])}


@router.get("/{project_id}/dbt-steps/for-asset")
def for_asset(project_id: str, asset_key: str) -> dict:
    """The dbt model behind something on the map, and the steps that could begin at it. {} when it isn't one."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    for p in _find_dbt_projects(root):
        manifest = _load_dbt_artifact(dbt_outside.folder_to_read(root, p.relative_path) / "target" / "manifest.json")
        keys = dbt_on_dagster.models_as_assets(manifest, project.graph.nodes, p.relative_path) if manifest else {}
        uid = next((u for u, k in keys.items() if k == asset_key), None)
        if not uid:
            continue
        place, node = _Place(project_id, p.relative_path), manifest["nodes"][uid]
        model = {"dbt_path": p.relative_path, "unique_id": uid, "sent_to": place.repo.shown if place.repo else None,
                 "made_with_steps": dbt_steps.steps_in((node.get("config") or {}).get("meta") or node.get("meta")) is not None,
                 # The code editor only opens what is in the project.
                 "file": None if place.repo or p.elsewhere else f"{p.relative_path}/{Path(node['original_file_path']).as_posix()}"}
        known = (manifest.get("metadata") or {}).get("adapter_type") in _DBT_ADAPTER_DIALECT
        return {"model": model, "steps": _described(place, uid) if known else None}
    return {}


class Steps(BaseModel):
    dbt_path: str
    start: str
    operations: list[dict] = []


class Preview(Steps):
    limit: int = 500


def _kind(values: list) -> str:
    v = next((x for x in values if x is not None), None)
    return "bool" if isinstance(v, bool) else "int64" if isinstance(v, int) else "float64" if isinstance(v, float) else "object"


@router.post("/{project_id}/dbt-steps/preview")
def preview(project_id: str, body: Preview) -> dict:
    """The first rows the steps give, from the warehouse. Makes nothing there."""
    place = _Place(project_id, body.dbt_path)
    limit = max(1, min(body.limit, 5000))
    r = place.show(place.sql(body.start, body.operations, counted=True), limit)
    if r.returncode and _BUSY in r.stdout + r.stderr:
        return {"success": False, "failed_step": None, "error": _why(r)}
    if r.returncode:
        # Which step is it? Each one alone with those before it, until one doesn't work.
        name, bad = dbt_steps.start_of(place.manifest, body.start)[1], None
        for i in range(len(body.operations)):
            if place.show(place.sql(body.start, body.operations[:i]), 1).returncode:
                bad = i - 1
                break
        else:
            bad = len(body.operations) - 1
        return {"success": False, "failed_step": bad if bad >= 0 else None,
                "error": f"Step {bad + 1} doesn't work: {_why(r)}" if bad >= 0 else f"{name} can't be read. Run it first if it has never run.\n{_why(r)}"}
    columns, rows = dbt_show_rows(r.stdout)
    extra = next((c for c in columns if c.lower() == "rows_in_all"), None)
    total = int(rows[0][extra]) if rows and extra else len(rows)
    rows = [{k: v for k, v in row.items() if k != extra} for row in rows]
    columns = [c for c in columns if c != extra]
    return {"success": True, "columns": columns, "dtypes": {c: _kind([x.get(c) for x in rows]) for c in columns}, "data": rows, "row_count": total,
            "column_count": len(columns), "shape": [total, len(columns)], "sample_limit": limit if len(rows) < total else None}


class Save(Steps):
    name: str
    built_as: str = "view"
    model: str | None = None  # the unique id of the model these steps replace


def _new_file(place: _Place, start: str, name: str) -> str:
    """Next to the model it reads; with the other models when it starts from something else."""
    node = (place.manifest.get("nodes") or {}).get(start) or {}
    beside = Path(node["original_file_path"]).parent.as_posix() if node.get("resource_type") == "model" and node.get("original_file_path") and \
        node.get("package_name") == (place.manifest.get("metadata") or {}).get("project_name") else (place.about.model_paths or ["models"])[0]
    return f"{beside}/{name}.sql"


@router.post("/{project_id}/dbt-steps/save", dependencies=[Depends(local_only)])
async def save(project_id: str, body: Save) -> dict:
    """Writes the steps as a dbt model: in the dbt project's folder, or as a pull request when it lives in a repository of its own."""
    place = await asyncio.to_thread(_Place, project_id, body.dbt_path)
    if not body.operations:
        raise HTTPException(status_code=400, detail="Add a step first.")
    if body.model:
        node = place.node(body.model)
        name, rel = node["name"], Path(node["original_file_path"]).as_posix()
        was = (place.files / rel).read_text(encoding="utf-8") if (place.files / rel).is_file() else ""
        kept = dbt_steps.steps_in((node.get("config") or {}).get("meta") or node.get("meta"))
        if not kept or dbt_steps.by_hand(was, kept):
            raise HTTPException(status_code=409, detail=f"Somebody changed the SQL of {name} by hand in the meantime, so nothing was saved.")
        if body.start == body.model:
            raise HTTPException(status_code=400, detail="A model can't start from itself.")
    else:
        name, was = body.name.strip(), None
        if not re.fullmatch(r"[A-Za-z_]\w*", name, re.ASCII):
            raise HTTPException(status_code=400, detail="Start the name with a letter, and use only letters, numbers and _.")
        own = (place.manifest.get("metadata") or {}).get("project_name")
        if any(n.get("name", "").lower() == name.lower() and n.get("package_name") == own and n.get("resource_type") in dbt_steps.MADE for n in place.manifest["nodes"].values()):
            raise HTTPException(status_code=409, detail=f"This dbt project already has something called {name}. Pick another name.")
        rel = _new_file(place, body.start, name)
        front = dbt_on_dagster.front_of(place.manifest, place.project.graph.nodes, place.rel)
        if any((n.data or {}).get("asset_key") == front + name for n in place.project.graph.nodes):
            raise HTTPException(status_code=409, detail=f"There is already something called {front + name} on your map. Pick another name.")
    if body.built_as not in ("view", "table"):
        raise HTTPException(status_code=400, detail="A model is built as a view or as a table.")
    sql = place.sql(body.start, body.operations)
    tried = await asyncio.to_thread(place.show, sql, 1)
    if tried.returncode:
        raise HTTPException(status_code=400, detail=f"The warehouse can't run these steps, so nothing was saved: {_why(tried)}")
    text = dbt_steps.file_text(sql, body.start, body.operations, built_as=body.built_as, was=was)
    try:
        if place.repo:
            sent = await dbt_outside.send_model(place.root, place.rel, rel, text, name, was=was,
                                                about=f"{'Changes' if was is not None else 'Adds'} the dbt model `{name}`, made with steps in Dagster Designer.")
            return {"name": name, "file": sent["file"], "pull_request": sent["pull_request"], "sent_to": place.repo.shown, "added_to_open": sent["added_to_open"]}
        file = place.files / rel
        if was is None and file.exists():
            raise HTTPException(status_code=409, detail=f"{rel} is already there. Pick another name.")

        def write() -> None:
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(text, encoding="utf-8")

        await asyncio.to_thread(dbt_edit.changing, place.root, place.files, [file], write)
    except (dbt_outside.OutsideError, dbt_edit.DbtEditError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"name": name, "file": rel, "unique_id": body.model or f"model.{place.manifest['metadata'].get('project_name') or place.about.name}.{name}", "pull_request": None}


class Latest(BaseModel):
    dbt_path: str


@router.post("/{project_id}/dbt-steps/latest")
def latest(project_id: str, body: Latest) -> dict:
    """Has Dagster copy the repository of a dbt project again."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    try:
        dbt_outside.get_latest(project_service._get_project_dir(project), body.dbt_path)
    except dbt_outside.OutsideError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"success": True}
