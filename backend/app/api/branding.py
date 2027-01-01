"""The Branding page: one look for what a project sends and shows, kept as a `branding_resource` and its files in the project."""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Callable

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from ..services import branding, branding_deck, branding_links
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
                        "own": sorted({word for k, word in branding.OWN.items() if a.get(k) and str(a[k]).lower() not in ("#7c5cff", "#4136d1", "#4f46e5", "#4f43dd", "#0e9384")})})
    return sorted(out, key=lambda t: (t["kind"], t["name"].lower()))


@router.get("/saved")
async def saved() -> dict[str, Any]:
    """The brandings kept on this computer, for any project."""
    return {"saved": branding.saved()}


@router.delete("/saved/{name}")
async def forget(name: str) -> dict[str, Any]:
    try:
        branding.forget_saved(name)
    except branding.BrandingProblem as e:
        raise HTTPException(status_code=404, detail=str(e))
    return await saved()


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
                          "source": {k: source.get(k) for k in ("url", "branch", "folder", "saved")} if source else None,
                          "sends": branding.sends(source),
                          "mark": branding.mark_of(c.attributes or {}, folder) if source else None,
                          "follows": bool((c.attributes or {}).get("git_url")),
                          "kept_as": branding.kept_as(c.attributes or {}, folder) if folder else None})
    there = await asyncio.to_thread(package_provides, root, branding.COMPONENT)
    return {"brandings": found, "steps": _takers(project), "ready": there is not False, "needs": branding.NEEDS, "saved": branding.saved()}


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
    from ..services import connections
    from .templates_registry import UpdateComponentAttributesRequest, update_component_instance_attributes
    project, root = _project(project_id)
    before = _one(project, step).attributes or {}
    after = {**{k: v for k, v in before.items() if k not in remove}, **change}
    links = branding.links_in_use(after)
    key = connections.key_name(project, connections._Env(root), connections.SERVICES["notion_databases"]) if any(branding_links.notion_id(v) for v in links.values()) else None
    notion = any(branding_links.notion_id(v) for v in links.values())
    signed_in = _notion_sign_in(project) if notion else {}
    google = _google_sign_in(project) if notion or any(branding_links.google_id(v) for v in links.values()) else {}
    for k, v in (("file_links", links), ("notion_token_env_var", key if key != "NOTION_TOKEN" else None),
                 ("notion_oauth_dir", signed_in.get("oauth_dir")), ("notion_state_key", signed_in.get("state_key")),
                 ("google_oauth_dir", google.get("oauth_dir")), ("google_state_key", google.get("state_key"))):
        if v and v != before.get(k):
            change = {**change, k: v}
        elif not v and (k in before or k in change):
            change, remove = {n: x for n, x in change.items() if n != k}, [*(r for r in remove if r != k), *([k] if k in before else [])]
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
        now = _tidy({**request.settings, "file_links": before.get("file_links")}, set(branding._files(folder)) if folder else set())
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
            if f"{branding.STEP}/{name}" in (attributes.get("file_links") or {}):  # this one is meant to stay
                change["file_links"] = {p: v for p, v in attributes["file_links"].items() if p != f"{branding.STEP}/{name}"}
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
    return await _bring(project_id, request.replace, lambda into: branding.read_shared(request.url, into), "the one from that repository")


class Bring(BaseModel):
    replace: bool = False


@router.post("/{project_id}/saved/{name}/bring")
async def bring_saved(project_id: str, name: str, request: Bring) -> dict[str, Any]:
    return await _bring(project_id, request.replace, lambda into: branding.read_saved(name, into), name)


class SaveAs(BaseModel):
    name: str = Field(max_length=100)
    replace: bool = False


@router.post("/{project_id}/{step}/save-as")
async def save_as(project_id: str, step: str, request: SaveAs) -> dict[str, Any]:
    async with _lock(project_id):
        project, root = _project(project_id)
        found, folder = _one(project, step), branding.folder_of(root, step)
        try:
            put = await asyncio.to_thread(branding.save_as, request.name, folder, found.attributes or {}, request.replace)
        except branding.BrandingProblem as e:
            raise HTTPException(status_code=400, detail=str(e))
        except FileExistsError:
            raise HTTPException(status_code=409, detail={"code": "is_there", "message": f"You already have a branding called {request.name.strip()}. Saving replaces it. Projects that use it keep what they have until you update them."})
        if not (branding.source_of(folder) or {}).get("url"):  # one that came from a repository keeps following that
            branding.keep_source(folder, put, found.attributes or {})
    return await read(project_id)


