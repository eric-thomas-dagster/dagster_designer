"""Stops the Dagster of a project somebody left, unless something in it still needs it.

Every project opened gets a Dagster of its own, on its own port. They used to pile up until Designer closed, each with
hundreds of MB. Now one that isn't on screen stops a few minutes after another project was opened (so flipping back
stays instant), but not while a run is going, or a schedule or trigger is on: those only work while Dagster runs.
The app says every half minute which project is on screen; when it says nothing (it is closed), nothing is stopped.
"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any

import httpx
import psutil

STAY_SECONDS = 5 * 60
LOOK_SECONDS = 60
SAID_LATELY_SECONDS = 150  # a browser lets a page in the background speak about once a minute

_seen: dict[str, float] = {}
_kept: dict[str, dict[str, Any]] = {}
_app_said = float("-inf")

_NEEDS = """{
  runsOrError(filter: {statuses: [QUEUED, NOT_STARTED, MANAGED, STARTING, STARTED, CANCELING]}, limit: 1) { ... on Runs { results { runId } } }
  partitionBackfillsOrError(status: REQUESTED, limit: 1) { ... on PartitionBackfills { results { id } } }
  workspaceOrError { ... on Workspace { locationEntries { loadStatus } } }
  repositoriesOrError { ... on RepositoryConnection { nodes {
    schedules { name scheduleState { status } } sensors { name sensorType sensorState { status } } } } }
}"""


def on_screen(project_id: str | None) -> None:
    """The app is open, with this project on screen (or none)."""
    global _app_said
    _app_said = time.monotonic()
    if project_id:
        _seen[project_id] = _app_said
        _kept.pop(project_id, None)


def still_running(except_for: str | None = None) -> list[dict[str, Any]]:
    """The projects that aren't on screen and keep their Dagster, and why."""
    from ..api import dagster_webserver as servers

    return [{"project_id": pid, **why} for pid, why in _kept.items() if pid != except_for and pid in servers._project_ports]


def needs(data: dict[str, Any]) -> dict[str, Any] | None:
    """What still needs this Dagster, from its answer to _NEEDS. None: it can't tell yet."""
    if any(e.get("loadStatus") == "LOADING" for e in (data.get("workspaceOrError") or {}).get("locationEntries") or []):
        return None
    if any(not isinstance((data.get(part) or {}).get(key), list) for part, key in (("runsOrError", "results"), ("partitionBackfillsOrError", "results"), ("repositoriesOrError", "nodes"))):
        return None
    repos = data["repositoriesOrError"]["nodes"]
    return {
        "busy": bool(data["runsOrError"]["results"] or data["partitionBackfillsOrError"]["results"]),
        "schedules": [s["name"] for r in repos for s in r["schedules"] if s["scheduleState"]["status"] == "RUNNING"],
        # One that waits for the project's own runs has nothing to do once they are over.
        "triggers": [s["name"] for r in repos for s in r["sensors"] if s["sensorState"]["status"] == "RUNNING" and s.get("sensorType") != "RUN_STATUS"],
    }


async def _ask(port: int) -> dict[str, Any] | None:
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            answer = (await client.post(f"http://127.0.0.1:{port}/graphql", json={"query": _NEEDS})).json()
        return None if answer.get("errors") else needs(answer.get("data") or {})
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return None


async def look() -> list[str]:
    """Stop what nobody needs any more. Returns the projects whose Dagster was stopped."""
    from ..api import dagster_webserver as servers

    now = time.monotonic()
    stopped = []
    for project_id, (port, pid) in list(servers._project_ports.items()):
        if not psutil.pid_exists(pid):
            _kept.pop(project_id, None)
            continue
        left = _seen.setdefault(project_id, now)
        if now - left < STAY_SECONDS or now - _app_said > SAID_LATELY_SECONDS or project_id in servers._starting_projects:
            continue
        why = await _ask(port)
        if _seen.get(project_id) != left:  # opened again meanwhile
            continue
        if why is None:
            continue
        if why["busy"]:
            _seen[project_id] = now  # what comes after a run gets its few minutes too
        if any(why.values()):
            _kept[project_id] = why
            continue
        path: Path | None = servers._project_path_for_id(project_id)
        if path is None:
            continue
        # Counts as starting while it stops, so opening the project right now waits and then starts a new one.
        servers._starting_projects.add(project_id)
        try:
            await asyncio.to_thread(servers.stop_dev_server_family, path)
            servers._project_ports.pop(project_id, None)
            _kept.pop(project_id, None)
        finally:
            servers._starting_projects.discard(project_id)
        stopped.append(project_id)
        print(f"[dagster] stopped for {project_id}: not on screen, and nothing needs it", flush=True)
    return stopped


async def keep_looking() -> None:
    last = time.monotonic()
    while True:
        await asyncio.sleep(LOOK_SECONDS)
        now = time.monotonic()
        if now - last > LOOK_SECONDS * 3:  # the computer slept: nobody could say what is on screen
            for project_id in _seen:
                _seen[project_id] = now
        last = now
        try:
            await look()
        except Exception as e:  # never the end of it
            print(f"[dagster] looking for ones nobody needs went wrong: {type(e).__name__}: {e}", flush=True)
