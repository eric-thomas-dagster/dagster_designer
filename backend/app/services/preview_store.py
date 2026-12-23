"""The last rows shown for each step, kept on disk so they can be shown again at once.

Reading a step's data runs a script in the project's Python (about 4 seconds, most of it imports). The saved copy is
shown while that script gets the current rows, so it is only ever a first look and never replaces the real read.
"""
import hashlib
import json
import os
import shutil
from datetime import datetime, timezone
from pathlib import Path

from ..core.config import settings

# Bigger samples are for profiling; saving them would cost more than it saves.
MAX_ROWS = 1000
MAX_BYTES = 3_000_000


def _root() -> Path:
    return settings.data_dir / "cache" / "previews"


def _project_dir(project_id: str) -> Path:
    return _root() / hashlib.sha256(project_id.encode("utf-8")).hexdigest()[:16]


def _path(project_id: str, asset_key: str, sample_limit: int) -> Path:
    name = hashlib.sha256(f"{asset_key}|{sample_limit}".encode("utf-8")).hexdigest()[:24]
    return _project_dir(project_id) / f"{name}.json"


def save(project_id: str, asset_key: str, sample_limit: int, preview: dict) -> None:
    """Keep a successful preview. Best effort: a failure only means the next look isn't instant."""
    if sample_limit > MAX_ROWS or not preview.get("success"):
        return
    try:
        body = json.dumps({"saved_at": datetime.now(timezone.utc).isoformat(), "preview": preview}, default=str)
        path = _path(project_id, asset_key, sample_limit)
        if len(body) > MAX_BYTES:
            path.unlink(missing_ok=True)  # an older, smaller copy would be out of date
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(body, encoding="utf-8")
        tmp.replace(path)
    except Exception as e:  # noqa: BLE001 -- only a cache
        print(f"[preview] could not save the rows of {asset_key}: {e}", flush=True)


def load(project_id: str, asset_key: str, sample_limit: int) -> dict | None:
    """The saved preview with its `saved_at`, or None."""
    try:
        body = json.loads(_path(project_id, asset_key, sample_limit).read_text(encoding="utf-8"))
        return {**body["preview"], "saved_at": body["saved_at"]}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def forget(project_id: str, asset_key: str, sample_limit: int) -> None:
    """Drop one step's saved rows: reading it now fails, so they no longer describe anything."""
    try:
        _path(project_id, asset_key, sample_limit).unlink(missing_ok=True)
    except OSError:
        pass


def forget_project(project_id: str) -> None:
    shutil.rmtree(_project_dir(project_id), ignore_errors=True)
