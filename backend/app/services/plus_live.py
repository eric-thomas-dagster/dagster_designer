"""What an AI can see and suggest, through Designer's MCP server, in a project that is live on Dagster+."""
import asyncio
import json
import re
import time
import uuid
from typing import Any

import yaml

from . import agent_steps, plus_change
from .dagster_plus_client import AGENTS_QUERY, LAUNCH_PARTITION_RUN_MUTATION, DagsterPlusError
from .mcp_protocol import ToolError
from .yaml_patch import patched

_LOOK = """
query DesignerLiveLook {
  assetNodes { assetKey { path } description repository { location { name } } dependencyKeys { path } kinds tags { key } }
  repositoriesOrError { ... on RepositoryConnection { nodes {
    location { name } schedules { name cronSchedule executionTimezone scheduleState { status } } sensors { name sensorState { status } }
  } } }
}
"""


_RESULT = """
query DesignerLiveResult($keys: [AssetKeyInput!], $dates: [String!]) {
  assetNodes(assetKeys: $keys) { isPartitioned partitionKeys assetPartitionStatuses {
    ... on TimePartitionStatuses { ranges { status startKey endKey } } ... on DefaultPartitionStatuses { materializedPartitions failedPartitions }
  } assetMaterializations(limit: 1, partitions: $dates) { timestamp runId partition metadataEntries {
    __typename label
    ... on TextMetadataEntry { text } ... on MarkdownMetadataEntry { mdStr } ... on JsonMetadataEntry { jsonString } ... on IntMetadataEntry { intValue }
    ... on FloatMetadataEntry { floatValue } ... on BoolMetadataEntry { boolValue } ... on UrlMetadataEntry { url } ... on TableMetadataEntry { table { records } }
  } } }
}
"""
_TO_RUN = """
query DesignerToRun($dates: [String!]) {
  assetNodes { assetKey { path } isPartitioned isExecutable partitionKeys dependencyKeys { path } repository { name location { name } }
    assetMaterializations(limit: 1, partitions: $dates) { runId } }
}
"""
_STARTED = """
query DesignerStarted($filter: RunsFilter) {
  runsOrError(filter: $filter, limit: 1) { ... on Runs { results { runId } } }
}
"""
_HOW = """
query DesignerHowItWent($id: ID!) {
  runOrError(runId: $id) { ... on Run { status stepStats { stepKey } } }
}
"""
_WHY = """
query DesignerWhyItFailed($id: ID!) {
  logsForRun(runId: $id) { ... on EventConnection { events {
    __typename ... on EngineEvent { error { message } } ... on ExecutionStepFailureEvent { stepKey error { message cause { message } } } ... on RunFailureEvent { message }
  } } }
}
"""
# For the program, not for a person asking what came out.
_NOISE = re.compile(r"^(agentic_\w+|path|\w+__(pipeline_version|step_id|usage|_skipped|materialized_at|model_fingerprint|prompt_hash)|dagster/.*)$")


def _said(e: Exception) -> ToolError:
    return ToolError(str(e))


async def _steps(gh: plus_change.GitHub, folder: str, ref: str) -> dict[str, dict[str, Any]]:
    """Every step file under the defs folder, by its own folder's name. One that can't be read says so."""
    paths = [p for p in await gh.files(ref) if p.startswith(f"{folder}/") and p.endswith("/defs.yaml")]
    few = asyncio.Semaphore(8)

    async def one(path: str) -> dict[str, Any]:
        async with few:
            text = await gh.read(path, ref) or ""
        try:
            doc = yaml.safe_load(text)
        except yaml.YAMLError:
            doc = None
        return {"path": path, "text": text, "doc": doc if isinstance(doc, dict) else None}

    found = await asyncio.gather(*(one(p) for p in paths))
    return {p[len(folder) + 1:-len("/defs.yaml")]: f for p, f in zip(paths, found)}


