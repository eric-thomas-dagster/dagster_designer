"""The components a project defines in its own Python code, kept on disk.

Finding them starts dg: about 5 seconds on Windows, during which nothing else can read the project, every time one is opened.
They only change with the project's Python files or with what is installed.
"""
import hashlib
import json
import os
from pathlib import Path

from ..core.config import settings
from .component_schema_store import _site_packages

_NOT_CODE = {"__pycache__", "node_modules", "target", "dist", "build"}


def path_for(project_dir: Path, work_dir: Path, root_module: str) -> Path | None:
    """Where the answer for the project as it is now is kept."""
    site = _site_packages(project_dir)
    if site is None:
        return None
    h = hashlib.sha256(f"{root_module}\0{work_dir}\n".encode("utf-8", "replace"))
    try:
        for name in sorted(n for n in os.listdir(site) if n.endswith((".dist-info", ".pth"))):
            h.update(f"{name}\n".encode("utf-8", "replace"))
        for folder, folders, names in os.walk(work_dir):
            folders[:] = sorted(f for f in folders if f not in _NOT_CODE and not f.startswith("."))
            for name in sorted(names):
                if name.endswith(".py") or name in ("pyproject.toml", "dg.toml"):
                    s = os.stat(os.path.join(folder, name))
                    h.update(f"{os.path.relpath(folder, work_dir)}/{name}\0{s.st_size}\0{s.st_mtime_ns}\n".encode("utf-8", "replace"))
    except OSError:
        return None
    return settings.data_dir / "cache" / "own_components" / f"{h.hexdigest()[:32]}.json"


def load(path: Path | None) -> list[dict] | None:
    try:
        found = json.loads(path.read_text(encoding="utf-8")) if path else None
    except (OSError, ValueError):
        return None
    return found if isinstance(found, list) else None


def save(path: Path | None, components: list[dict]) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(components), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        pass
