"""What agents are doing right now, read from the log of the run they are in.

The library's agent is one Dagster step, `<name>_pipeline`, that writes a line when each of its own steps begins and for every
lookup. Answers are only saved when the whole run ends, so this tells which step is at work and what it looked up, not what it says.
"""
import re
from typing import Any, Awaitable, Callable

GOING = """query DesignerGoing { runsOrError(filter: {statuses: [STARTED, CANCELING]}, limit: 10) { ... on Runs { results { runId startTime stepKeysToExecute } } } }"""
LINES = """query DesignerLines($run: ID!, $after: String) { logsForRun(runId: $run, afterCursor: $after, limit: 1000) {
  ... on EventConnection { cursor hasMore events { __typename ... on MessageEvent { message timestamp stepKey } } } } }"""
MOST_PAGES = 5

_BEGINS = re.compile(r"^\[step '([^']+)'\] op='[^']*'(?P<skipped> SKIPPED)?")
_LOOKUP = re.compile(r"^\[tool_use_loop iter=\d+\] (\w+)\(.*→")
_TOOL = re.compile(r"^\[[\w:.\- ]+\] (\w+)$")
_WAITS = re.compile(r"^\[approve:([^\]]+)\] (?:PARKED|pending)")
_OVER = {"ExecutionStepSuccessEvent", "ExecutionStepFailureEvent"}


def follow(events: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """The agents in one run: name -> {since, now, steps}. `steps` is in the shape of a try, `now` the step at work."""
    agents: dict[str, dict[str, Any]] = {}
    for e in events:
        key = e.get("stepKey") or ""
        if not key.endswith("_pipeline"):
            continue
        name, at = key[:-len("_pipeline")], float(e.get("timestamp") or 0) / 1000
        if e.get("__typename") in _OVER:
            agents.pop(name, None)  # it is finished, and what it saved says more
            continue
        line = str(e.get("message") or "")
        if e.get("__typename") == "ExecutionStepStartEvent":
            agents[name] = {"since": at, "now": None, "steps": {}}
            continue
        agent = agents.get(name)
        if agent is None:
            continue
        begins = _BEGINS.match(line)
        if begins:
            before = agent["steps"].get(agent["now"])
            if before and before["state"] == "running":
                before.update(state="done", seconds=round(at - before.pop("since"), 1))
            step = begins.group(1)
            agent["now"] = None if begins.group("skipped") else step
            agent["steps"][step] = {"state": "skipped"} if begins.group("skipped") else {"state": "running", "since": at, "tools": []}
            continue
        now = agent["steps"].get(agent["now"])
        used = _LOOKUP.match(line) or _TOOL.match(line)
        if now and used:
            now["tools"].append(used.group(1))
        elif now and _WAITS.match(line):
            now["waits"] = True
    return agents


async def going(ask: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any] | None]]) -> list[dict[str, Any]]:
    """Every agent at work now. `ask(query, variables)` asks the project's Dagster."""
    runs = (((await ask(GOING, {})) or {}).get("runsOrError") or {}).get("results") or []
    out: list[dict[str, Any]] = []
    for run in runs:
        planned = run.get("stepKeysToExecute")
        if planned and not any(k.endswith("_pipeline") for k in planned):
            continue
        events: list[dict[str, Any]] = []
        after = None
        for _ in range(MOST_PAGES):
            page = ((await ask(LINES, {"run": run["runId"], "after": after})) or {}).get("logsForRun") or {}
            events += page.get("events") or []
            after = page.get("cursor")
            if not page.get("hasMore"):
                break
        out += [{"agent": name, "run_id": run["runId"], **found} for name, found in follow(events).items()]
    return out