async def describe(project: Any, code_location: str | None) -> dict[str, Any]:
    from .mcp_tools import without_secrets
    try:
        here, seen = await asyncio.gather(plus_change.locations(project), plus_change._ask(project, _LOOK))
        if code_location and code_location not in here:
            raise ToolError(f"There is no code location called '{code_location}'. There are: {', '.join(sorted(here)) or 'none'}.")
        nodes = [n for n in seen.get("assetNodes") or [] if not code_location or ((n.get("repository") or {}).get("location") or {}).get("name") == code_location]
        keys = [{"path": n["assetKey"]["path"]} for n in nodes if agent_steps.is_agent(n)]
        agents = agent_steps.deployed_agents((await plus_change._ask(project, AGENTS_QUERY, None, {"keys": keys})).get("assetNodes") or []) if keys else []
    except DagsterPlusError as e:
        raise _said(e) from None
    runs_by_itself: dict[str, list[dict[str, Any]]] = {}
    for repo in (seen.get("repositoriesOrError") or {}).get("nodes") or []:
        rows = runs_by_itself.setdefault(repo["location"]["name"], [])
        rows += [{"schedule": s["name"], "when": s["cronSchedule"], "time_zone": s.get("executionTimezone") or "UTC", "on": s["scheduleState"]["status"] == "RUNNING"}
                 for s in repo.get("schedules") or []]
        rows += [{"sensor": s["name"], "on": s["sensorState"]["status"] == "RUNNING"} for s in repo.get("sensors") or []]
    out = {"project": project.name, "id": project.id, "live_on": f"Dagster+, organization {project.dagster_plus_org}, deployment {project.dagster_plus_deployment}"}
    if not code_location:
        rows = []
        for name, about in sorted(here.items()):
            made = [n for n in nodes if ((n.get("repository") or {}).get("location") or {}).get("name") == name]
            row = {"code_location": name, "problem": about["problem"], "repository": about["repository"], "assets": len(made),
                   "agents": [a["name"] for a in agents if a["code_location"] == name], "schedules_and_sensors": len(runs_by_itself.get(name, []))}
            rows.append({k: v for k, v in row.items() if v})
        return {**out, "code_locations": rows, "next": "Call get_project with a code_location to see its steps, assets, agents and schedules."}

    out["code_location"] = code_location
    about = here[code_location]
    path = lambda k: "/".join(k["path"])  # noqa: E731
    out.update({k: v for k, v in {
        "problem": about["problem"], "repository": about["repository"],
        "assets": [{k: v for k, v in {"asset": path(n["assetKey"]), "what": (n.get("description") or "")[:200],
                                      "reads_from": sorted(path(d) for d in n.get("dependencyKeys") or [])}.items() if v} for n in nodes],
        "agents": [{k: a.get(k) for k in ("name", "source", "steps", "assets")} | ({} if a["complete"] else {
            "note": "Made with an older library: only the steps that save something are known"}) for a in agents],
        "schedules_and_sensors": runs_by_itself.get(code_location),
    }.items() if v})
    try:
        home = await plus_change.home_of(project, code_location)
        async with plus_change.GitHub(home.owner_repo) as gh:
            steps = await _steps(gh, home.defs_subdir, home.default_branch)
        out["steps"] = [{"step": name, "component": str(s["doc"].get("type") or "").split(".")[-1], "settings": without_secrets(s["doc"].get("attributes") or {})}
                        if s["doc"] else {"step": name, "note": "Can't be read as one step, so change it in the repository"} for name, s in steps.items()]
        out["next"] = "Change its steps with suggest_change."
    except plus_change.ChangeError as e:
        out["can_be_changed_from_here"] = f"No. {e}"
    return out


def _days(node: dict[str, Any]) -> tuple[list[str], list[str]]:
    """The newest dates (or other splits) that have a result, and those that failed."""
    from .dated_runs import between
    there, s = node.get("partitionKeys") or [], node.get("assetPartitionStatuses") or {}
    if "ranges" in s:
        ranges = [(r["status"], between(there, r["startKey"], r["endKey"])) for r in s["ranges"]]
        done, failed = ([k for status, keys in ranges if status == want for k in keys] for want in ("MATERIALIZED", "FAILED"))
    else:
        done, failed = s.get("materializedPartitions") or [], s.get("failedPartitions") or []
    return done[-31:], failed[-31:]