async def _bring(project_id: str, replace: bool, reader: Callable[[Path], tuple[dict[str, Any], dict[str, Any]]], where: str) -> dict[str, Any]:
    async with _lock(project_id):
        project, root = _project(project_id)
        there = next((c for c in project.components or [] if branding.is_branding(c)), None)
        folder = branding.folder_of(root, there.id) if there else None
        source = branding.source_of(folder) if folder else None
        if there and not replace and not branding.kept_as(there.attributes or {}, folder) and (not source or source.get("as_brought") != branding.mark_of(there.attributes or {}, folder)):
            raise HTTPException(status_code=409, detail={"code": "changed_here", "message": f"What you changed here isn't saved anywhere else yet. Using {where} replaces it."})
        with tempfile.TemporaryDirectory() as tmp:
            try:
                settings, came_from = await asyncio.to_thread(reader, Path(tmp) / "b")
                if not there:
                    await _make(project_id, {k: v for k, v in settings.items() if not k.endswith("_path") and k not in (*branding.NAMED, "font_files", "file_links")})
                    project, root = _project(project_id)
                    there = next(c for c in project.components if branding.is_branding(c))
                    folder = branding.folder_of(root, there.id)
            except branding.BrandingProblem as e:
                raise HTTPException(status_code=400, detail=str(e))
            kept = Path(tmp) / "before"
            shutil.copytree(folder, kept)
            try:
                new = {f.name: f for f in (Path(tmp) / "b").iterdir()}
                for name, f in branding._files(folder).items():
                    if name not in new:
                        f.unlink()  # one company's files have no place in the branding of another
                for name, f in new.items():
                    shutil.copyfile(f, folder / name)
                before = there.attributes or {}
                # One that follows a repository goes on with the new one, and stops when this one isn't from a repository.
                follow = branding.following(came_from) if before.get("git_url") and came_from.get("url") else {}
                await _write(project_id, there.id, {**settings, **follow}, [k for k in (*branding.SETTINGS, *branding.FOLLOW) if k in before and k not in settings and k not in follow])
                # Whoever takes a shared branding doesn't change it for everybody, unless they said so for this repository.
                again = source if source and came_from.get("url") and source.get("url") == came_from["url"] else None
                branding.keep_source(folder, {**came_from, **({"sends": True} if branding.sends(again) else {})}, settings)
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


class Follow(BaseModel):
    on: bool


@router.put("/{project_id}/{step}/git/follow")
async def follow(project_id: str, step: str, request: Follow) -> dict[str, Any]:
    """Whether Dagster itself takes what is newest in the repository, when the project starts here and when it is deployed."""
    async with _lock(project_id):
        project, root = _project(project_id)
        before, folder = _one(project, step).attributes or {}, branding.folder_of(root, step)
        try:
            now = branding.following(branding.source_of(folder) if folder else None) if request.on else {}
        except branding.BrandingProblem as e:
            raise HTTPException(status_code=400, detail=str(e))
        await _write(project_id, step, now, [k for k in branding.FOLLOW if k in before and k not in now])
    return await read(project_id)


@router.put("/{project_id}/{step}/git/send")
async def send(project_id: str, step: str, request: Follow) -> dict[str, Any]:
    """Whether what is saved here goes to the repository by itself. The page does the saving, so it can ask when somebody changed it there too."""
    async with _lock(project_id):
        project, root = _project(project_id)
        _one(project, step)
        folder = branding.folder_of(root, step)
        source = branding.source_of(folder) if folder else None
        if not source or not source.get("url"):
            raise HTTPException(status_code=400, detail="This branding doesn't come from a repository.")
        (folder / branding.SOURCE).write_text(json.dumps({**source, "sends": request.on}, indent=1) + "\n", encoding="utf-8")
    return await read(project_id)


