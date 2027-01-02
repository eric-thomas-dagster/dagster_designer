"""Which version of the component library a step's settings need.

The library keeps a record of it (settings_history.json): every setting, and the version it came in with. A project on Dagster+ may run
an older one than the newest, which is what Designer's forms are made from. So a change that uses something newer brings that version
along, in the same pull request, and says so.
"""
from __future__ import annotations

import json
import logging
import time
from pathlib import PurePosixPath
from typing import Any

import httpx
import yaml

from . import library_versions, plus_change

logger = logging.getLogger(__name__)
URL = f"https://raw.githubusercontent.com/{library_versions.REPO}/main/settings_history.json"
_TTL = 900
_kept: dict[str, Any] = {"at": float("-inf"), "history": {}}


async def history() -> dict[str, Any]:
    """{component id: {"since"?, "settings": {name: version or None}}}. Empty when it can't be read: nothing is known to be too new then."""
    if time.monotonic() - _kept["at"] < _TTL:
        return _kept["history"]
    try:
        async with httpx.AsyncClient() as client:
            answer = await client.get(URL, timeout=15.0)
            answer.raise_for_status()
            _kept["history"] = answer.json()["components"]
    except (httpx.HTTPError, ValueError, KeyError) as e:
        logger.info("Could not read which version each setting came in with: %s", e)
    _kept["at"] = time.monotonic()
    return _kept["history"]


def _steps(text: str | None) -> dict[str, set[str]]:
    """The library parts in a step file, by class, with the settings each has."""
    try:
        docs = [d for d in yaml.safe_load_all(text or "") if isinstance(d, dict)]
    except yaml.YAMLError:
        return {}
    out: dict[str, set[str]] = {}
    for d in docs:
        package, _, name = str(d.get("type") or "").rpartition(".")
        if package.split(".")[0] == plus_change._LIBRARY_MODULE:
            out.setdefault(name, set()).update(k for k in (d.get("attributes") or {}) if isinstance(k, str))
    return out


def _newest(versions: list[str]) -> str:
    return max(versions, key=library_versions.parse_version)


async def needed(before: str | None, after: str) -> tuple[str, str] | None:
    """(version, what needs it, in words) for what a step file has that it didn't have before."""
    from . import genie_service
    old, new = _steps(before), _steps(after)
    if not new:
        return None
    known, catalog = await history(), (await genie_service.fetch_manifest()).get("components") or []
    by_class = {str(c.get("component_type") or "").split(".")[-1]: c for c in catalog}
    found: list[tuple[str, str]] = []
    for name, settings in new.items():
        entry = by_class.get(name) or {}
        was = known.get(entry.get("id") or "")
        if not was:
            continue
        label = entry.get("name") or entry["id"]
        if name not in old and was.get("since"):
            found.append((was["since"], label))
        for s in settings - old.get(name, set()):
            if since := was["settings"].get(s):
                found.append((since, f"{s} of {label}"))
    if not found:
        return None
    version = _newest([v for v, _ in found])
    return version, next(what for v, what in found if v == version)


async def bring_along(gh: Any, ref: str, files: dict[str, str | None]) -> tuple[dict[str, str | None], str | None]:
    """The files of a change, with the project's library raised to what they need, and a sentence about it when that was so."""
    needs: dict[str, list[tuple[str, str]]] = {}
    paths = None
    for path, text in files.items():
        if text and PurePosixPath(path).name in ("defs.yaml", "component.yaml") and (need := await needed(await gh.read(path, ref), text)):
            paths = paths if paths is not None else set(await gh.files(ref))
            toml = next((t for t in (str(p / "pyproject.toml") for p in PurePosixPath(path).parents) if t in paths), None)
            if toml:
                needs.setdefault(toml, []).append(need)
    said = None
    for toml, wanted in needs.items():
        version = _newest([v for v, _ in wanted])
        what = next(w for v, w in wanted if v == version)
        now = files.get(toml) or await gh.read(toml, ref) or ""
        if not plus_change.has_library(now):
            continue  # it comes from somewhere else, such as the library's own installer
        lock = str(PurePosixPath(toml).with_name("uv.lock"))
        locked = library_versions.locked_version(await gh.read(lock, ref) or "") if lock in (paths or ()) else None
        if locked and not library_versions.is_newer(version, locked) and plus_change.allows(now, locked):
            continue
        after = plus_change.with_requirements(now, [f"{plus_change.LIBRARY}>={version}"])
        if after == now:
            continue
        latest = ((await library_versions.pypi_info(version)) or {}).get("latest")
        if latest and library_versions.is_newer(version, latest):
            raise plus_change.ChangeError(f"{what} comes with version {version} of the component library, which isn't out yet. The newest is {latest}.")
        files = {**files, toml: after}
        said = f"This also moves the project's component library to version {version} or newer, because {what} needs it."
    return files, said
