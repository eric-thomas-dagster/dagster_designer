"""Schedules and sensors of a project: which there are, and turning them on or off.

Dagster itself keeps that state. For a project on this computer its local server has to be running; it is started when it isn't.
For one that is live, Dagster+ is asked.
"""
import asyncio
import os
from pathlib import Path
from typing import Any

_LIST = """{ repositoriesOrError { __typename ... on RepositoryConnection { nodes { name location { name }
  schedules { name description cronSchedule executionTimezone pipelineName assetSelection { assetKeys { path } } scheduleState { id status } futureTicks(limit: 1) { results { timestamp } } }
  sensors { name description minIntervalSeconds sensorType targets { pipelineName } metadata { assetKeys { path } } assetSelection { assetKeys { path } } sensorState { id status } } } } } }"""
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

_EACH = """query($days: Int!) { repositoriesOrError { __typename ... on PythonError { message } ... on RepositoryConnection { nodes { location { name } %s } } } }"""
# Asked for side by side. The runs of a hundred sensors take too long to look up one by one, so those are asked for together afterwards.
_TIMELINE = {
    "schedule": _EACH % ("schedules { name state: scheduleState { ticks(dayRange: $days, limit: 300) %s } }" % _TICK),
    "sensor": _EACH % "sensors { name state: sensorState { ticks(dayRange: $days, limit: 50, statuses: [STARTED, SUCCESS, FAILURE]) { timestamp status error { message } runIds } } }",
}
_HOW_BACKFILLS_WENT = "{ partitionBackfillsOrError(limit: 200) { ... on PartitionBackfills { results { id status } } } }"
_BACKFILL = {"COMPLETED_SUCCESS": "SUCCESS", "COMPLETED": "SUCCESS", "COMPLETED_FAILED": "FAILURE", "FAILED": "FAILURE", "CANCELED": "CANCELED"}
_HOW_RUNS_WENT = "query($ids: [String!]) { runsOrError(filter: {runIds: $ids}, limit: 500) { ... on Runs { results { id status } } } }"

_WHERE_JOBS = "{ repositoriesOrError { __typename ... on RepositoryConnection { nodes { name location { name } jobs { name } } } } }"
_TASKS = """query($job: PipelineSelector!) { pipelineOrError(params: $job) { __typename ... on Pipeline { solidHandles { handleID solid { name
  definition { __typename name description } inputs { dependsOn { solid { name } } } } } } } }"""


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


def _keys(found: dict[str, Any] | None) -> list[str]:
    """The first steps of a selection. One can cover a whole deployment, and this is only for saying and drawing what it is about."""
    return ["/".join(k["path"]) for k in (found or {}).get("assetKeys") or []][:200]


def _jobs(names: list[str | None]) -> list[str]:
    """The jobs somebody named. Dagster makes hidden ones for steps that run without a job."""
    return list(dict.fromkeys(n for n in names if n and not n.startswith("__")))


async def found(project, as_loaded: bool = False) -> list[dict[str, Any]]:
    """Every schedule and sensor, from the project as it is on disk now. `as_loaded`: as Dagster has it already, without waiting for a change to load."""
    await _ready(project, as_loaded)
    return await _listed(project)


async def _ready(project, as_loaded: bool = False) -> None:
    from ..api.projects import _ensure_dev_server, _reload_dev_server_locations
    from .project_service import project_service
    if not project.is_dagster_plus:
        if await _ensure_dev_server(project, backfills=False) is None:
            raise Unavailable("Dagster couldn't be started on this computer. Check that the project loads with check_project.")
        if as_loaded:
            return
        async with _reloading.setdefault(project.id, asyncio.Lock()):
            now = _files(project_service._get_project_dir(project).resolve())
            if not await _has_loaded(project, now):
                await _reload_dev_server_locations(project)
                _loaded[project.id] = now[0]


async def tasks(project, job: str, code_location: str | None = None) -> list[dict[str, Any]]:
    """The tasks of a job and what each waits for, as Dagster has loaded it. `id`s of tasks in a group start with the group's."""
    await _ready(project)
    for repo in ((await _ask(project, _WHERE_JOBS)).get("repositoriesOrError") or {}).get("nodes") or []:
        where = {"repositoryLocationName": repo["location"]["name"], "repositoryName": repo["name"]}
        if code_location in (None, where["repositoryLocationName"]) and any(j["name"] == job for j in repo.get("jobs") or []):
            found = (await _ask(project, _TASKS, {"job": {**where, "pipelineName": job}})).get("pipelineOrError") or {}
            return _flat(found.get("solidHandles") or [])
    return []


