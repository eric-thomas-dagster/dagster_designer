"""Find files in a project without walking its environment."""

import os
from collections.abc import Iterator
from pathlib import Path

# Never the project's own files: a .venv alone is ~10,000 folders, 5+ seconds per search on Windows.
SKIP_DIRS = frozenset({
    ".venv", "venv", "node_modules", ".git", "__pycache__", ".local_defs_state", ".designer_dagster_home",
})


def find_files(root: Path, filename: str, skip: frozenset[str] = SKIP_DIRS) -> Iterator[Path]:
    """Every `filename` under `root`. Unlike rglob + a filter, skipped folders are never entered."""
    for folder, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in skip)
        if filename in files:
            yield Path(folder) / filename


def find_defs_dir(root: Path, component_id: str) -> Path | None:
    """The project's defs/<component_id> folder (the id may have several parts, "a/b")."""
    for folder, dirs, _files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        if os.path.basename(folder) == "defs" and (Path(folder) / component_id).is_dir():
            return Path(folder) / component_id
    return None
