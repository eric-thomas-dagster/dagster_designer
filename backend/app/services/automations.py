"""Schedules and sensors of a project: which there are, and turning them on or off.

Dagster itself keeps that state. For a project on this computer its local server has to be running; it is started when it isn't.
For one that is live, Dagster+ is asked.
"""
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


async def found(project) -> list[dict[str, Any]]:
    """Every schedule and sensor, from the project as it is on disk now."""
    from ..api.projects import _ensure_dev_server, _reload_dev_server_locations
    if not project.is_dagster_plus:
        if await _ensure_dev_server(project) is None:
            raise Unavailable("Dagster couldn't be started on this computer. Check that the project loads with check_project.")
        await _reload_dev_server_locations(project)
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


async def turn(project, automation: dict[str, Any], on: bool) -> bool:
    """Returns whether it is on afterwards."""
    kind = automation["kind"]
    data = await _ask(project, _START[kind] if on else _STOP[kind], {"s": automation["_where"]} if on else {"id": automation["_id"]})
    result = data.get("result") or {}
    state = result.get("scheduleState") or result.get("sensorState") or result.get("instigationState")
    if not state:
        raise Unavailable(result.get("message") or "Dagster didn't accept the change.")
    return state["status"] == "RUNNING"
