"""The Branding page: one look for what a project sends and shows, kept as a `branding_resource` and its files in the project."""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from ..services import branding, branding_deck
from ..services.project_service import project_service

router = APIRouter(prefix="/branding", tags=["branding"])
_busy: dict[str, asyncio.Lock] = {}


def _project(project_id: str) -> tuple[Any, Path]:
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="That project isn't there any more.")
    return project, project_service._get_project_dir(project).resolve()


def _one(project: Any, step: str) -> Any:
    found = next((c for c in project.components or [] if c.id == step and branding.is_branding(c)), None)
    if not found:
        raise HTTPException(status_code=404, detail="That branding isn't in this project any more.")
    return found


def _takers(project: Any) -> list[dict[str, Any]]:
    """The steps that can have a branding, which one they have, and what they set themselves, which goes first."""
    out = []
    for c in project.components or []:
        kind, a = branding.TAKES.get(branding.class_of(c)), c.attributes or {}
        if kind:
            out.append({"step": c.id, "name": a.get("asset_name") or a.get("resource_key") or c.label or c.id, "kind": kind, "branding": a.get("branding_key") or None,
                        "own": sorted({word for k, word in branding.OWN.items() if a.get(k) and str(a[k]).lower() not in ("#7c5cff", "#4136d1", "#4f46e5")})})
    return sorted(out, key=lambda t: (t["kind"], t["name"].lower()))


@router.get("/{project_id}")
async def read(project_id: str) -> dict[str, Any]:
    from ..services.component_dependencies import package_provides
    project, root = _project(project_id)
    found = []
    for c in project.components or []:
        if branding.is_branding(c):
            folder = branding.folder_of(root, c.id)
            source = branding.source_of(folder) if folder else None
            found.append({"step": c.id, "key": branding.key_of(c), "settings": {k: v for k, v in (c.attributes or {}).items() if k in branding.SETTINGS},
                          "files": sorted(branding._files(folder)) if folder else [],
                          "fonts": {n: name for n, p in (branding._files(folder) if folder else {}).items() if p.suffix.lower() == ".ttf" and (name := branding.font_name(p))},
                          "source": {k: source.get(k) for k in ("url", "branch", "folder")} if source else None})
    there = await asyncio.to_thread(package_provides, root, branding.COMPONENT)
    return {"brandings": found, "steps": _takers(project), "ready": there is not False, "needs": branding.NEEDS}


class Settings(BaseModel):
    settings: dict[str, Any]


def _tidy(settings: dict[str, Any], files: set[str]) -> dict[str, Any]:
    color = settings.get("accent_color")
    for c in [color, *(settings.get("chart_colors") or [])]:
        if c and not branding._COLOR.fullmatch(str(c)):
            raise HTTPException(status_code=400, detail=f"{c} isn't a color. Write it as # and six letters or digits, such as #4136d1.")
    if settings.get("logo_url") and not str(settings["logo_url"]).startswith("https://"):
        raise HTTPException(status_code=400, detail="The logo's web address has to start with https://.")
    return branding.usable(settings, files)


async def _make(project_id: str, settings: dict[str, Any]) -> None:
    from .templates_registry import BatchInstallItem, BatchInstallRequest, install_components_batch
    item = BatchInstallItem(component_id=branding.COMPONENT, instance_name=branding.STEP, attributes={"resource_key": "branding", **settings}, needs_version=branding.NEEDS)
    done = await install_components_batch(BatchInstallRequest(project_id=project_id, items=[item]))
    failed = next((r for r in done["results"] if not r["ok"]), None)
    if done["rolled_back"] or failed or not done["ok"]:
        raise HTTPException(status_code=409, detail=done["error"] or done["validation_error"] or (failed or {}).get("error") or "The branding couldn't be added.")


async def _write(project_id: str, step: str, change: dict[str, Any], remove: list[str]) -> None:
    """What is written here was checked already, so the project isn't loaded again for it: with dbt that takes a while."""
    from ..models.project import ProjectUpdate
    from .templates_registry import UpdateComponentAttributesRequest, update_component_instance_attributes
    now = (await update_component_instance_attributes(step, UpdateComponentAttributesRequest(project_id=project_id, attributes=change, remove=remove, check=False)))["attributes"]
    project, _ = _project(project_id)
    project_service.update_project(project_id, ProjectUpdate(components=[c.model_copy(update={"attributes": now}) if c.id == step else c for c in project.components]))


