"""Changing a connection that is live on Dagster+: its own settings from its repository, and a draft with only the lines that change."""
from typing import Any

from . import plus_change
from .agent_change import _attributes, _class, _parts, _same_end, difference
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


async def look(project: Any, code_location: str, name: str) -> dict[str, Any]:
    """Where its settings are, and what they say. `component`: which part of the library it is."""
    from .dagster_plus_token import project_token
    from .genie_service import _fetch_schema, fetch_manifest
    from .plus_live import _steps
    from .promotion_service import _resolve_target_git_branch
    home = await plus_change.home_of(project, code_location)
    # The branch its pull request will go to, which is another one when this is a branch deployment.
    ref = await _resolve_target_git_branch(project.dagster_plus_org or "", project_token(project), project.dagster_plus_deployment, home.default_branch, project.dagster_plus_region)
    async with plus_change.GitHub(home.owner_repo) as gh:
        texts = {f["path"]: f["text"] for f in (await _steps(gh, home.defs_subdir, ref)).values()}
    catalog = {_class(c.get("component_type")): c for c in (await fetch_manifest()).get("components") or [] if c.get("id") and c.get("component_type")}
    unnamed = {}
    for kind in {_class(d["type"]) for t in texts.values() for _, d in _parts(t) if isinstance(d, dict) and d.get("type") and not _attributes(d).get("resource_key")}:
        about = catalog.get(kind) or {}
        if about.get("category") == "resource" and about.get("schema_url"):
            unnamed[kind] = (((await _fetch_schema(about["schema_url"]) or {}).get("attributes") or {}).get("resource_key") or {}).get("default")
    found = find(texts, name, unnamed)
    if found is None:
        raise plus_change.ChangeError(f"No settings file in {home.owner_repo} sets up '{name}', so it's written in Python. Change it there: https://github.com/{home.owner_repo}")
    path, part = found
    url = f"https://github.com/{home.owner_repo}/blob/{ref}/{path}"
    doc = _parts(texts[path])[part][1]
    if _class(doc["type"]) not in catalog:
        raise plus_change.ChangeError(f"'{name}' is a component of your own, so there is no form for it here. Change its file: {url}")
    return {"component": catalog[_class(doc["type"])]["id"], "schema_url": catalog[_class(doc["type"])].get("schema_url"), "type": doc["type"], "attributes": _attributes(doc), "path": path, "part": part, "text": texts[path], "url": url, "repository": home.owner_repo}


async def draft(project: Any, code_location: str, name: str, settings: dict[str, Any]) -> dict[str, Any]:
    """{edit, difference} for a draft. Nothing is sent."""
    from .genie_service import _fetch_schema
    now = await look(project, code_location, name)
    about = await _fetch_schema(now["schema_url"]) if now["schema_url"] else None
    settings = only_changed(now["attributes"], settings, (about or {}).get("attributes") or {})
    if settings == now["attributes"]:
        raise plus_change.ChangeError("Nothing was changed.")
    after = with_settings(now["text"], now["part"], settings)
    return {"type": now["type"], "difference": difference(now["text"], after), "edit": {"path": now["path"], "before": now["text"], "after": after}}
