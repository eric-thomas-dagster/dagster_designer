"""Watch a project's folder for changes made outside Designer (Claude Code, an editor, `git pull`).

The web app subscribes per open project (GET /projects/{id}/watch, server-sent events) and refreshes its graph, component
list and open files when something changes. Watching lives in the backend rather than the desktop shell so the plain web app
gets it too.

Two kinds of noise are kept out:
- Folders nobody edits by hand: virtualenvs, git internals, caches, dbt's build output (see `is_ignored`).
- Designer's own writes. Any request that names a project (its id is in the URL) marks that project busy for the request's
  duration plus a short tail (see `QUIET_SECONDS`); changes that arrive while it is busy are Designer's and are dropped.
"""

from __future__ import annotations

import asyncio
import os
import re
import time
from pathlib import Path
from typing import AsyncIterator, Iterable

# Directory names never worth reporting, wherever they appear.
IGNORED_DIRS = frozenset({
    ".git", ".hg", ".svn",
    ".venv", "venv", ".tox", ".nox",
    "node_modules",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".ipynb_checkpoints",
    ".dagster", ".dagster_home", "dagster_home", ".designer_dagster_home", ".local_defs_state", ".dg",
    ".idea", ".vscode", ".cursor",
})
# dbt's own output folders: ignored only inside a dbt project (next to dbt_project.yml), since `target` or `logs` could be a
# real package elsewhere.
DBT_OUTPUT_DIRS = frozenset({"target", "dbt_packages", "logs"})
IGNORED_SUFFIXES = (".pyc", ".pyo", ".swp", ".swo", ".swx", ".tmp", "~", ".lock", ".log", ".duckdb.wal", ".db-journal")
IGNORED_NAMES = frozenset({".DS_Store", "Thumbs.db", "4913"})  # 4913: vim's write-permission probe file
IGNORED_PREFIXES = (".#", ".tmp_dagster_home")

# How long after a Designer request touching a project its file changes still count as Designer's own. Covers the watcher's
# debounce plus filesystem event latency.
QUIET_SECONDS = 2.5
DEBOUNCE_MS = 700

_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)

_busy_count: dict[str, int] = {}
_quiet_until: dict[str, float] = {}
# Batches to hand to the pages watching a project (one list per open page): changes a connected AI made through Designer.
_subscribers: dict[str, list[list[dict]]] = {}
# In an announced batch: nothing to reload in Dagster (that is already done), just show the project as it is now.
ANNOUNCED_PATH = ".designer/ai-change"
#: How soon a page hears of what was announced.
ANNOUNCE_CHECK_SECONDS = 0.25


def project_ids_in(url_path: str) -> set[str]:
    """Project ids named in a request path (ids are UUIDs)."""
    return {m.lower() for m in _UUID.findall(url_path)}


_BODY_ID = re.compile(rb'"project_id"\s*:\s*"([0-9a-fA-F-]{36})"')


def project_ids_in_body(body: bytes) -> set[str]:
    """Project ids a JSON request names in its body (adding or changing a step does, instead of in the address)."""
    return {m.decode().lower() for m in _BODY_ID.findall(body)}


def mark_busy(project_ids: Iterable[str]) -> None:
    for pid in project_ids:
        _busy_count[pid] = _busy_count.get(pid, 0) + 1


def mark_done(project_ids: Iterable[str], now: float | None = None) -> None:
    now = time.monotonic() if now is None else now
    for pid in project_ids:
        left = _busy_count.get(pid, 1) - 1
        if left <= 0:
            _busy_count.pop(pid, None)
        else:
            _busy_count[pid] = left
        _quiet_until[pid] = now + QUIET_SECONDS


def announce(project_id: str) -> None:
    """Tell every page showing this project that something Designer itself did (not from that page) changed it."""
    for pending in _subscribers.get(project_id.lower(), []):
        pending[:] = [c for c in pending if c["kind"] != "modified"] + [{"kind": "modified", "path": ANNOUNCED_PATH}]


def show_agent(project_id: str, **what) -> None:
    """Let every page showing this project follow a connected AI that is building or trying an agent."""
    for pending in _subscribers.get(project_id.lower(), []):
        pending.append({"kind": "agent", "path": ANNOUNCED_PATH, **what})


def is_quiet(project_id: str, now: float | None = None) -> bool:
    """True while Designer itself may be writing to the project (so changes now are its own)."""
    now = time.monotonic() if now is None else now
    pid = project_id.lower()
    return _busy_count.get(pid, 0) > 0 or _quiet_until.get(pid, 0.0) > now