@router.post("/{project_id}/{step}/git/share")
async def share(project_id: str, step: str, request: Shared) -> dict[str, Any]:
    async with _lock(project_id):
        project, root = _project(project_id)
        found, folder = _one(project, step), branding.folder_of(root, step)
        source = branding.source_of(folder)
        try:
            if source and source.get("url") == branding._place(request.url)["url"] and not request.replace and await asyncio.to_thread(branding.newest, source) != source.get("commit"):
                raise HTTPException(status_code=409, detail={"code": "newer_there", "message": "Somebody changed the shared branding since it was brought in here. Saving yours replaces what they changed."})
            put = await asyncio.to_thread(branding.share, request.url, folder, found.attributes or {})
        except branding.BrandingProblem as e:
            raise HTTPException(status_code=400, detail=str(e))
        same = source if source and source.get("url") == put["url"] else {}
        branding.keep_source(folder, {**put, "sends": same.get("sends", not same)}, found.attributes or {})
    return await read(project_id)


# Files behind a link

_found: dict[str, tuple[float, str, list[dict[str, Any]]]] = {}  # what a look found: only that can be fetched afterwards
_KEPT = 50 * 60.0  # Notion's own links to files work for an hour


def _drive_sign_in(project: Any) -> str | None:
    """Where the login of the project's Google Drive sign-in is kept."""
    return _google_sign_in(project).get("oauth_dir")


def _google_sign_in(project: Any) -> dict[str, Any]:
    return next((a for c in project.components or [] if "drivemcp." in str((a := c.attributes or {}).get("url") or "") and a.get("oauth_dir")), {})


def _notion_key(project: Any, root: Path) -> str | None:
    from ..services import connections
    try:
        return connections._token(project, connections._Env(root), connections.SERVICES["notion_databases"], None)[1]
    except connections.LookupProblem:
        return None


def _notion_sign_in(project: Any) -> dict[str, Any]:
    """The settings of the project's Notion sign-in, which agents use too: where it is kept here (oauth_dir), and on Dagster+ (state_key)."""
    return next((c.attributes or {} for c in project.components or [] if (c.component_type or "").endswith("NotionMcpServerComponent")), {})


async def sign_in_changed(project_id: str) -> None:
    """Has a branding with files from Notion or Google use the sign-ins the project has now."""
    project, _root = _project(project_id)
    for c in [c for c in project.components or [] if branding.is_branding(c) and (c.attributes or {}).get("file_links")]:
        async with _lock(project_id):
            await _write(project_id, c.id, {}, [])


class Link(BaseModel):
    url: str = Field(min_length=4, max_length=2000)


@router.post("/{project_id}/links/look")
async def look(project_id: str, request: Link) -> dict[str, Any]:
    project, root = _project(project_id)
    try:
        there = await asyncio.wait_for(branding_links.look(request.url, lambda: _notion_key(project, root), _drive_sign_in(project), _notion_sign_in(project).get("oauth_dir")), 170)
    except branding_links.LinkProblem as e:
        raise HTTPException(status_code=422, detail={"code": e.needs or "problem", "message": str(e)})
    except (httpx.HTTPError, TimeoutError):
        raise HTTPException(status_code=422, detail={"code": "problem", "message": "That page took too long to answer. Try again in a moment."})
    for old in [k for k, (at, *_rest) in _found.items() if time.monotonic() - at > _KEPT]:
        _found.pop(old)
    key = uuid.uuid4().hex
    _found[key] = (time.monotonic(), project_id, there["items"])
    return {"look": key, "items": [{"n": n, "name": i["name"], "label": i["label"], "kind": i["kind"], "private": bool(i.get("key"))} for n, i in enumerate(there["items"])],
            "skipped": there["skipped"], "more": there["more"], "signed_in": there["signed_in"]}


class Wanted(BaseModel):
    look: str
    items: dict[int, str] = Field(min_length=1, max_length=60)
    """Which ones, and as what: logo, picture, powerpoint, word, excel, letterhead or font."""
    keep: bool = False
    """Whether they stay up to date with where they came from."""