def _flat(handles: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Dagster says what waits for what one level at a time. A line to or from a group goes to the tasks at that end of it."""
    nodes = {h["handleID"]: h["solid"] for h in handles}
    above = lambda i: i.rpartition(".")[0]
    groups = {above(i) for i in nodes if above(i)}
    waits = {i: list(dict.fromkeys(f"{above(i)}.{d['solid']['name']}".lstrip(".") for n in s.get("inputs") or [] for d in n.get("dependsOn") or [])) for i, s in nodes.items()}
    inside = lambda g: [i for i in nodes if above(i) == g]

    def ends(i: str) -> list[str]:
        if i not in groups:
            return [i]
        waited_for = {d for c in inside(i) for d in waits[c]}
        return [e for c in inside(i) if c not in waited_for for e in ends(c)]

    def before(i: str) -> list[str]:
        if waits[i]:
            return [e for d in waits[i] if d in nodes for e in ends(d)]
        return before(above(i)) if above(i) in nodes else []
    return [{"id": i, "does": (s.get("definition") or {}).get("name") or s["name"], "about": (s.get("definition") or {}).get("description") or "",
             "after": list(dict.fromkeys(before(i)))} for i, s in nodes.items() if i not in groups]


async def _listed(project) -> list[dict[str, Any]]:
    out = []
    for repo in ((await _ask(project, _LIST)).get("repositoriesOrError") or {}).get("nodes") or []:
        where = {"repositoryLocationName": repo["location"]["name"], "repositoryName": repo["name"]}
        for s in repo["schedules"]:
            ticks = (s.get("futureTicks") or {}).get("results") or []
            out.append({"name": s["name"], "kind": "schedule", "on": s["scheduleState"]["status"] == "RUNNING", "about": s.get("description"),
                        "cron": s["cronSchedule"], "timezone": s.get("executionTimezone") or "UTC", "next": ticks[0]["timestamp"] if ticks else None,
                        "jobs": _jobs([s.get("pipelineName")]), "steps": _keys(s.get("assetSelection")),
                        "_id": s["scheduleState"]["id"], "_where": {**where, "scheduleName": s["name"]}})
        for s in repo["sensors"]:
            out.append({"name": s["name"], "kind": "sensor", "on": s["sensorState"]["status"] == "RUNNING", "about": s.get("description"),
                        "looks_every_seconds": s.get("minIntervalSeconds"),
                        "type": s.get("sensorType"), "jobs": _jobs([t.get("pipelineName") for t in s.get("targets") or []]),
                        "steps": _keys(s.get("assetSelection")), "watches": _keys(s.get("metadata")), "_id": s["sensorState"]["id"], "_where": {**where, "sensorName": s["name"]}})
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


async def timeline(project, days: int) -> dict[str, list[dict[str, Any]]]:
    """What every schedule and sensor did in the last days. Those that did nothing are left out."""
    answers = await asyncio.gather(*(_ask(project, q, {"days": days}) for q in _TIMELINE.values()))
    out = {}
    for kind, answer in zip(_TIMELINE, answers):
        result = answer.get("repositoriesOrError") or {}
        if "nodes" not in result:
            raise Unavailable(result.get("message") or "Dagster didn't say what the schedules did.")
        out.update({f"{kind}:{repo['location']['name']}:{s['name']}": s["state"]["ticks"] for repo in result["nodes"] for s in repo[f"{kind}s"] if s["state"]["ticks"]})
    ids = list(dict.fromkeys(i for ticks in out.values() for t in ticks for i in t.get("runIds") or []))
    # A sensor can also start a backfill: many runs under one short name, which isn't the id of a run.
    runs = [i for i in ids if len(i) == 36]
    groups = [runs[i:i + 500] for i in range(0, len(runs), 500)]
    went = {r["id"]: r for a in await asyncio.gather(*(_ask(project, _HOW_RUNS_WENT, {"ids": g}) for g in groups)) for r in (a.get("runsOrError") or {}).get("results") or []}
    if len(runs) < len(ids):
        for b in ((await _ask(project, _HOW_BACKFILLS_WENT)).get("partitionBackfillsOrError") or {}).get("results") or []:
            went[b["id"]] = {"id": b["id"], "status": _BACKFILL.get(b["status"], "STARTED")}
    return {k: [_tick({**t, "runs": t["runs"] if "runs" in t else [went[i] for i in t["runIds"] if i in went]}) for t in ticks] for k, ticks in out.items()}


async def turn(project, automation: dict[str, Any], on: bool) -> bool:
    """Returns whether it is on afterwards."""
    kind = automation["kind"]
    data = await _ask(project, _START[kind] if on else _STOP[kind], {"s": automation["_where"]} if on else {"id": automation["_id"]})
    result = data.get("result") or {}
    state = result.get("scheduleState") or result.get("sensorState") or result.get("instigationState")
    if not state:
        raise Unavailable(result.get("message") or "Dagster didn't accept the change.")
    return state["status"] == "RUNNING"


def _list(value: Any) -> list[str]:
    return [str(v) for v in value] if isinstance(value, list) else [v.strip() for v in str(value or "").split(",") if v.strip()]


def _part(title: str, items: list[str], most: int = 60) -> list[str]:
    return [f"{title} ({len(items)}):", *items[:most], *([f"(and {len(items) - most} more)"] if len(items) > most else []), ""]


async def live_facts(project: Any) -> list[str]:
    """What starts by itself in a Dagster+ deployment and what doesn't, for the assistant."""
    schedules, triggers = [], []
    for a in await found(project):
        more = f" and {len(a['steps']) - 8} more" if len(a["steps"]) > 8 else ""
        does = f"runs {', '.join(a['jobs'][:5])}" if a["jobs"] else f"makes {', '.join(a['steps'][:8])}{more}" if a["steps"] else "makes no step that Dagster names"
        when = f"{a['cron']} ({a['timezone']})" if a["kind"] == "schedule" else (a.get("type") or "sensor").lower()
        (schedules if a["kind"] == "schedule" else triggers).append(
            f"- {a['name']} in {a['_where']['repositoryLocationName']}: {when}{'' if a['on'] else ', off until it is turned on'}; {does}")
    by_hand = [str(n.data["asset_key"]) for n in project.graph.nodes if n.node_kind == "asset" and (n.data or {}).get("asset_key")
               and n.data.get("is_executable") is not False and not (n.data.get("automation_condition") or n.data.get("schedules") or n.data.get("sensors"))]
    return [*_part("SCHEDULES, as cron and time zone", schedules), *_part("TRIGGERS", triggers, 120), *_part("STEPS THAT ONLY RUN WHEN SOMEONE STARTS THEM", [f"- {k}" for k in by_hand])]


def facts(project: Any) -> list[str]:
    """What starts by itself in a project and what doesn't, from its own files, for the assistant. Needs no Dagster running."""
    settings = [(c, c.attributes or {}) for c in project.components]
    kind = lambda c: c.component_type.split(".")[-1]  # noqa: E731
    jobs = {str(a["job_name"]): _list(a.get("asset_keys")) for c, a in settings if kind(c) == "AssetJobComponent" and a.get("job_name")}
    for c, a in settings:
        if a.get("schedule_name") and not a.get("existing_job_name"):
            jobs[str(a.get("job_name") or f"{a['schedule_name']}_job")] = _list(a.get("asset_keys"))
    schedules, triggers, started, runs = [], [], set(), set()
    for c, a in settings:
        name = a.get("schedule_name") or a.get("sensor_name")
        if not name:
            continue
        job = str(a["existing_job_name"]) if a.get("existing_job_name") else (a.get("job_name") or f"{name}_job") if a.get("schedule_name") else next((v for v in a.values() if isinstance(v, str) and v in jobs), None)
        steps = _list(a.get("asset_keys")) or jobs.get(job or "", [])
        started.add(job)
        runs.update(steps)
        does = f"makes {', '.join(steps[:25])}{f' and {len(steps) - 25} more' if len(steps) > 25 else ''}" if steps else f"runs {job}" if job else "sends a message or does something else, and makes no step"
        checks = _list(a.get("asset_check_keys"))
        if checks:
            tables = sorted({k.rsplit(":", 1)[0] for k in checks})
            does = f"{does + ', and ' if steps else ''}runs {len(checks)} checks on {', '.join(tables[:15])}"
        off = "" if str(a.get("default_status", "")).upper() == "RUNNING" else ", off until it is turned on"
        if a.get("schedule_name"):
            schedules.append(f"- {name}: {a.get('cron_expression') or 'its own dates'} ({a.get('execution_timezone') or 'UTC'}){off}; {does}")
        else:
            waits = a.get("directory_path") or a.get("monitored_selection") or ""
            triggers.append(f"- {name}: {kind(c).removesuffix('Component')} {waits if isinstance(waits, str) else ', '.join(map(str, waits))}{off}; {does}")
    by_rule, by_hand = [], []
    for n in project.graph.nodes:
        d, key = n.data or {}, str((n.data or {}).get("asset_key") or "")
        if n.node_kind != "asset" or not key or d.get("is_executable") is False or key in runs:
            continue
        (by_rule if d.get("automation_condition") or d.get("schedules") or d.get("sensors") else by_hand).append(key)
    waiting = [j for j in jobs if j not in started]

    return [*_part("SCHEDULES, as cron and time zone", schedules), *_part("TRIGGERS", triggers), *_part("PIPELINES NOTHING STARTS", [f"- {j}" for j in waiting]),
            *_part("STEPS WITH A RULE OF THEIR OWN", [f"- {k}" for k in by_rule]), *_part("STEPS THAT ONLY RUN WHEN SOMEONE STARTS THEM", [f"- {k}" for k in by_hand])]