def is_ignored(rel_parts: tuple[str, ...], is_dbt_project_dir) -> bool:
    """Whether a changed path (relative to the project, split into parts) is noise. `is_dbt_project_dir(parts)` says whether
    the folder made of those leading parts is a dbt project."""
    if not rel_parts:
        return True
    name = rel_parts[-1]
    if name in IGNORED_NAMES or name.endswith(IGNORED_SUFFIXES) or name.startswith(IGNORED_PREFIXES):
        return True
    for i, part in enumerate(rel_parts[:-1] if len(rel_parts) > 1 else ()):
        if part in IGNORED_DIRS or part.endswith(".egg-info"):
            return True
        if part in DBT_OUTPUT_DIRS and is_dbt_project_dir(rel_parts[:i]):
            return True
    # The changed thing may itself be an ignored folder (created or deleted as a whole).
    if name in IGNORED_DIRS:
        return True
    if name in DBT_OUTPUT_DIRS and is_dbt_project_dir(rel_parts[:-1]):
        return True
    return False


class _Filter:
    """watchfiles filter for one project folder."""

    def __init__(self, root: Path):
        self.root = root
        self._dbt_cache: dict[tuple[str, ...], bool] = {}

    def is_dbt_project_dir(self, parts: tuple[str, ...]) -> bool:
        if parts not in self._dbt_cache:
            self._dbt_cache[parts] = (self.root.joinpath(*parts) / "dbt_project.yml").exists()
        return self._dbt_cache[parts]

    def relative_parts(self, path: str) -> tuple[str, ...] | None:
        # This runs on the server's own thread for every file an install writes (some 25,000), so asking the disk about
        # each one froze every page for many seconds. The watched folder is already resolved: compare the text.
        start = str(self.root) + os.sep
        if os.path.normcase(path[:len(start)]) == os.path.normcase(start):
            return tuple(p for p in path[len(start):].replace("\\", "/" if os.sep == "\\" else "\\").split("/") if p)
        try:
            return Path(path).resolve().relative_to(self.root).parts
        except (ValueError, OSError):
            try:
                return Path(path).relative_to(self.root).parts
            except ValueError:
                return None

    def __call__(self, change, path: str) -> bool:  # watchfiles calls filter(change, path)
        parts = self.relative_parts(path)
        return parts is not None and not is_ignored(parts, self.is_dbt_project_dir)


def describe(changes, root: Path) -> list[dict]:
    """watchfiles' {(Change, path)} as [{kind, path}] with project-relative forward-slash paths, sorted, de-duplicated."""
    flt = _Filter(root)
    seen: dict[str, str] = {}
    for change, path in changes:
        parts = flt.relative_parts(path)
        if not parts:
            continue
        kind = getattr(change, "name", str(change))
        seen["/".join(parts)] = kind  # the last change to a path wins (added then modified -> modified)
    return [{"kind": kind, "path": p} for p, kind in sorted(seen.items())]


async def watch_project(project_id: str, root: Path, is_disconnected) -> AsyncIterator[list[dict] | None]:
    """Yields batches of outside changes to `root` (already debounced and filtered), and None every few seconds as a
    heartbeat. Stops when `is_disconnected()` (an async callable) says the subscriber is gone."""
    from watchfiles import awatch

    root = root.resolve()
    stop = asyncio.Event()
    seen: asyncio.Queue = asyncio.Queue()
    announced: list[dict] = []
    subscribers = _subscribers.setdefault(project_id.lower(), [])
    subscribers.append(announced)

    async def watch_files():
        async for changes in awatch(root, watch_filter=_Filter(root), debounce=DEBOUNCE_MS, step=100, stop_event=stop,
                                    rust_timeout=1_000, recursive=True):
            seen.put_nowait(changes)

    # On its own: awatch says nothing at all while only ignored files change, and a running Dagster keeps writing those.
    files = asyncio.create_task(watch_files())
    beat = time.monotonic()
    try:
        while True:
            if announced:
                news = list(announced)
                announced.clear()
                yield news
            try:
                changes = await asyncio.wait_for(seen.get(), ANNOUNCE_CHECK_SECONDS)
            except asyncio.TimeoutError:
                if files.done():
                    files.result()  # the OS ran out of watches, say
                    break
                if time.monotonic() - beat >= 1:
                    beat = time.monotonic()
                    if await is_disconnected():
                        break
                    yield None
                continue
            if is_quiet(project_id):
                continue  # Designer's own write
            batch = describe(changes, root)
            if batch:
                _invalidate_caches(project_id, batch)
                yield batch
    finally:
        subscribers[:] = [s for s in subscribers if s is not announced]
        stop.set()
        files.cancel()


def _invalidate_caches(project_id: str, batch: list[dict]) -> None:
    """An outside edit can change what the project defines, so forget cached validation/definitions (as a save in the Code
    tab does)."""
    try:
        from .asset_introspection_service import invalidate_project_caches, is_definition_affecting_path
    except Exception:
        return
    if any(is_definition_affecting_path(c["path"]) for c in batch):
        invalidate_project_caches(project_id)