async def result(project: Any, asset: str, rows: int, date: str | None = None, deployment: str | None = None) -> dict[str, Any]:
    """What an asset's last run on Dagster+ left behind, or its last run for one date: an agent step's answer, or a table's numbers and
    sample rows. The data itself is in whatever the project saves to, out of reach from here."""
    try:
        nodes = (await plus_change._ask(project, _RESULT, deployment, {"keys": [{"path": asset.split("/")}], "dates": [date] if date else None})).get("assetNodes") or []
    except DagsterPlusError as e:
        raise _said(e) from None
    if not nodes:
        raise ToolError(f"There is no asset called '{asset}' there. get_project with its code_location lists them.")
    made = (nodes[0].get("assetMaterializations") or [None])[0]
    split = bool(nodes[0].get("isPartitioned"))
    done, failed = _days(nodes[0]) if split else ([], [])
    if date and not split:
        raise ToolError(f"'{asset}' isn't split by date, so it only has its newest result. Leave out date.")
    if date and not made:
        raise ToolError(f"'{asset}' has no result for {date}" + (": that run failed. list_runs shows why." if date in failed else ".")
                        + (f" It has one for: {', '.join(done)}." if done else ""))
    if not made:
        raise ToolError(f"'{asset}' has never run on this deployment, so it has no result yet.")
    out: dict[str, Any] = {"asset": asset, "made_at": time.strftime("%Y-%m-%d %H:%M", time.localtime(float(made["timestamp"]) / 1000)), "run_id": made["runId"]}
    if made.get("partition"):
        out["date"] = made["partition"]
    if split:
        out["dates_with_a_result"] = done
        if failed:
            out["dates_that_failed"] = failed
    says: dict[str, Any] = {}
    for e in made["metadataEntries"]:
        if _NOISE.match(e["label"]):
            continue
        value = next((e[k] for k in ("text", "mdStr", "jsonString", "intValue", "floatValue", "boolValue", "url") if e.get(k) is not None), None)
        if e.get("table"):
            value = [json.loads(r) for r in e["table"]["records"][:max(1, min(rows, 100))]]
        if value is not None:
            says[e["label"].split("__", 1)[-1]] = value[:8000] if isinstance(value, str) else value
    return {**out, "result": says}


async def suggest(project: Any, code_location: str, add: list[dict[str, Any]], update: list[dict[str, Any]], remove: list[str], why: str,
                  pull_request: int | None) -> dict[str, Any]:
    update = [{**u, "step": u.get("step") or u.get("name")} if isinstance(u, dict) else u for u in update]  # "name", as for a new step.
    from .agent_tools import SELF
    from .mcp_tools import _TOOL_SERVER, _class, _component, _hidden_in, _is_shared, connection_problems, setting_problems
    if not (add or update or remove):
        raise ToolError("Give at least one step to add, update or remove.")
    try:
        home = await plus_change.home_of(project, code_location)
        async with plus_change.GitHub(home.owner_repo) as gh:
            ref = home.default_branch
            if pull_request:
                ref = ((await gh.call("GET", f"/pulls/{pull_request}") or {}).get("head") or {}).get("ref") or ref
            steps = await _steps(gh, home.defs_subdir, ref)
            files: dict[str, str | None] = {}
            problems, new, checks = [], {}, []
            shared = {}
            for name, s in steps.items():
                a = (s["doc"] or {}).get("attributes") or {}
                key = a.get("resource_key")
                if a.get(SELF):
                    shared[str(a[SELF])] = _TOOL_SERVER
                if key and re.search(r"(Resource|Server|Gateway|Tools)Component$", _class(s["doc"].get("type"))):
                    shared[str(key)] = _class(s["doc"].get("type"))
            for i, step in enumerate(add, 1):
                settings = step.get("settings") if isinstance(step, dict) else None
                if not isinstance(settings, dict) or not isinstance(step.get("component_id"), str):
                    problems.append(f"add {i}: needs a component_id and settings")
                    continue
                name = re.sub(r"\W+", "_", str(step.get("name") or settings.get("asset_name") or settings.get("resource_key") or step["component_id"])).strip("_").lower()
                if name in steps or name in new:
                    problems.append(f"add {i}: there is already a step called '{name}'. Use update for it, or another name")
                    continue
                try:
                    entry, schema = await _component(step["component_id"])
                except ToolError as e:
                    problems.append(f"add {i}: {e}")
                    continue
                if "asset_name" in (schema.get("attributes") or {}) and not settings.get("asset_name"):
                    settings = {"asset_name": name, **settings}
                own = _is_shared(entry)
                if settings.get(SELF):
                    shared.setdefault(str(settings[SELF]), _TOOL_SERVER)
                if own and settings.get("resource_key"):
                    shared.setdefault(str(settings["resource_key"]), _class(entry.get("component_type")))
                new[name] = (step["component_id"], settings)
                checks.append((name, schema, settings, own or entry.get("category") == "io_manager"))
                problems += [f"{name}: {p}" for p in _hidden_in(settings) + setting_problems(step["component_id"], schema, settings)]
            for u in update:
                name, settings = (u.get("step"), u.get("settings")) if isinstance(u, dict) else (None, None)
                now = steps.get(name or "")
                if not now or not now["doc"] or not isinstance(settings, dict):
                    problems.append(f"update: '{name}' isn't a step that can be changed here. Steps: {', '.join(steps) or 'none'}")
                    continue
                problems += [f"{name}: {p}" for p in _hidden_in(settings)]
                before = now["doc"].get("attributes") or {}
                merged = {k: v for k, v in {**before, **settings}.items() if v is not None}
                component = await _component_of(now["doc"].get("type"))
                if component:
                    _, schema = await _component(component)
                    problems += [f"{name}: {p}" for p in setting_problems(component, schema, merged)]
                files[now["path"]] = patched(now["text"], {**now["doc"], "attributes": merged})
            for name in remove:
                if name not in steps:
                    problems.append(f"remove: there is no step '{name}'. Steps: {', '.join(steps) or 'none'}")
                else:
                    files[steps[name]["path"]] = None
            for name, schema, settings, own in checks:
                wrong, unknown = connection_problems(schema, settings, shared, own, {})
                problems += [f"{name}: {p}" for p in wrong + unknown]
            if problems:
                raise ToolError("Nothing was sent. Fix these and call suggest_change again with everything:\n- " + "\n- ".join(problems))
            if new:
                files.update(await plus_change.files_for_steps(gh, home, ref, new))
            what = [f"{verb} {', '.join(names)}" for verb, names in (("add", list(new)), ("change", [u["step"] for u in update]), ("remove", remove)) if names]
            title = "; ".join(what)[:100].capitalize()
            sent = await plus_change.send(home, files, title, f"{why.strip()}\n\n" * bool(why.strip()) + "\n".join(f"- {w.capitalize()}" for w in what)
                                          + "\n\nSuggested with Dagster Designer. Dagster+ builds it as a branch deployment to try; merging makes it live.",
                                          gh=gh, number=pull_request)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise _said(e) from None
    return {"pull_request": sent["pull_request"], "number": sent["number"], "branch": sent["branch"], "files": list(files), **({"also": sent["library"]} if sent.get("library") else {}),
            "live": "Unchanged until the user merges the pull request", "next": f"Call check_change with pull_request {sent['number']} to see whether it runs on Dagster+."}


