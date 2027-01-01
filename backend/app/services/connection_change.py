"""Changing or removing a connection, a step, a check or a schedule that is live on Dagster+: its own settings from its repository, and a
draft with only the lines that change."""
from typing import Any

from . import live_step, plus_change
from .agent_change import _attributes, _class, _parts, _same_end, _strings, difference
from .yaml_patch import patched


def find(texts: dict[str, str], name: str, unnamed: dict[str, str]) -> tuple[str, int] | None:
    """(file, which part of it) that sets up this connection. `unnamed`: {class: the name it has when none is given}."""
    others = None
    for path, text in texts.items():
        for i, (_, doc) in enumerate(_parts(text)):
            if not isinstance(doc, dict) or not doc.get("type"):
                continue
            named = _attributes(doc).get("resource_key")
            if named == name:
                return path, i
            # A search server also makes the tool server that agents call, under a name of its own.
            if (named and _attributes(doc).get("mcp_server_resource_key") == name) or not named and unnamed.get(_class(doc["type"])) == name:
                others = others or (path, i)
    return others


def only_changed(before: dict[str, Any], settings: dict[str, Any], fields: dict[str, Any]) -> dict[str, Any]:
    """The settings without what the form filled in by itself: a default, or nothing, that the file doesn't say."""
    def filled_in(name: str, value: Any) -> bool:
        return name not in before and (value in (None, "", [], {}) or value == (fields.get(name) or {}).get("default"))
    return {k: v for k, v in settings.items() if not filled_in(k, v)}


def with_settings(text: str, part: int, settings: dict[str, Any]) -> str:
    """The file with other settings in this part. Every other line stays as it was, with its own line ends."""
    parts = _parts(text)
    piece, doc = parts[part]
    pieces = [p for p, _ in parts]
    pieces[part] = _same_end(piece, patched(piece, {**doc, "attributes": settings}))
    out = "".join(pieces)
    return out.replace("\n", "\r\n") if "\r\n" in text else out


async def look(project: Any, code_location: str, name: str, kind: str = "connection", asset: str = "") -> dict[str, Any]:
    """Where its settings are, and what they say. `component`: which part of the library it is, None for one of their own."""
    from .dagster_plus_token import project_token
    from .genie_service import _fetch_schema, fetch_manifest
    from .plus_live import _steps
    from .promotion_service import _resolve_target_git_branch
    home = await plus_change.home_of(project, code_location)
    # The branch its pull request will go to, which is another one when this is a branch deployment.
    ref = await _resolve_target_git_branch(project.dagster_plus_org or "", project_token(project), project.dagster_plus_deployment, home.default_branch, project.dagster_plus_region)
    async with plus_change.GitHub(home.owner_repo) as gh:
        paths = await gh.files(ref)
        texts = {f["path"]: f["text"] for f in (await _steps(gh, home.defs_subdir, ref)).values()}
    catalog = {_class(c.get("component_type")): c for c in (await fetch_manifest()).get("components") or [] if c.get("id") and c.get("component_type")}
    unnamed = {}
    for other in {_class(d["type"]) for t in texts.values() for _, d in _parts(t) if isinstance(d, dict) and d.get("type") and not _attributes(d).get("resource_key")} if kind == "connection" else ():
        about = catalog.get(other) or {}
        if about.get("category") == "resource" and about.get("schema_url"):
            unnamed[other] = (((await _fetch_schema(about["schema_url"]) or {}).get("attributes") or {}).get("resource_key") or {}).get("default")
    found = find(texts, name, unnamed) if kind == "connection" else live_step.find(texts, kind, name, asset)
    if found is None and kind == "check" and name in live_step.OWN_CHECKS:
        raise plus_change.ChangeError(f"This check comes with the step that makes {asset}. Change it in that step.")
    if found is None:
        raise plus_change.ChangeError(f"No settings file in {home.owner_repo} sets up '{name}' on its own, so it's written in Python, or made together with others. Change it there: https://github.com/{home.owner_repo}")
    path, part = found
    doc = _parts(texts[path])[part][1]
    own = _class(doc["type"]) not in catalog
    return {"component": None if own else catalog[_class(doc["type"])]["id"], "schema_url": None if own else catalog[_class(doc["type"])].get("schema_url"), "type": doc["type"],
            "attributes": _attributes(doc), "path": path, "part": part, "text": texts[path], "url": f"https://github.com/{home.owner_repo}/blob/{ref}/{path}", "repository": home.owner_repo,
            "together": name not in {v for k, v in _attributes(doc).items() if isinstance(v, str) and (k == "name" or k.endswith(("_name", "_key")) or k == "key")}, "paths": paths, "names": (names := live_step.names_of(_attributes(doc), kind, name)), "used_by": live_step.used_by(texts, path, part, names)}


async def draft(project: Any, code_location: str, name: str, settings: dict[str, Any], kind: str = "connection", asset: str = "") -> dict[str, Any]:
    """{edit, difference} for a draft. Nothing is sent."""
    from .genie_service import _fetch_schema
    now = await look(project, code_location, name, kind, asset)
    about = await _fetch_schema(now["schema_url"]) if now["schema_url"] else None
    settings = only_changed(now["attributes"], settings, (about or {}).get("attributes") or {})
    if settings == now["attributes"]:
        raise plus_change.ChangeError("Nothing was changed.")
    if now["used_by"] and (gone := sorted((now["names"] & _strings(now["attributes"])) - _strings(settings))):
        raise plus_change.ChangeError(f"{', '.join(now['used_by'])} still use{'s' if len(now['used_by']) == 1 else ''} the name {gone[0]}. Keep it, or change those first.")
    after = with_settings(now["text"], now["part"], settings)
    return {"type": now["type"], "difference": difference(now["text"], after), "edit": {"path": now["path"], "before": now["text"], "after": after}}


async def removal(project: Any, code_location: str, name: str, kind: str, asset: str = "") -> dict[str, Any]:
    """{type, edit, difference} for a draft that takes it out. Nothing is sent."""
    now = await look(project, code_location, name, kind, asset)
    files = live_step.files_without(now["path"], now["text"], now["part"], now["paths"])
    said = [difference(now["text"], files[0]["after"] or ""), *(f"-{f['path']}" for f in files[1:])]
    why = f"Takes '{name}' out. What it made before stays where it is." + (f" Still used by {', '.join(now['used_by'])}." if now["used_by"] else "")
    return {"type": now["type"], "difference": "\n".join(said), "edit": {"files": files, "why": why}}
