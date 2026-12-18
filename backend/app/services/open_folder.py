"""Which project a folder on disk is, for opening a project from the OS (the desktop app's `designer .`, Open Recent, a folder
dropped on the Dock icon, `dagster-designer://open?path=...`).

Designer keeps its projects in its own projects folder, so a folder is one of:
- "existing": a Designer project's own folder (or a folder inside it);
- "imported": a folder Designer imported earlier; the answer is Designer's copy of it;
- "importable": a Dagster project Designer doesn't have yet (it has a pyproject.toml); the caller may offer to import it;
- otherwise not a Dagster project (ValueError).
"""

from __future__ import annotations

import json
import os
from pathlib import Path


def _same(a: Path, b: Path) -> bool:
    return os.path.normcase(str(a)) == os.path.normcase(str(b))


def _inside(child: Path, parent: Path) -> bool:
    c, p = os.path.normcase(str(child)), os.path.normcase(str(parent))
    return c == p or c.startswith(p.rstrip("\\/") + os.sep)


def resolve_folder(projects_dir: Path, raw_path: str) -> dict:
    """{"status": "existing"|"imported"|"importable", "path", "project_id"?, "name"}. Raises ValueError with a readable reason."""
    if not raw_path or not raw_path.strip():
        raise ValueError("No folder given.")
    folder = Path(raw_path.strip()).expanduser()
    if not folder.is_absolute():
        raise ValueError(f"{raw_path} is not an absolute path.")
    try:
        folder = folder.resolve()
    except OSError:
        pass
    if not folder.is_dir():
        raise ValueError(f"{folder} doesn't exist or isn't a folder.")

    projects_dir = projects_dir.resolve()
    best = None  # (match depth, status, id, name): the deepest project folder containing `folder` wins
    for meta in projects_dir.glob("*.json"):
        try:
            data = json.loads(meta.read_text(encoding="utf-8"))
        except Exception:
            continue
        pid, name = data.get("id"), data.get("name") or ""
        if not pid or data.get("is_dagster_plus"):
            continue
        own = projects_dir / (data.get("directory_name") or pid)
        if _inside(folder, own.resolve()):
            depth = len(own.parts)
            if best is None or depth > best[0]:
                best = (depth, "existing", pid, name)
        imported_from = data.get("imported_from")
        if imported_from and best is None and _same(folder, Path(imported_from)):
            best = (0, "imported", pid, name)
    if best is not None:
        return {"status": best[1], "path": str(folder), "project_id": best[2], "name": best[3]}

    if (folder / "pyproject.toml").is_file():
        return {"status": "importable", "path": str(folder), "name": folder.name}
    raise ValueError(f"{folder} isn't a Dagster project (it has no pyproject.toml).")
