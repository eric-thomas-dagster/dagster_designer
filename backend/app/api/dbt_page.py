"""What the dbt page does besides listing: AI descriptions and tests, what a saved selector picks, and making the models part of this
project's map."""

import asyncio
import os
import re
from pathlib import Path
from typing import Any

import yaml
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from ..core.project_files import SKIP_DIRS, find_files
from ..services import dbt_edit, dbt_mesh, dbt_on_dagster, dbt_outside, dbt_suggest
from ..services.project_service import project_service
from ..services.local_only import local_only
from .projects import _load_dbt_artifact, _resolve_dbt_root_for_write

router = APIRouter(prefix="/projects", tags=["dbt"])


def _places(project_id: str, rel: str) -> tuple[Any, Path, Path]:
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, rel)
    return project, project_service._get_project_dir(project), dbt_root


class Which(BaseModel):
    dbt_relative_path: str
    selector: str


@router.post("/{project_id}/dbt/which")
async def which(project_id: str, body: Which) -> dict:
    """The models a saved selector picks, as dbt works it out."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_root = dbt_outside.folder_to_read(root, body.dbt_relative_path)
    try:
        return {"unique_ids": await asyncio.to_thread(dbt_edit.chosen_by, root, dbt_root, body.selector)}
    except dbt_edit.DbtEditError as e:
        raise HTTPException(status_code=400, detail=str(e))


class Suggest(BaseModel):
    dbt_relative_path: str
    unique_ids: list[str]
    ai_model: str | None = None


@router.post("/{project_id}/dbt/suggest")
async def suggest(project_id: str, body: Suggest) -> dict:
    """Descriptions and tests for some models, to look at before anything is saved."""
    from ..services.genie_service import GenieError

    _, _, dbt_root = _places(project_id, body.dbt_relative_path)
    target = dbt_root / "target"
    try:
        return {"models": await dbt_suggest.suggest(_load_dbt_artifact(target / "manifest.json"), _load_dbt_artifact(target / "catalog.json"), body.unique_ids, body.ai_model)}
    except GenieError as e:
        raise HTTPException(status_code=400, detail=str(e))


class SaveTest(BaseModel):
    kind: str
    column: str | None = None
    values: list[str] | None = None
    to_model: str | None = None
    to_field: str | None = None


class SaveModel(BaseModel):
    unique_id: str
    description: str | None = None
    columns: dict[str, str] = {}
    tests: list[SaveTest] = []


class Save(BaseModel):
    dbt_relative_path: str
    models: list[SaveModel]


@router.post("/{project_id}/dbt/describe", dependencies=[Depends(local_only)])
async def describe(project_id: str, body: Save) -> dict:
    """Writes descriptions and tests into the project's yml files. All of it, or nothing when dbt can't read the result."""
    _, root, dbt_root = _places(project_id, body.dbt_relative_path)
    nodes = _load_dbt_artifact(dbt_root / "target" / "manifest.json").get("nodes") or {}
    missing = [m.unique_id for m in body.models if m.unique_id not in nodes]
    if missing:
        raise HTTPException(status_code=404, detail="Some of these models aren't in the dbt project any more. Reload the page.")
    files = list(dict.fromkeys(dbt_edit.file_of(dbt_root, nodes[m.unique_id]) for m in body.models))

    def change() -> None:
        for m in body.models:
            dbt_edit.change_model(dbt_root, nodes[m.unique_id], description=None if m.description is None else m.description.strip(), columns={c: t.strip() for c, t in m.columns.items()},
                                  tests=[(t.column, dbt_edit.test_entry(t.kind, values=t.values, to_model=t.to_model, to_field=t.to_field)) for t in m.tests])
    try:
        await asyncio.to_thread(dbt_edit.changing, root, dbt_root, files, change)
    except dbt_edit.DbtEditError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"files": [f.relative_to(dbt_root).as_posix() for f in files]}


class OnMap(BaseModel):
    dbt_relative_path: str


def _defs_dir(root: Path) -> Path | None:
    for folder, dirs, _ in os.walk(root / "src"):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        if os.path.basename(folder) == "defs":
            return Path(folder)
    return None


def _component_of(root: Path, dbt_root: Path) -> Path | None:
    """The defs.yaml that already reads this dbt project."""
    for f in find_files(root, "defs.yaml"):
        try:
            docs = list(yaml.safe_load_all(f.read_text(encoding="utf-8")))
        except (OSError, yaml.YAMLError):
            continue
        for d in docs:
            if not isinstance(d, dict) or "Dbt" not in str(d.get("type") or ""):
                continue
            where = (d.get("attributes") or {}).get("project") or (d.get("attributes") or {}).get("project_path")
            where = where.get("project_dir") if isinstance(where, dict) else where
            text = str(where or "").replace("{{ project_root }}", str(root))
            if text and ((root / text).resolve() == dbt_root or (f.parent / text).resolve() == dbt_root):
                return f
    return None


@router.post("/{project_id}/dbt/on-map", dependencies=[Depends(local_only)])
async def on_map(project_id: str, body: OnMap) -> dict:
    """Makes every model of a dbt project an asset here, so it runs, is scheduled and keeps its history like everything else."""
    from .dagster import InstallComponentRequest, install_component

    project, root, dbt_root = _places(project_id, body.dbt_relative_path)
    there = await asyncio.to_thread(_component_of, root, dbt_root)
    if there:
        raise HTTPException(status_code=409, detail=f"{there.relative_to(root).as_posix()} already puts this dbt project on the map. If its models don't show, the project may not load: see the Map page.")
    defs = _defs_dir(root)
    if not defs:
        raise HTTPException(status_code=400, detail="This project has no folder for its steps (src/…/defs).")
    missing = await asyncio.to_thread(dbt_edit.missing_values, root, dbt_root)
    if missing:
        raise HTTPException(status_code=400, detail=f"This dbt project needs {'a value' if len(missing) == 1 else 'values'} for {', '.join(missing)}. Add {'it' if len(missing) == 1 else 'them'} under Connections, Saved keys, then try again.")
    await install_component(InstallComponentRequest(project_id=project_id, component_type="dagster_dbt.DbtProjectComponent", dbt_relative_path=body.dbt_relative_path))
    if any((dbt_root / f).exists() for f in ("packages.yml", "dependencies.yml")) and not (dbt_root / "dbt_packages").exists():
        r = await asyncio.to_thread(dbt_edit.run_dbt, root, dbt_root, "deps")
        if r is not None and r.returncode:
            raise HTTPException(status_code=400, detail=f"The dbt packages this project uses couldn't be downloaded:\n{dbt_edit.what_it_said(r)}")
    others, own_loom, unknown = await asyncio.to_thread(dbt_mesh.uses, root, dbt_root)
    if unknown:
        raise HTTPException(status_code=400, detail=f"This dbt project uses models of {' and '.join(unknown)}, {'another dbt project that isn' if len(unknown) == 1 else 'other dbt projects that aren'}'t here. Add {'it' if len(unknown) == 1 else 'them'} on this page and put {'it' if len(unknown) == 1 else 'them'} on the map first, then this one.")
    if others or own_loom:
        wrong = await asyncio.to_thread(project_service.add_dbt_loom, root)
        if wrong:
            raise HTTPException(status_code=500, detail=f"This dbt project uses models of {' and '.join([*others, *own_loom])}. That takes the add-on dbt-loom, which couldn't be installed:\n{wrong}")
    wrong = await asyncio.to_thread(dbt_edit.read_again, root, dbt_root)
    if wrong:
        raise HTTPException(status_code=400, detail=f"dbt can't read this project yet, so it isn't on the map:\n{wrong}")
    name = re.sub(r"\W+", "_", dbt_root.name).strip("_") or "dbt"
    n = 1
    while (defs / (name if n == 1 else f"{name}_{n}")).exists():
        n += 1
    name = name if n == 1 else f"{name}_{n}"
    file = defs / name / "defs.yaml"
    try:
        await asyncio.to_thread(project_service._install_enriched_dbt_project_component, root)
        kind, attributes = project_service._enriched_dbt_component_type(project_service.get_project_root_module(project)), {"dbt_cloud_workspace": None}
    except Exception as e:
        if others:  # Dagster's own component can't take models from another project
            raise HTTPException(status_code=500, detail=f"This dbt project uses models of {' and '.join(others)}. The component that connects the two couldn't be installed:\n{e}")
        print(f"[dbt] on the map with Dagster's own component: {e}", flush=True)
        kind, attributes = "dagster_dbt.DbtProjectComponent", {}
    attributes = {"project": "{{ project_root }}/" + dbt_root.relative_to(root.resolve()).as_posix(), **attributes}
    fronts, folders = {}, dbt_mesh.here(root)
    for other in others:
        rel = folders[other].relative_to(root).as_posix()
        fronts[other] = dbt_on_dagster.front_of(_load_dbt_artifact(folders[other] / "target" / "manifest.json"), project.graph.nodes, rel)
    if others:
        attributes["upstream_projects"] = [{"name": o, "project_dir": "{{ project_root }}/" + folders[o].relative_to(root).as_posix()} for o in others]
    if own_loom:
        attributes["exclude"] = " ".join(f"package:{o}" for o in own_loom)
    apart = dbt_on_dagster.names_apart(name, _load_dbt_artifact(dbt_root / "target" / "manifest.json"), project.graph.nodes, fronts)
    if apart:
        attributes["translation"] = apart
    file.parent.mkdir()
    file.write_text(yaml.safe_dump({"type": kind, "attributes": attributes}, sort_keys=False), encoding="utf-8")
    return {"file": file.relative_to(root).as_posix()}


@router.post("/{project_id}/dbt/freshness")
async def check_freshness(project_id: str, body: OnMap) -> dict:
    """Has dbt look how old the data of every source is. A source that is late is an answer, not an error."""
    _, root, dbt_root = _places(project_id, body.dbt_relative_path)
    found = dbt_root / "target" / "sources.json"
    before = found.stat().st_mtime_ns if found.exists() else 0
    r = await asyncio.to_thread(dbt_edit.run_dbt, root, dbt_root, "source", "freshness", timeout=600)
    if r is None:
        raise HTTPException(status_code=400, detail="dbt isn't installed in this project yet.")
    if not found.exists() or found.stat().st_mtime_ns == before:
        raise HTTPException(status_code=400, detail=dbt_edit.what_it_said(r) or "dbt couldn't check the sources.")
    return {"checked": True}
