"""A new version of a project's component library stays only when the project still loads with it.

Dagster loads a project as a whole, so one part that doesn't get along with the new version would leave nothing on the map.
"""
from __future__ import annotations

import asyncio
import logging
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..core.uv_binary import find_uv_binary, project_subprocess_env
from . import component_dependencies, library_versions

logger = logging.getLogger(__name__)
_FILES = ("pyproject.toml", "uv.lock")


@dataclass(frozen=True)
class Before:
    version: str | None
    files: dict[str, bytes | None]


def remember(project_dir: Path) -> Before:
    return Before(library_versions.installed_version(project_dir),
                  {f: (project_dir / f).read_bytes() if (project_dir / f).exists() else None for f in _FILES})


def put_back(project_dir: Path, before: Before) -> tuple[bool, str]:
    """The library, and what came with it, as they were. (worked, why not)"""
    from . import library_forms
    from .component_type_resolver import _cache
    library_forms.stop(project_dir)
    for name, content in before.files.items():
        if content is None:
            (project_dir / name).unlink(missing_ok=True)
        else:
            (project_dir / name).write_bytes(content)
    # Without --inexact, packages somebody added by hand would be removed.
    how = ["sync", "--inexact", "--frozen"] if before.files["uv.lock"] else ["pip", "install", f"{library_versions.PACKAGE}=={before.version}"]
    try:
        r = subprocess.run([find_uv_binary("uv"), *how], cwd=str(project_dir), env=project_subprocess_env(project_dir),
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
    except Exception as e:
        return False, str(e)[:300]
    finally:
        _cache.clear()
    if r.returncode != 0:
        return False, " | ".join((r.stderr or r.stdout or "").strip().splitlines()[-4:])[:500]
    library_forms.start_for(project_dir)
    now = library_versions.installed_version(project_dir)
    return now == before.version, "" if now == before.version else f"the project now has {now}"


async def problem_with(project: Any, project_dir: Path, before: Before) -> str | None:
    """After an upgrade: None when the project loads, or wouldn't have with the old version either. Otherwise the old version is put
    back, and this is what Dagster said about the new one."""
    from .asset_introspection_service import asset_introspection_service
    new = await asyncio.to_thread(remember, project_dir)
    if new.version == before.version:
        return None
    ok, error = await asset_introspection_service.validate_project_defs_async(project)
    if ok or "timed out" in (error or ""):
        return None
    done, why = await asyncio.to_thread(put_back, project_dir, before)
    if not done:
        logger.warning("Could not put version %s of the library back: %s", before.version, why)
        return f"{error}\n\nVersion {before.version} could not be put back: {why}"
    loaded, _ = await asset_introspection_service.validate_project_defs_async(project)
    if not loaded:  # something else is wrong with the project, and the newer version may be what gets it going
        await asyncio.to_thread(put_back, project_dir, new)
        return None
    return error or "Dagster could not load the project."


async def upgrade(project: Any, project_dir: Path, latest: str | None) -> dict[str, Any]:
    """Everything up to the latest version. {"ok", "error"?, "undone"?, "details"?}"""
    before = await asyncio.to_thread(remember, project_dir)
    wanted = library_versions.upgrade_requirement(component_dependencies.package_pin(project_dir), latest)
    ok, msg = await asyncio.to_thread(component_dependencies.upgrade_package, project_dir, wanted)
    if not ok:
        return {"ok": False, "error": f"Could not upgrade {library_versions.PACKAGE}: {msg}"}
    tried = await asyncio.to_thread(library_versions.installed_version, project_dir)
    wrong = await problem_with(project, project_dir, before)
    if wrong is None:
        return {"ok": True}
    return {"ok": False, "undone": library_versions.installed_version(project_dir) == before.version, "tried": tried, "details": wrong,
            "error": f"This project doesn't load with version {tried} of the component library, so it still has {before.version}."}