_CRON, _ZONE = ("cron_expression", "cron_schedule", "cron"), ("execution_timezone", "timezone", "cron_timezone")


async def change_when(project: Any, code_location: str, name: str, now: str | None, cron: str, timezone: str | None) -> dict[str, Any]:
    """Suggest another time for a live schedule. `now`: when it runs today, to tell which step makes it when none names it."""
    try:
        home = await plus_change.home_of(project, code_location)
        async with plus_change.GitHub(home.owner_repo) as gh:
            steps = await _steps(gh, home.defs_subdir, home.default_branch)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise _said(e) from None
    timed = {s: (key, a) for s, f in steps.items() if isinstance(a := (f["doc"] or {}).get("attributes"), dict)
             for key in [next((k for k in _CRON if isinstance(a.get(k), str)), None)] if key}
    named = [s for s, (_, a) in timed.items() if name in (v for v in a.values() if isinstance(v, str))]
    same = named or [s for s, (key, a) in timed.items() if a[key] == now]
    if len(same) != 1:
        raise ToolError(f"No single step in {home.owner_repo} sets when '{name}' runs, so it's probably written in Python. Change it there: "
                        f"https://github.com/{home.owner_repo}")
    key, a = timed[same[0]]
    settings = {key: cron}
    zone = next((k for k in _ZONE if k in a), None)
    if timezone and (zone or key == "cron_expression"):
        settings[zone or "execution_timezone"] = timezone
    return await suggest(project, code_location, [], [{"step": same[0], "settings": settings}], [], f"Run {name} at another time.", None)


async def _component_of(kind: Any) -> str | None:
    from .mcp_tools import _catalog
    if str(kind or "").split(".")[0] != plus_change._LIBRARY_MODULE:
        return None
    return next((i for i, c in (await _catalog()).items() if str(c.get("component_type") or "").split(".")[-1] == str(kind).split(".")[-1]), None)


