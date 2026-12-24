"""What a connected AI changed in a project, and how to go back.

Before each change the project's files are copied (without `.env`, data or run history). Going back to "before this change" puts
those files in place again, after copying the current ones, so going back can itself be undone.
"""
import hashlib
import json
import re
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

from ..core.config import settings
from .ai_fix_service import _tracked_files

KEEP = 30
_ID = re.compile(r"^\d{8}T\d{12}-[0-9a-f]{4}$")
_STEP = re.compile(r"(?:^|/)defs/([^/]+)/defs\.ya?ml$")


def _root(project_id: str) -> Path:
    return settings.data_dir / "project-history" / project_id


def _files(folder: Path) -> dict[str, Path]:
    base = folder / "files"
    return {f.relative_to(base).as_posix(): f for f in base.rglob("*") if f.is_file()}


def fingerprint(files: dict[str, Path]) -> str:
    h = hashlib.sha256()
    for rel in sorted(files):
        h.update(rel.encode("utf-8") + b"\0" + hashlib.sha256(files[rel].read_bytes()).digest())
    return h.hexdigest()


def begin(project_id: str, project_dir: Path, what: str) -> str:
    """Copy the project as it is now. Follow with `finish`."""
    now = datetime.now(timezone.utc)
    change_id = f"{now:%Y%m%dT%H%M%S%f}-{uuid.uuid4().hex[:4]}"
    folder = _root(project_id) / change_id
    (folder / "files").mkdir(parents=True)
    tracked = _tracked_files(project_dir)
    for rel, src in tracked.items():
        target = folder / "files" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, target)
    _write(folder, {"what": what, "when": now.isoformat(), "before": fingerprint(tracked)})
    return change_id


def _write(folder: Path, meta: dict[str, Any]) -> None:
    (folder / "change.json").write_text(json.dumps(meta), encoding="utf-8")


def _read(folder: Path) -> dict[str, Any] | None:
    try:
        return json.loads((folder / "change.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def finish(project_id: str, project_dir: Path, change_id: str, worked: bool = True) -> bool:
    """Note how the project looks now. A change that changed nothing isn't kept."""
    folder = _root(project_id) / change_id
    meta = _read(folder)
    if meta is None:
        return False
    after = fingerprint(_tracked_files(project_dir))
    if after == meta["before"]:
        shutil.rmtree(folder, ignore_errors=True)
        return False
    if not worked:  # taken out again, but something (a package it needs) was left behind
        meta["what"] = f"Tried and took out again: {meta['what']}"
    _write(folder, {**meta, "after": after})
    for old in sorted(p for p in _root(project_id).iterdir() if p.is_dir())[:-KEEP]:
        shutil.rmtree(old, ignore_errors=True)
    return True


def changes(project_id: str) -> list[dict[str, Any]]:
    """Newest first."""
    root = _root(project_id)
    found = [(p.name, _read(p)) for p in sorted(root.iterdir(), reverse=True)] if root.is_dir() else []
    return [{"change_id": name, **meta} for name, meta in found if meta and meta.get("after")]


def _folder(project_id: str, change_id: str) -> Path:
    folder = _root(project_id) / change_id
    if not _ID.match(change_id or "") or not folder.is_dir():
        raise LookupError(f"There is no change '{change_id}'.")
    return folder


def _step_settings(path: Path) -> dict[str, Any]:
    """A step's settings; a file with several parts is compared by its text."""
    text = path.read_text(encoding="utf-8")
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError:
        return {"file": text}
    return (doc.get("attributes") or {}) if isinstance(doc, dict) else {"file": text}


def differences(project_id: str, project_dir: Path, change_id: str) -> dict[str, Any]:
    """What is different now from just before a change, step by step."""
    before, now = _files(_folder(project_id, change_id)), _tracked_files(project_dir)
    out: dict[str, Any] = {"steps_added": [], "steps_removed": [], "steps_changed": {}, "other_files": []}
    for rel in sorted(set(before) | set(now)):
        a, b = before.get(rel), now.get(rel)
        if rel.endswith("/.dg-community.json") or (a and b and a.read_bytes() == b.read_bytes()):
            continue
        step = _STEP.search(rel)
        if step is None:
            out["other_files"].append(rel)
        elif a is None:
            out["steps_added"].append(step[1])
        elif b is None:
            out["steps_removed"].append(step[1])
        else:
            old, new = _step_settings(a), _step_settings(b)
            out["steps_changed"][step[1]] = {k: {"before": old.get(k), "now": new.get(k)}
                                             for k in sorted(set(old) | set(new)) if old.get(k) != new.get(k)}
    return {k: v for k, v in out.items() if v}


def changed_elsewhere(project_id: str, project_dir: Path, change_id: str) -> bool:
    """Whether someone else (the user, in Designer or an editor) changed the project since this change."""
    later = [c for c in reversed(changes(project_id)) if c["change_id"] >= change_id]
    befores = [c["before"] for c in later[1:]] + [fingerprint(_tracked_files(project_dir))]
    return any(c["after"] != b for c, b in zip(later, befores))


def restore(project_id: str, project_dir: Path, change_id: str) -> None:
    """Put the files back as they were just before a change."""
    before, now = _files(_folder(project_id, change_id)), _tracked_files(project_dir)
    for rel in set(now) - set(before):
        now[rel].unlink(missing_ok=True)
        parent = now[rel].parent
        while parent != project_dir and parent.exists() and not [p for p in parent.iterdir() if p.name != "__pycache__"]:
            shutil.rmtree(parent)  # nothing left but compiled files
            parent = parent.parent
    for rel, src in before.items():
        target = project_dir / rel
        if not target.is_file() or target.read_bytes() != src.read_bytes():
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)