def _lock(project_id: str) -> asyncio.Lock:
    return _busy.setdefault(project_id, asyncio.Lock())


@router.post("/{project_id}")
async def make(project_id: str, request: Settings) -> dict[str, Any]:
    """The project's first branding."""
    async with _lock(project_id):
        project, _ = _project(project_id)
        if any(branding.is_branding(c) for c in project.components or []):
            raise HTTPException(status_code=409, detail="This project already has a branding.")
        await _make(project_id, _tidy(request.settings, set()))
    return await read(project_id)


@router.put("/{project_id}/{step}")
async def save(project_id: str, step: str, request: Settings) -> dict[str, Any]:
    """These settings are all of it: one that is missing is taken out. What names a file is kept from before unless it is given."""
    async with _lock(project_id):
        project, root = _project(project_id)
        before, folder = _one(project, step).attributes or {}, branding.folder_of(root, step)
        now = _tidy(request.settings, set(branding._files(folder)) if folder else set())
        await _write(project_id, step, now, [k for k in branding.SETTINGS if k in before and k not in now])
    return await read(project_id)


@router.post("/{project_id}/{step}/files/{kind}")
async def add_file(project_id: str, step: str, kind: str, request: Request, name: str, label: str = "") -> dict[str, Any]:
    """The file itself is the body."""
    if kind not in branding.KINDS:
        raise HTTPException(status_code=404, detail="That kind of file isn't part of a branding.")
    if int(request.headers.get("content-length") or 0) > branding.LARGEST:
        raise HTTPException(status_code=413, detail="That file is larger than 40 MB.")
    data = await request.body()
    async with _lock(project_id):
        project, root = _project(project_id)
        attributes, folder = _one(project, step).attributes or {}, branding.folder_of(root, step)
        try:
            name = branding.checked_file(kind, name, data)
        except branding.BrandingProblem as e:
            raise HTTPException(status_code=400, detail=str(e))
        at = folder / name
        before = at.read_bytes() if at.is_file() else None
        at.write_bytes(data)
        try:
            change = branding.with_file(attributes, kind, name, label)
            if kind == "font" and not attributes.get("font_files") and (family := branding.font_name(at)):
                change["font_family"] = family  # the first font somebody brings is the one they want
            await _write(project_id, step, change, [])
        except Exception:
            at.unlink() if before is None else at.write_bytes(before)
            raise
    return await read(project_id)


@router.delete("/{project_id}/{step}/files/{name}")
async def remove_file(project_id: str, step: str, name: str) -> dict[str, Any]:
    async with _lock(project_id):
        project, root = _project(project_id)
        attributes, at = _one(project, step).attributes or {}, _file(root, step, name)
        change, remove = branding.without_file(attributes, f"{branding.STEP}/{at.name}")
        if change or remove:
            await _write(project_id, step, change, remove)
        at.unlink(missing_ok=True)
    return await read(project_id)


def _file(root: Path, step: str, name: str) -> Path:
    folder = branding.folder_of(root, step)
    at = folder / name if folder else None
    if not at or name != Path(name).name or not at.is_file() or at.suffix.lower() not in branding.FILES:
        raise HTTPException(status_code=404, detail="That file isn't in the branding any more.")
    return at


@router.get("/{project_id}/{step}/files/{name}")
async def get_file(project_id: str, step: str, name: str) -> FileResponse:
    project, root = _project(project_id)
    _one(project, step)
    at = _file(root, step, name)
    return FileResponse(at, filename=at.name, headers={"X-Content-Type-Options": "nosniff"}, content_disposition_type="inline" if at.suffix.lower() in branding.PICTURES else "attachment")


class Use(BaseModel):
    key: str
    steps: dict[str, bool] = Field(max_length=500)
    """Whether each uses the branding."""