async def check(project: Any, code_location: str, pull_request: int) -> dict[str, Any]:
    try:
        repo = (await plus_change.home_of(project, code_location)).owner_repo
        now = await plus_change.follow(project, code_location, repo, pull_request)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise _said(e) from None
    say = {"ready": "It loads. Run it there with try_change, or the user can at 'open'. Merging the pull request makes it live.",
           "failed": "It doesn't run. Fix it with suggest_change and this pull_request number, then check again. The live one isn't affected.",
           "waiting": "GitHub hasn't started building it. The repository may have no workflow that deploys pull requests to Dagster+.",
           "building": "Still building. Check again in a few minutes.",
           "starting": "It is built, and Dagster+ hasn't started it yet. Designer keeps asking it to. Check again in a few minutes.", "merged": "It was merged, so the live one is being updated.", "closed": "It was closed without merging."}
    return {**now, "means": say[now["state"]]}


async def _copy(project: Any, code_location: str, pull_request: int) -> dict[str, Any]:
    now = await check(project, code_location, pull_request)
    if now["state"] == "ready" and now["deployment"] == project.dagster_plus_deployment:
        raise ToolError("That is the live one, not a copy.")
    return now


async def result_in_copy(project: Any, code_location: str, pull_request: int, asset: str, rows: int, date: str | None) -> dict[str, Any]:
    now = await _copy(project, code_location, pull_request)
    if now["state"] != "ready":
        raise ToolError(f"There is no copy to look in: {now['means']}")
    return {"where": f"The copy of pull request {pull_request}, not the live one", **await result(project, asset, rows, date, now["deployment"])}


def _with_what_they_need(nodes: dict[str, dict[str, Any]], wanted: list[str], date: str | None) -> list[str]:
    """What was asked for, and before it whatever it reads that has no result in this copy yet. A new copy starts out empty."""
    todo, out = list(wanted), []
    while todo:
        key = todo.pop()
        if key in out:
            continue
        out.append(key)
        for need in ("/".join(d["path"]) for d in nodes[key].get("dependencyKeys") or []):
            n = nodes.get(need)
            if n and n["isExecutable"] and not n["assetMaterializations"]:
                todo.append(need)
    return sorted(out)


async def _patiently(project: Any, query: str, deployment: str, values: dict[str, Any], tries: int = 6) -> dict[str, Any]:
    """Only for reading. A copy nobody used for a while is asleep, and the first question waits until it is up."""
    for left in range(tries - 1, -1, -1):
        try:
            return await plus_change._ask(project, query, deployment, values)
        except DagsterPlusError as e:
            if not left or not str(e).startswith("Couldn't reach"):
                raise
            await asyncio.sleep(3)
    raise AssertionError


class _NotStarted(Exception):
    """Nothing ran, and trying again may help."""


async def _launch(project: Any, deployment: str, params: dict[str, Any]) -> str:
    """Start a run and give its id. When the answer doesn't come, look whether it started rather than starting it again."""
    mark = uuid.uuid4().hex
    params = {**params, "executionMetadata": {"tags": [*params["executionMetadata"]["tags"], {"key": "designer/try", "value": mark}]}}
    try:
        started = (await plus_change._ask(project, LAUNCH_PARTITION_RUN_MUTATION, deployment, {"executionParams": params}, timeout=150)).get("launchRun") or {}
    except DagsterPlusError as e:
        if not str(e).startswith("Couldn't reach"):
            raise
        for _ in range(10):
            await asyncio.sleep(3)
            found = await _patiently(project, _STARTED, deployment, {"filter": {"tags": [{"key": "designer/try", "value": mark}]}})
            if rows := (found.get("runsOrError") or {}).get("results"):
                return rows[0]["runId"]
        raise _NotStarted("the copy didn't answer") from None
    if not started.get("run"):
        said = started.get("message") or "; ".join(e["message"] for e in started.get("errors") or []) or started.get("__typename")
        if "UserCodeUnreachable" in said:
            raise _NotStarted(said[:600])
        raise ToolError(f"Dagster+ didn't start it: {said}")
    return started["run"]["runId"]


