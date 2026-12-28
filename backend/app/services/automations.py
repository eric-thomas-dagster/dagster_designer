"""Schedules and sensors of a project: which there are, and turning them on or off.

Dagster itself keeps that state. For a project on this computer its local server has to be running; it is started when it isn't.
For one that is live, Dagster+ is asked.
"""
import asyncio
import os
from pathlib import Path
from typing import Any

_LIST = """{ repositoriesOrError { __typename ... on RepositoryConnection { nodes { name location { name }
  schedules { name description cronSchedule executionTimezone scheduleState { id status } futureTicks(limit: 1) { results { timestamp } } }
  sensors { name description minIntervalSeconds sensorState { id status } } } } } }"""
_START = {
    "schedule": """mutation($s: ScheduleSelector!) { result: startSchedule(scheduleSelector: $s) { __typename
      ... on ScheduleStateResult { scheduleState { status } } ... on PythonError { message } ... on UnauthorizedError { message } } }""",
    "sensor": """mutation($s: SensorSelector!) { result: startSensor(sensorSelector: $s) { __typename
      ... on Sensor { sensorState { status } } ... on PythonError { message } ... on UnauthorizedError { message } } }""",
}
_STOP = {
    "schedule": """mutation($id: String!) { result: stopRunningSchedule(id: $id) { __typename
      ... on ScheduleStateResult { scheduleState { status } } ... on PythonError { message } ... on UnauthorizedError { message } } }""",
    "sensor": """mutation($id: String!) { result: stopSensor(id: $id) { __typename
      ... on StopSensorMutationResult { instigationState { status } } ... on PythonError { message } ... on UnauthorizedError { message } } }""",
}


_TICK = "{ timestamp status skipReason error { message } runs { id status } }"
# A schedule that skips says so once each time, which is worth showing. A sensor looks every few seconds and mostly finds nothing,
# so only its last look is asked for beside the times it did something.
_PAST = {
    "schedule": "query($s: ScheduleSelector!, $n: Int!) { result: scheduleOrError(scheduleSelector: $s) { __typename ... on PythonError { message } ... on Schedule { state: scheduleState { ticks(limit: $n) %s } } } }" % _TICK,
    "sensor": """query($s: SensorSelector!, $n: Int!, $which: [InstigationTickStatus!]) { result: sensorOrError(sensorSelector: $s) { __typename ... on PythonError { message } ... on Sensor { state: sensorState {
      ticks(limit: $n, statuses: $which) %s looked: ticks(limit: 1, statuses: [SKIPPED]) %s } } } }""" % (_TICK, _TICK),
}


class Unavailable(RuntimeError):
    pass


async def _ask(project, query: str, variables: dict[str, Any] | None = None) -> dict[str, Any]:
    if project.is_dagster_plus:
        from . import plus_change
        from .dagster_plus_client import DagsterPlusError
        try:
            return await plus_change._ask(project, query, None, variables or {})
        except DagsterPlusError as e:
            raise Unavailable(str(e)) from None
    from ..api.projects import _run_dagster_graphql
    data = await _run_dagster_graphql(project, query, variables or {})
    if data is None:
        raise Unavailable("Dagster isn't answering on this computer. Open the project in Designer and press Start Dagster, then try again.")
    return data


_LOADED = "{ workspaceOrError { ... on Workspace { locationEntries { updatedTimestamp locationOrLoadError { __typename } } } } }"
_NOT_CODE = {"__pycache__", "node_modules", "target", "dbt_packages"}
_LONGEST_LOAD = 300.0  # seconds; a change this close before a load ended may have come too late for it
_loaded: dict[str, int] = {}
_reloading: dict[str, asyncio.Lock] = {}


def _files(project_dir: Path) -> tuple[int, float]:
    """What the project's source files are now, as one number, and when the last of them changed."""
    seen, newest = [], 0.0
    for folder, folders, names in os.walk(project_dir / "src"):
        folders[:] = [f for f in folders if f not in _NOT_CODE and not f.startswith(".")]
        for path in [folder, *(os.path.join(folder, n) for n in names)]:
            try:
                changed = os.stat(path).st_mtime
            except OSError:
                continue  # removed while looking
            newest = max(newest, changed)
            if path != folder:
                seen.append((path, changed))
    return hash(tuple(sorted(seen))), newest