@router.post("/{project_id}/{step}/links/bring")
async def bring_links(project_id: str, step: str, request: Wanted) -> dict[str, Any]:
    at, whose, found = _found.get(request.look, (0.0, "", []))
    if whose != project_id or time.monotonic() - at > _KEPT:
        raise HTTPException(status_code=409, detail="It has been a while since this was looked up. Look again, then pick.")
    if any(n not in range(len(found)) or kind not in branding.KINDS for n, kind in request.items.items()):
        raise HTTPException(status_code=400, detail="That isn't one of the files that were found.")
    project, _root = _project(project_id)
    _one(project, step)
    picked = [(found[n], kind) for n, kind in request.items.items()]
    got = await branding_links.fetch([i for i, _ in picked], _drive_sign_in(project), _notion_sign_in(project).get("oauth_dir"))
    failed: list[dict[str, str]] = []
    async with _lock(project_id):
        project, root = _project(project_id)
        attributes, folder = dict(_one(project, step).attributes or {}), branding.folder_of(root, step)
        change: dict[str, Any] = {}
        links = dict(attributes.get("file_links") or {})
        new: list[Path] = []
        taken = set(branding._files(folder))
        try:
            for (item, kind), data in zip(picked, got):
                if isinstance(data, str):
                    failed.append({"name": item["name"], "why": data})
                    continue
                try:
                    name = branding.checked_file(kind, re.sub(r"[/\\]+", "-", item["name"]), data)  # a title at Google can have a slash in it
                except branding.BrandingProblem as e:
                    failed.append({"name": item["name"], "why": str(e)})
                    continue
                if name in taken and (folder / name).read_bytes() == data:
                    pass  # it is here already, maybe as something else
                else:
                    stem, end, n = Path(name).stem, Path(name).suffix, 2
                    while name in taken:
                        name, n = f"{stem} {n}{end}", n + 1
                    (folder / name).write_bytes(data)
                    new.append(folder / name)
                    taken.add(name)
                if kind == "font" and not attributes.get("font_files") and (family := branding.font_name(folder / name)):
                    change["font_family"] = attributes["font_family"] = family
                label, same = item["label"], {k for s in branding.NAMED for k, p in (attributes.get(s) or {}).items() if p != f"{branding.STEP}/{name}"}
                while label in same:
                    label += " 2"
                now = branding.with_file(attributes, kind, name, label)
                attributes.update(now)
                change.update(now)
                if request.keep:
                    links[f"{branding.STEP}/{name}"] = item["link"]
                else:
                    links.pop(f"{branding.STEP}/{name}", None)
            if change:
                change["file_links"] = links
                await _write(project_id, step, change, [])
        except Exception:
            for f in new:
                f.unlink(missing_ok=True)
            raise
    return {**await read(project_id), "failed": failed, "brought": len(picked) - len(failed)}


@router.post("/{project_id}/{step}/links/newest")
async def newest_links(project_id: str, step: str) -> dict[str, Any]:
    """The copies here of the files that stay up to date. Dagster fetches its own (the library's `file_links`)."""
    project, root = _project(project_id)
    links = (_one(project, step).attributes or {}).get("file_links") or {}
    got = await branding_links.newest(links, lambda: _notion_key(project, root), _drive_sign_in(project), _notion_sign_in(project).get("oauth_dir"))
    async with _lock(project_id):
        project, root = _project(project_id)
        attributes, folder = _one(project, step).attributes or {}, branding.folder_of(root, step)
        still = attributes.get("file_links") or {}
        change, changed, failed = branding.put_newest(attributes, folder, {p: d for p, d in got.items() if still.get(p) == links[p]})
        if change:
            await _write(project_id, step, change, [])
            for name in {p.rsplit("/", 1)[-1] for p in branding.files_in(attributes) - branding.files_in({**attributes, **change})}:
                (folder / name).unlink(missing_ok=True)
    return {**await read(project_id), "changed": changed, "failed": failed}


@router.delete("/{project_id}/{step}/links/{name}")
async def let_go(project_id: str, step: str, name: str) -> dict[str, Any]:
    """The file stays, and no longer follows where it came from."""
    async with _lock(project_id):
        project, _root = _project(project_id)
        links = (_one(project, step).attributes or {}).get("file_links") or {}
        await _write(project_id, step, {"file_links": {p: v for p, v in links.items() if p != f"{branding.STEP}/{name}"}}, [])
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