async def try_out(project: Any, code_location: str, pull_request: int, assets: list[str] | None, date: str | None, with_tags: dict[str, str] | None = None) -> dict[str, Any]:
    """Run a suggested change in its branch deployment, and what came out. Never the live one: the deployment is the pull request's own."""
    now = await _copy(project, code_location, pull_request)
    if now["state"] != "ready":
        return now
    copy = now["deployment"]
    try:
        seen = (await _patiently(project, _TO_RUN, copy, {"dates": None})).get("assetNodes") or []
        nodes = {"/".join(n["assetKey"]["path"]): n for n in seen
                 if ((n.get("repository") or {}).get("location") or {}).get("name") == code_location}
        if date:  # Only a result for that date will do, where there are dates.
            made = {"/".join(n["assetKey"]["path"]): n["assetMaterializations"]
                    for n in (await _patiently(project, _TO_RUN, copy, {"dates": [date]})).get("assetNodes") or []}
            for key, n in nodes.items():
                if n["isPartitioned"]:
                    n["assetMaterializations"] = made.get(key) or []
        can = sorted(k for k, n in nodes.items() if n["isExecutable"])
        if unknown := [a for a in assets or [] if a not in can]:
            raise ToolError(f"The copy has no asset called {', '.join(unknown)} that can be run. It has: {', '.join(can) or 'none'}.")
        if not can:
            raise ToolError("There is nothing to run in it.")
        keys = _with_what_they_need(nodes, assets or can, date)
        split = [k for k in keys if nodes[k]["isPartitioned"]]
        if split and not date:
            raise ToolError(f"{split[0]} is split by date, so say which: {', '.join(nodes[split[0]]['partitionKeys'][-7:])}.")
        if wrong := next((k for k in split if date not in nodes[k]["partitionKeys"]), None):
            raise ToolError(f"{wrong} has nothing for {date}. Its newest: {', '.join(nodes[wrong]['partitionKeys'][-7:])}.")
        tags = [*([{"key": "dagster/partition", "value": date}] if split else []), *({"key": k, "value": v} for k, v in (with_tags or {}).items())]
        params = {
            "selector": {"repositoryLocationName": code_location, "repositoryName": nodes[keys[0]]["repository"]["name"], "pipelineName": "__ASSET_JOB",
                         "assetSelection": [{"path": k.split("/")} for k in keys]},
            "mode": "default", "executionMetadata": {"tags": tags}}
        # A copy can be asleep, and an organization with several deployments can hand the run to an agent that isn't allowed to run it. Either
        # way nothing has run, and the next try can go well.
        patience, until = time.monotonic() + 6 * 60, time.monotonic() + 30 * 60
        while True:
            try:
                run_id = await _launch(project, copy, params)
            except _NotStarted as e:
                if time.monotonic() > patience:
                    raise ToolError(f"Nothing ran: Dagster+ couldn't start it for 6 minutes. An organization with several serverless deployments can be "
                                    f"slow to give a copy the right agent. Try again later, or the user can at {now['open']}. It said: {e}") from None
                await asyncio.sleep(8)
                continue
            while True:
                run = (await _patiently(project, _HOW, copy, {"id": run_id})).get("runOrError") or {}
                status = run.get("status")
                if status in ("SUCCESS", "FAILURE", "CANCELED") or time.monotonic() > until:
                    break
                await asyncio.sleep(4)
            if status != "FAILURE" or run.get("stepStats") or time.monotonic() > patience:
                break
            await asyncio.sleep(8)
        out: dict[str, Any] = {"ok": status == "SUCCESS", "status": status, "run_id": run_id, "ran": keys, **({"date": date} if split else {}),
                               "where": f"The copy of pull request {pull_request}. The live one is unchanged.", "open": now["open"].split("/locations/")[0] + f"/runs/{run_id}"}
        if status == "FAILURE":
            events = ((await _patiently(project, _WHY, copy, {"id": run_id})).get("logsForRun") or {}).get("events") or []
            steps = [{"step": e["stepKey"], "said": (((e.get("error") or {}).get("cause") or e.get("error") or {}).get("message") or "")[:1500]}
                     for e in events if e["__typename"] == "ExecutionStepFailureEvent"]
            engine = [{"said": e["error"]["message"][:1500]} for e in events if e["__typename"] == "EngineEvent" and e.get("error")]
            out["problems"] = steps or engine[:1] or [{"said": e["message"][:1500]} for e in events if e["__typename"] == "RunFailureEvent"][:1]
    except DagsterPlusError as e:
        raise _said(e) from None

    async def answer(key: str) -> Any:
        try:
            r = await result(project, key, 5, date if key in split else None, copy)
        except ToolError:
            return None
        return {k: v[:2500] + "…" if isinstance(v, str) and len(v) > 2500 else v for k, v in r["result"].items()} if r["run_id"] == run_id else None

    said = dict(zip(keys, await asyncio.gather(*(answer(k) for k in keys))))
    return {**out, "results": {k: v for k, v in said.items() if v is not None}}