@router.post("/{project_id}/use")
async def use(project_id: str, request: Use) -> dict[str, Any]:
    """Several steps at once, checked together. All of them, or none."""
    from ..models.project import ProjectUpdate
    from ..services.asset_introspection_service import asset_introspection_service
    from .templates_registry import UpdateComponentAttributesRequest, update_component_instance_attributes
    async with _lock(project_id):
        project, root = _project(project_id)
        if request.key not in {branding.key_of(c) for c in project.components or [] if branding.is_branding(c)}:
            raise HTTPException(status_code=404, detail="That branding isn't in this project any more.")
        known = {t["step"]: t["branding"] for t in _takers(project)}
        if missing := [s for s in request.steps if s not in known]:
            raise HTTPException(status_code=409, detail=f"{missing[0]} isn't in the project any more. Open this page again.")
        change = {s: on for s, on in request.steps.items() if on != (known[s] == request.key)}
        before, now = {}, {}
        try:
            for step, on in change.items():
                at = branding.folder_of(root, step)
                if at:
                    before[at / "defs.yaml"] = (at / "defs.yaml").read_text(encoding="utf-8")
                now[step] = (await update_component_instance_attributes(step, UpdateComponentAttributesRequest(
                    project_id=project_id, attributes={"branding_key": request.key} if on else {}, remove=[] if on else ["branding_key"], check=False)))["attributes"]
            if now:
                if lost := [s for s, on in change.items() if on and not now[s].get("branding_key")]:
                    raise HTTPException(status_code=409, detail=f"{lost[0]} can't take a branding yet: its component is an older one.")
                project_service.update_project(project_id, ProjectUpdate(components=[c.model_copy(update={"attributes": now[c.id]}) if c.id in now else c for c in project.components]))
                ok, error = await asset_introspection_service.validate_project_defs_async(project)
                if not ok:
                    raise HTTPException(status_code=400, detail=f"With the branding, the project didn't load, so its steps are as they were:\n\n{error}")
        except Exception:
            for path, text in before.items():
                path.write_text(text, encoding="utf-8")
            project_service.update_project(project_id, ProjectUpdate(components=project.components))
            raise
    return await read(project_id)


# One branding for several projects

class Shared(BaseModel):
    url: str = Field(max_length=500)
    replace: bool = False
    """Even though something here was changed since it was brought in."""


@router.post("/{project_id}/git/bring")
async def bring(project_id: str, request: Shared) -> dict[str, Any]:
    async with _lock(project_id):
        project, root = _project(project_id)
        there = next((c for c in project.components or [] if branding.is_branding(c)), None)
        folder = branding.folder_of(root, there.id) if there else None
        source = branding.source_of(folder) if folder else None
        if there and not request.replace and (not source or source.get("as_brought") != branding.mark_of(there.attributes or {}, folder)):
            raise HTTPException(status_code=409, detail={"code": "changed_here", "message": "This project's branding has changes that aren't in that repository. Bringing it in replaces them."})
        with tempfile.TemporaryDirectory() as tmp:
            try:
                settings, came_from = await asyncio.to_thread(branding.read_shared, request.url, Path(tmp) / "b")
                if not there:
                    await _make(project_id, {k: v for k, v in settings.items() if not k.endswith("_path") and k not in branding.NAMED})
                    project, root = _project(project_id)
                    there = next(c for c in project.components if branding.is_branding(c))
                    folder = branding.folder_of(root, there.id)
            except branding.BrandingProblem as e:
                raise HTTPException(status_code=400, detail=str(e))
            kept = Path(tmp) / "before"
            shutil.copytree(folder, kept)
            try:
                for f in (Path(tmp) / "b").iterdir():
                    shutil.copyfile(f, folder / f.name)
                await _write(project_id, there.id, settings, [k for k in branding.SETTINGS if k in (there.attributes or {}) and k not in settings])
                branding.keep_source(folder, came_from, settings)
            except Exception:
                for f in kept.iterdir():
                    shutil.copyfile(f, folder / f.name)
                raise
    return await read(project_id)


@router.get("/{project_id}/{step}/git/newer")
async def newer(project_id: str, step: str) -> dict[str, Any]:
    project, root = _project(project_id)
    found, folder = _one(project, step), branding.folder_of(root, step)
    source = branding.source_of(folder) if folder else None
    if not source:
        return {"newer": False, "changed_here": False}
    try:
        latest = await asyncio.to_thread(branding.newest, source)
    except branding.BrandingProblem as e:
        return {"newer": False, "changed_here": False, "problem": str(e)}
    return {"newer": latest != source.get("commit"), "changed_here": source.get("as_brought") != branding.mark_of(found.attributes or {}, folder)}