async def _has_loaded(project, now: tuple[int, float]) -> bool:
    """Whether the running Dagster has these files. Loading a project again can take half a minute, so it's only done when it hasn't."""
    entries = ((await _ask(project, _LOADED)).get("workspaceOrError") or {}).get("locationEntries") or []
    if not entries or any((e.get("locationOrLoadError") or {}).get("__typename") != "RepositoryLocation" for e in entries):
        return False
    return _loaded.get(project.id) == now[0] or now[1] < min(e["updatedTimestamp"] for e in entries) - _LONGEST_LOAD


async def found(project) -> list[dict[str, Any]]:
    """Every schedule and sensor, from the project as it is on disk now."""
    from ..api.projects import _ensure_dev_server, _reload_dev_server_locations
    from .project_service import project_service
    if not project.is_dagster_plus:
        if await _ensure_dev_server(project) is None:
            raise Unavailable("Dagster couldn't be started on this computer. Check that the project loads with check_project.")
        async with _reloading.setdefault(project.id, asyncio.Lock()):
            now = _files(project_service._get_project_dir(project).resolve())
            if not await _has_loaded(project, now):
                await _reload_dev_server_locations(project)
                _loaded[project.id] = now[0]
    out = []
    for repo in ((await _ask(project, _LIST)).get("repositoriesOrError") or {}).get("nodes") or []:
        where = {"repositoryLocationName": repo["location"]["name"], "repositoryName": repo["name"]}
        for s in repo["schedules"]:
            ticks = (s.get("futureTicks") or {}).get("results") or []
            out.append({"name": s["name"], "kind": "schedule", "on": s["scheduleState"]["status"] == "RUNNING", "about": s.get("description"),
                        "cron": s["cronSchedule"], "timezone": s.get("executionTimezone") or "UTC", "next": ticks[0]["timestamp"] if ticks else None,
                        "_id": s["scheduleState"]["id"], "_where": {**where, "scheduleName": s["name"]}})
        for s in repo["sensors"]:
            out.append({"name": s["name"], "kind": "sensor", "on": s["sensorState"]["status"] == "RUNNING", "about": s.get("description"),
                        "looks_every_seconds": s.get("minIntervalSeconds"), "_id": s["sensorState"]["id"], "_where": {**where, "sensorName": s["name"]}})
    return out


def _tick(t: dict[str, Any]) -> dict[str, Any]:
    return {"at": t["timestamp"], "status": t["status"], "why": t.get("skipReason"), "problem": (t.get("error") or {}).get("message"),
            "runs": [{"id": r["id"], "status": r["status"]} for r in t.get("runs") or []]}


async def past(project, kind: str, name: str, code_location: str, repository: str, every: bool = False, limit: int = 25) -> dict[str, Any]:
    """The last times a schedule or sensor went off, newest first, with the runs each one started. `looked`: a sensor's last look that found nothing.
    `every`: also list the times a sensor looked and found nothing."""
    where = {"repositoryLocationName": code_location, "repositoryName": repository, f"{kind}Name": name}
    result = (await _ask(project, _PAST[kind], {"s": where, "n": limit, **({} if kind == "schedule" or every else {"which": ["STARTED", "SUCCESS", "FAILURE"]})})).get("result") or {}
    state = result.get("state")
    if not state:
        raise Unavailable(result.get("message") or f"Dagster doesn't know a {kind} called '{name}' any more.")
    looked = state.get("looked") or []
    return {"ticks": [_tick(t) for t in state["ticks"]], "looked": _tick(looked[0]) if looked else None}


async def turn(project, automation: dict[str, Any], on: bool) -> bool:
    """Returns whether it is on afterwards."""
    kind = automation["kind"]
    data = await _ask(project, _START[kind] if on else _STOP[kind], {"s": automation["_where"]} if on else {"id": automation["_id"]})
    result = data.get("result") or {}
    state = result.get("scheduleState") or result.get("sensorState") or result.get("instigationState")
    if not state:
        raise Unavailable(result.get("message") or "Dagster didn't accept the change.")
    return state["status"] == "RUNNING"
