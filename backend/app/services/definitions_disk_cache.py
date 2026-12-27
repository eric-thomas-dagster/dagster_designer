"""Remembers a project's `dg list defs` result on disk, so reopening a project doesn't pay for loading every definition again.

Loading definitions is the slowest thing the app does (seconds for a small project, a minute or more with dbt), and the in-memory cache
only lasts 60 seconds and dies with the app. The result only changes when the project's files do, so it is stored with a fingerprint of
those files (path and content of everything that can affect definitions, and which packages are installed), taken before the load
began, and reused while the fingerprint is unchanged.

Anything that must see the truth -- validation after an edit, "regenerate", a saved file -- clears the entry through
``invalidate_project_caches`` / ``clear_cache``, and any edit changes the fingerprint anyway. Only successful loads are stored.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path
from typing import Any

from ..core.config import settings

# Directories whose contents can't change what loads (kept in step with asset_introspection_service._NON_DEFINITION_PREFIXES).
_SKIP_DIRS = {"data", ".venv", "venv", ".designer_dagster_home", "logs", "node_modules", ".git", "__pycache__"}
# Copies and build results that loading a project writes itself, from files that are in the fingerprint already.
_WRITTEN_BY_LOADING = {".local_defs_state"}
SCHEMA_VERSION = 2
# Even an unchanged project is re-read after this long: definitions can depend on things outside the folder (a database, an API).
MAX_AGE_SECONDS = 24 * 3600


def project_fingerprint(project_dir: Path) -> str:
    """Hash of path + content for every file that can affect definitions, and of what is installed. A save writes every step's
    file again, mostly unchanged, so the modified time says too little; it only decides whether a file is read again."""
    h = hashlib.sha256()
    from .component_schema_store import _site_packages
    try:
        site = _site_packages(project_dir)
        for entry in sorted(os.scandir(site), key=lambda e: e.name) if site else ():
            if entry.name.endswith((".dist-info", ".pth")):
                h.update(f"{entry.name}\0{entry.stat().st_mtime_ns}\n".encode("utf-8", "replace"))
    except OSError:
        pass
    root = str(project_dir)
    for dirpath, dirnames, filenames in os.walk(root):
        skip = _SKIP_DIRS | _WRITTEN_BY_LOADING | ({"target"} if "dbt_project.yml" in filenames else set())
        dirnames[:] = sorted(d for d in dirnames if d not in skip and not d.startswith(".tmp_dagster_home_"))
        for name in sorted(filenames):
            if name.endswith((".pyc", ".log")):
                continue
            full = os.path.join(dirpath, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            h.update(f"{os.path.relpath(full, root)}\0{_content(full, st)}\n".encode("utf-8", "replace"))
    return h.hexdigest()


_READ_UP_TO = 2_000_000
_contents: dict[str, tuple[int, int, str]] = {}


def _content(path: str, st: os.stat_result) -> str:
    if st.st_size > _READ_UP_TO:
        return f"{st.st_size} {st.st_mtime_ns}"
    known = _contents.get(path)
    # Two writes can share a modified time, so a file that was written just now is read every time.
    if known and known[:2] == (st.st_size, st.st_mtime_ns) and time.time_ns() - st.st_mtime_ns > 2_000_000_000:
        return known[2]
    try:
        with open(path, "rb") as f:
            digest = hashlib.sha256(f.read()).hexdigest()
    except OSError:
        return f"{st.st_size} {st.st_mtime_ns}"
    if len(_contents) > 50_000:
        _contents.clear()
    _contents[path] = (st.st_size, st.st_mtime_ns, digest)
    return digest


def _path(project_id: str, cache_dir: Path | None) -> Path:
    safe = "".join(c for c in project_id if c.isalnum() or c in "-_")
    return (cache_dir or settings.data_dir / "definitions_cache") / f"{safe}.json"


def read_since(project_id: str, seconds: float, cache_dir: Path | None = None) -> bool:
    """Whether the stored result was read that recently."""
    try:
        return time.time() - _path(project_id, cache_dir).stat().st_mtime < seconds
    except OSError:
        return False


def load(project_id: str, project_dir: Path, cache_dir: Path | None = None, fingerprint: str | None = None) -> dict[str, Any] | None:
    """The stored result if it is current for this project's files, else None. Never raises."""
    try:
        entry = json.loads(_path(project_id, cache_dir).read_text(encoding="utf-8"))
        if entry.get("version") != SCHEMA_VERSION or time.time() - entry["saved_at"] > MAX_AGE_SECONDS:
            return None
        if entry["fingerprint"] != (fingerprint or project_fingerprint(project_dir)):
            return None
        return entry["data"]
    except Exception:
        return None


def store(project_id: str, project_dir: Path, data: dict[str, Any], load_seconds: float | None = None, cache_dir: Path | None = None,
          fingerprint: str | None = None) -> None:
    """Best effort: a cache that can't be written is just a cache that doesn't help. `fingerprint`: the files as the load found them."""
    try:
        target = _path(project_id, cache_dir)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".tmp")
        tmp.write_text(json.dumps({
            "version": SCHEMA_VERSION,
            "saved_at": time.time(),
            "fingerprint": fingerprint or project_fingerprint(project_dir),
            "load_seconds": load_seconds,
            "data": data,
        }), encoding="utf-8")
        os.replace(tmp, target)
    except Exception:
        pass


def clear(project_id: str, cache_dir: Path | None = None) -> None:
    try:
        _path(project_id, cache_dir).unlink(missing_ok=True)
    except Exception:
        pass