@router.post("/{project_id}/{step}/git/share")
async def share(project_id: str, step: str, request: Shared) -> dict[str, Any]:
    async with _lock(project_id):
        project, root = _project(project_id)
        found, folder = _one(project, step), branding.folder_of(root, step)
        source = branding.source_of(folder)
        try:
            if source and source["url"] == branding._place(request.url)["url"] and not request.replace and await asyncio.to_thread(branding.newest, source) != source.get("commit"):
                raise HTTPException(status_code=409, detail={"code": "newer_there", "message": "Somebody changed the shared branding since it was brought in here. Saving yours replaces what they changed."})
            put = await asyncio.to_thread(branding.share, request.url, folder, found.attributes or {})
        except branding.BrandingProblem as e:
            raise HTTPException(status_code=400, detail=str(e))
        branding.keep_source(folder, put, found.attributes or {})
    return await read(project_id)


# Slides

class Draft(BaseModel):
    wish: str = Field(min_length=3, max_length=4000)
    before: dict[str, Any] | None = None


@router.post("/{project_id}/{step}/slides/draft")
async def draft(project_id: str, step: str, request: Draft) -> dict[str, Any]:
    from .projects import _call_llm
    project, _ = _project(project_id)
    settings = _one(project, step).attributes or {}
    try:
        before = branding_deck.checked(request.before, list(settings.get("pictures") or {})) if request.before else None
        return {"deck": await branding_deck.draft(request.wish, settings, _call_llm, before)}
    except branding_deck.DeckProblem as e:
        raise HTTPException(status_code=422, detail=str(e))


class Keep(BaseModel):
    deck: dict[str, Any] | None = None
    """None: the library's built-in slides, to change in PowerPoint."""
    name: str = Field("", max_length=60)


def _write_deck(root: Path, python: Path, folder: Path, settings: dict[str, Any], deck: dict[str, Any] | None, out: Path) -> None:
    from ..services.component_dependencies import install_requirements, missing_requirements
    from ..services.component_type_resolver import _registry_file, load_registry
    from ..services import branding_write_deck
    registry, rel = _registry_file(root), load_registry(root).get("ReportToolsServerComponent")
    library = next((p for base in ((registry.parent, registry.parent.parent) if registry else ()) if rel and (p := base / rel).is_file()), None)
    if not library or "_built_in_deck" not in library.read_text(encoding="utf-8"):
        raise branding.BrandingProblem(f"This needs version {branding.NEEDS} of the component library.")
    if missing := missing_requirements(root, ["python-pptx"]):
        ok, why = install_requirements(root, missing)
        if not ok:
            raise branding.BrandingProblem(f"What makes PowerPoint files couldn't be installed. {why}")
    here = lambda path: str(folder / Path(str(path)).name)  # noqa: E731
    job = {"library": str(library), "out": str(out), "deck": deck, "branding": {
        **{k: settings.get(k) for k in ("accent_color", "chart_colors", "font_family", "company_name")},
        "logo": here(settings["logo_path"]) if settings.get("logo_path") else None, "pictures": {n: here(p) for n, p in (settings.get("pictures") or {}).items()}}}
    r = subprocess.run([str(python), branding_write_deck.__file__], input=json.dumps(job), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
                       env={**os.environ, "PYTHONUTF8": "1"})
    if r.returncode or not out.is_file():
        print(f"[branding] slides: {r.stderr[-2000:]}")
        raise branding.BrandingProblem("The PowerPoint file couldn't be made.")


@router.post("/{project_id}/{step}/slides")
async def keep_slides(project_id: str, step: str, request: Keep) -> dict[str, Any]:
    """Makes the PowerPoint file and adds it to the branding."""
    async with _lock(project_id):
        project, root = _project(project_id)
        settings, folder = _one(project, step).attributes or {}, branding.folder_of(root, step)
        label = request.name.strip() or "My slides"
        stem = re.sub(r"[^\w-]+", "-", label.lower()).strip("-") or "slides"
        name, n = f"{stem}.pptx", 2
        while (folder / name).exists():
            name, n = f"{stem}-{n}.pptx", n + 1
        try:
            deck = branding_deck.checked(request.deck, list(settings.get("pictures") or {})) if request.deck else None
            await asyncio.to_thread(_write_deck, root, project_service._get_project_python_path(project), folder, settings, deck, folder / name)
        except (branding.BrandingProblem, branding_deck.DeckProblem) as e:
            raise HTTPException(status_code=400, detail=str(e))
        try:
            await _write(project_id, step, branding.with_file(settings, "powerpoint", name, label), [])
        except Exception:
            (folder / name).unlink(missing_ok=True)
            raise
    return {**await read(project_id), "made": name}
