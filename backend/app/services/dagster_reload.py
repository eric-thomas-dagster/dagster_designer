"""Keeps the running Dagster in step with the project after a save.

Dagster reads the project when it starts and never again by itself: the countdown in its UI refreshes what is on screen,
not the code. A schedule added in Designer was unknown to the running Dagster until it was restarted. A reload takes about
15 s (Dagster starts a fresh Python for it), so it happens here in the background, once the project has been checked.
"""
import hashlib
import os
import threading
import time
from pathlib import Path

import httpx

from .dagster_backfill import LOCATIONS_QUERY, RELOAD_MUTATION, location_names
from .definitions_disk_cache import _SKIP_DIRS

QUIET_SECONDS = 3.0      # several quick saves become one reload
BUSY_SECONDS = 10.0      # how often to look again while something is running
GIVE_UP_SECONDS = 6 * 3600.0  # a run that never ends; the next save tries again
MAX_HASHED_BYTES = 1_000_000

# Written by loading or running the project, so they say nothing about what the user changed.
_GENERATED_DIRS = _SKIP_DIRS | {".local_defs_state", "target", "dbt_packages"}

ACTIVE_RUNS_QUERY = """
{ runsOrError(filter: {statuses: [QUEUED, STARTING, STARTED, CANCELING]}, limit: 1) { ... on Runs { results { runId } } } }
"""

_loaded: dict[str, str] = {}      # project id -> fingerprint of the files the running Dagster has
_last_asked: dict[str, float] = {}  # project id -> when a check last passed; present while a thread is on it
_lock = threading.Lock()


def fingerprint(project_dir: Path) -> str:
    """By content: Designer often writes a file again unchanged, and that shouldn't cost a reload."""
    h = hashlib.sha256()
    for folder, dirs, files in os.walk(project_dir):
        dirs[:] = sorted(d for d in dirs if d not in _GENERATED_DIRS and not d.startswith(".tmp_dagster_home_"))
        for name in sorted(files):
            if name.endswith((".pyc", ".log")):
                continue
            path = Path(folder, name)
            try:
                st = path.stat()
                body = path.read_bytes() if st.st_size <= MAX_HASHED_BYTES else f"{st.st_size} {st.st_mtime_ns}".encode()
            except OSError:
                continue
            h.update(f"{path.relative_to(project_dir)}\0{len(body)}\0".encode("utf-8", "replace") + body)
    return h.hexdigest()


def note_started(project_id: str, files: str) -> None:
    """Dagster was started; `files` is the fingerprint from just before."""
    _loaded[project_id] = files


def project_checked(project_id: str) -> None:
    """The project's files load. Bring the running Dagster up to date if they changed. Returns at once."""
    with _lock:
        already = project_id in _last_asked
        _last_asked[project_id] = time.monotonic()
    if not already:
        threading.Thread(target=_work, args=(project_id,), name="dagster-reload", daemon=True).start()


def _work(project_id: str) -> None:
    try:
        started = time.monotonic()
        while time.monotonic() - started < GIVE_UP_SECONDS:
            with _lock:
                asked = _last_asked[project_id]
            quiet = QUIET_SECONDS - (time.monotonic() - asked)
            if quiet > 0:
                time.sleep(quiet)
                continue
            if not _sync(project_id):
                time.sleep(BUSY_SECONDS)
                continue
            with _lock:
                if _last_asked[project_id] == asked:
                    del _last_asked[project_id]
                    return
    except Exception as e:  # noqa: BLE001 -- the save itself is done; the next one tries again
        print(f"[dagster reload] {project_id}: {e}", flush=True)
    with _lock:
        _last_asked.pop(project_id, None)


def _sync(project_id: str) -> bool:
    """True when there is nothing left to do, False to look again later."""
    from ..api import dagster_webserver as web

    if project_id in web._starting_projects:
        return False
    project_dir = web._project_path_for_id(project_id)
    if project_dir is None or not project_dir.is_dir():
        return True
    files = fingerprint(project_dir)
    if _loaded.get(project_id) == files:
        return True
    port = web.resolve_local_graphql_port(project_id)
    if not port:
        _loaded.pop(project_id, None)
        return True  # not running: it reads the files when it starts
    with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=180.0) as client:
        def gql(query: str, variables: dict | None = None) -> dict:
            return client.post("/graphql", json={"query": query, "variables": variables or {}}).json().get("data") or {}

        # A run Dagster started itself lives in the process a reload replaces.
        if (gql(ACTIVE_RUNS_QUERY).get("runsOrError") or {}).get("results"):
            return False
        names = location_names(gql(LOCATIONS_QUERY))
        if not names:
            return False  # still coming up
        began = time.monotonic()
        for name in names:
            gql(RELOAD_MUTATION, {"n": name})
    _loaded[project_id] = files
    print(f"[dagster reload] {project_id}: up to date after {time.monotonic() - began:.1f}s", flush=True)
    return True
