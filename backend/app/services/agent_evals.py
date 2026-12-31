"""An agent's tests, kept in the project as the component library's `agent_eval`: an asset with its own check, that tries the agent on examples
and judges each answer. What they are comes from its settings and how they went from what it saves in Dagster, so it is the same for a project
here, a deployment, and tests somebody wrote another way. A project whose library doesn't have that part yet keeps them as before (agent_tests)."""
import ast
import asyncio
import hashlib
import json
import re
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any, Awaitable, Callable

from . import agent_tests, plus_change

COMPONENT, KIND = "agent_eval", "AgentEvalComponent"
WITHOUT_IT = "0.10.328"  # the last release of the library that doesn't have it
_OF = "dagster-community/agent-name"
# The library's own idea of a tool that only looks, by its name.
_LOOKS = ["get[_-]*", "list[_-]*", "search", "search[_-]*", "read[_-]*", "find[_-]*", "fetch[_-]*", "resolve[_-]*", "describe[_-]*", "count[_-]*"]
_FIND = "query AgentEvals { assetNodes { assetKey { path } kinds tags { key value } repository { name location { name } } } }"
_HOW = """
query AgentEvalRuns($keys: [AssetKeyInput!]!, $asset: [AssetKeyInput!]) {
  assetNodes(assetKeys: $asset) {
    metadataEntries { label ... on TextMetadataEntry { text } ... on JsonMetadataEntry { jsonString } }
    assetMaterializations(limit: 1) { timestamp runId metadataEntries { label ... on JsonMetadataEntry { jsonString } } }
  }
  assetsLatestInfo(assetKeys: $keys) { inProgressRunIds unstartedRunIds latestRun { id status endTime } }
}
"""
Ask = Callable[[str, dict[str, Any]], Awaitable[dict[str, Any] | None]]
_jobs: dict[tuple[str, str], dict[str, Any]] = {}


# --- The tests, as the step has them ---------------------------------------------------------------------------------------

def _read(value: Any) -> str:
    """Text as the step gets it: Dagster reads what looks like a number, a list or quoted text in YAML as that."""
    if isinstance(value, str):
        try:
            value = ast.literal_eval(value)
        except (ValueError, SyntaxError, TypeError, MemoryError, RecursionError):
            pass
    try:
        return ("" if value is None else value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)).strip()
    except (TypeError, ValueError):
        return str(value)


def _write(text: str) -> str:
    """So that the step gets exactly this text."""
    if any(mark in text for mark in ("{{", "{%", "{#")):
        raise ValueError("A test can't have {{, {% or {# in it, because Dagster would read that as a setting to fill in. Write it another way.")
    return text if _read(text) == text else repr(text)


def _short_hash(*what: Any) -> str:
    return hashlib.sha256(json.dumps(what, sort_keys=True, default=str).encode()).hexdigest()[:16]


def _expected(item: dict[str, Any], read: Callable[[Any], str]) -> list[Any]:
    there = item.get("expected") or []
    out = [{"contains": read(e["contains"])} if isinstance(e, dict) and "contains" in e else read(e) for e in (there if isinstance(there, list) else [there])]
    return [e for e in out if (e["contains"] if isinstance(e, dict) else e)]


def _line(e: Any) -> str:
    """One thing a good answer does, as it is typed: words that have to be in it are in quotes."""
    return f'"{e["contains"]}"' if isinstance(e, dict) else str(e)


def _typed(line: str) -> Any:
    quoted = agent_tests._QUOTED.match(line)
    return {"contains": quoted[1].strip()} if quoted and quoted[1].strip() else line


def tests_in(golden_set: Any, read: Callable[[Any], str] = _read) -> list[dict[str, Any]]:
    """`read`: str for what Dagster has read already."""
    out = []
    for item in golden_set if isinstance(golden_set, list) else []:
        if isinstance(item, dict):
            text, expected = read(item.get("input") or ""), _expected(item, read)
            out.append({"id": str(item.get("id") or _short_hash(text, expected)[:8]), "text": text, "expect": [_line(e) for e in expected]})
    return out


def _about(test: dict[str, Any]) -> str:
    """What the library calls the same example, to tell whether a result is of the test as it is now."""
    return _short_hash(test["text"], [_typed(e) for e in test["expect"]])


def golden(tests: list[dict[str, Any]], before: Any = None) -> list[dict[str, Any]]:
    """What else somebody set on one stays."""
    old = {str(i.get("id")): i for i in before or [] if isinstance(i, dict)}
    return [{**old.get(t["id"], {}), "id": t["id"], "input": _write(t["text"]), "expected": [{"contains": _write(e["contains"])} if isinstance(e, dict) else _write(e) for e in map(_typed, t["expect"])]} for t in tests]


def cleaned(tests: Any) -> list[dict[str, Any]]:
    kept = agent_tests._clean(tests)
    if len(kept) > agent_tests.MOST_TESTS:
        raise ValueError(f"An agent can have up to {agent_tests.MOST_TESTS} tests.")
    return kept


def looking_tools(looking: list[str], without: list[str]) -> list[str] | None:
    """The tools a test may use, for the step. None: the library decides the same by itself, from their names."""
    def fits(tool: str, patterns: list[str]) -> bool:
        return any(fnmatchcase(tool.lower(), p) for p in patterns)
    patterns = [p for p in _LOOKS if not any(fits(t, [p]) for t in without)]
    out = patterns + [t for t in dict.fromkeys(looking) if not fits(t, patterns)]
    return None if out == _LOOKS else out


def settings(agent: str, attributes: dict[str, Any], tests: list[dict[str, Any]], looking: list[str] | None = None) -> dict[str, Any]:
    """`agent`: the folder of its step."""
    prefix = str(attributes.get("asset_name_prefix") or agent)
    makes = {f"{prefix}_{s.get('id')}" for s in attributes.get("steps") or [] if isinstance(s, dict)}
    name = f"{prefix}_eval" if f"{prefix}_eval" not in makes else f"{prefix}_agent_eval"
    return {"asset_name": name, "description": f"Tries {prefix} on examples, and checks each answer.", **({"group_name": attributes["group_name"]} if attributes.get("group_name") else {}),
            "agent": agent, "golden_set": golden(tests), **({"looking_tools": looking} if looking else {})}


# --- How they went ----------------------------------------------------------------------------------------------------------

def _entries(event: dict[str, Any] | None) -> dict[str, Any]:
    out = {}
    for e in (event or {}).get("metadataEntries") or []:
        value = e.get("text")
        if e.get("jsonString"):
            try:
                value = json.loads(e["jsonString"])
            except ValueError:
                continue
        out[e["label"]] = value
    return out


def _result(row: dict[str, Any]) -> dict[str, Any]:
    checks = [{"expect": _line(c.get("expect")), "ok": c.get("ok"), "why": str(c.get("why") or "")} for c in row.get("checks") or [] if isinstance(c, dict)]
    return {"ok": row.get("ok"), "before": row.get("before"), "at": row.get("at"), **({"error": row["error"]} if row.get("error") else {}), "checks": checks, "answer": row.get("answer") or "",
            "tools": row.get("tools") or [], "left_out": row.get("left_out") or [], "seconds": row.get("seconds"), "cost": row.get("cost_usd"), "plan": row.get("on_plan") is True}


async def look(ask: Ask, asset: str) -> dict[str, Any] | None:
    """{tests, version, rows, running: run ids, failed: a run that broke off after the last results}. None: Dagster isn't there, or doesn't know the asset yet."""
    key = [{"path": asset.split("/")}]
    said = await ask(_HOW, {"keys": key, "asset": key})
    node = next(iter((said or {}).get("assetNodes") or []), None)
    if node is None:
        return None
    is_, event = _entries(node), next(iter(node.get("assetMaterializations") or []), None)
    info = next(iter(said.get("assetsLatestInfo") or []), None) or {}
    last, at = info.get("latestRun") or {}, float((event or {}).get("timestamp") or 0) / 1000
    rows = _entries(event).get("eval_results")
    return {"tests": tests_in(is_.get("golden_set"), str), "version": is_.get("agent_version"), "rows": [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else [],
            "running": [*(info.get("inProgressRunIds") or []), *(info.get("unstartedRunIds") or [])],
            "failed": last["id"] if last.get("status") == "FAILURE" and last["id"] != (event or {}).get("runId") and float(last.get("endTime") or 0) >= at else None}


def shown(tests: list[dict[str, Any]], said: dict[str, Any] | None, job: dict[str, Any] | None = None) -> dict[str, Any]:
    by = {str(r.get("id")): r for r in (said or {}).get("rows") or [] if r.get("ran") is not False}
    fits = {t["id"]: r for t in tests if (r := by.get(t["id"])) and r.get("about") == _about(t)}
    version = (said or {}).get("version")
    busy = job["only"] if job and not job["over"] else [t["id"] for t in tests] if said and said["running"] else None
    problem = None
    if busy is None:
        problem = job["problem"] if job else None
        if problem is None and said and said["failed"] and not (job and job["stop"]):
            problem = "The last time they broke off before the end, so this is from before that. The Runs page says why."
    return {"kept": "dagster", "ready": said is not None, "tests": tests, "results": {i: _result(r) for i, r in fits.items()},
            "changed": bool(version) and any(r.get("agent_version") != version for r in fits.values()), "running": {"now": None, "waiting": busy} if busy is not None else None, "problem": problem}


# --- A project on this computer -----------------------------------------------------------------------------------------------

def available(folder: Path) -> bool:
    from .library_versions import installed_component_ids
    return COMPONENT in (installed_component_ids(folder) or set())


def _path_of(folder: Path, component: str) -> str:
    from ..core.project_files import find_defs_dir
    where = find_defs_dir(folder, component)
    return component if where is None else re.sub(r"^.*?(?:^|/)defs/", "", where.relative_to(folder).as_posix())


def step_of(components: list[Any], folder: Path, component: str) -> Any:
    names = {component, _path_of(folder, component)}
    return next((c for c in components if str(c.component_type).split(".")[-1] == KIND and str((c.attributes or {}).get("agent") or "").strip("/") in names), None)


def _asker(project: Any) -> Ask:
    async def ask(gql: str, values: dict[str, Any]) -> dict[str, Any] | None:
        from ..api.projects import _run_dagster_graphql
        return await _run_dagster_graphql(project, gql, values)
    return ask


def tests_of(project: Any, folder: Path, component: str) -> list[dict[str, Any]]:
    step = step_of(project.components, folder, component)
    return tests_in((step.attributes or {}).get("golden_set")) if step else agent_tests.tests_of(folder, component)


async def state(project: Any, folder: Path, component: str, attributes: dict[str, Any]) -> dict[str, Any]:
    step = step_of(project.components, folder, component)
    if step is None:  # none yet, or this library can't keep them
        return {**agent_tests.state(project.id, folder, component, attributes), "kept": "dagster" if available(folder) else "file", "ready": True}
    return shown(tests_in((step.attributes or {}).get("golden_set")), await look(_asker(project), str(step.attributes.get("asset_name") or "")), _jobs.get((project.id, component)))


async def _put(project: Any, name: str, attributes: dict[str, Any]) -> None:
    from fastapi import HTTPException
    from ..api.templates_registry import InstallComponentRequest, configure_component
    try:
        wrote = await configure_component(COMPONENT, InstallComponentRequest(project_id=project.id, config={**attributes, "name": name}))
    except HTTPException as e:
        raise ValueError(str(e.detail)) from e
    if not wrote.get("success") or wrote.get("regenerate_error"):
        raise ValueError(f"They weren't saved, because the project doesn't load with them: {wrote.get('regenerate_error') or wrote.get('message')}")


async def save(project: Any, folder: Path, component: str, attributes: dict[str, Any], tests: list[dict[str, Any]], looking: list[str] | None = None) -> list[dict[str, Any]]:
    """Raises ValueError in words for the person. The last one that goes takes the step with it."""
    kept, step = cleaned(tests), step_of(project.components, folder, component)
    if step is None and not available(folder):
        return agent_tests.save(folder, component, kept)
    busy = _jobs.get((project.id, component))
    if busy and not busy["over"]:
        raise ValueError("Tests are running. Wait until they are done, or stop them.")
    if not kept:
        if step is not None:
            from ..api.projects import delete_component_instance
            await delete_component_instance(project.id, step.id, cascade=True)
    elif step is not None:
        now = {k: v for k, v in (step.attributes or {}).items() if k != "looking_tools" or looking is None}
        await _put(project, step.id, {**now, "golden_set": golden(kept, now.get("golden_set")), **({"looking_tools": looking} if looking else {})})
    else:
        from ..core.project_files import find_defs_dir
        there = {c.id for c in project.components}
        name = next(n for n in (f"{component}_eval", *(f"{component}_eval_{i}" for i in range(2, 100))) if n not in there and find_defs_dir(folder, n) is None)
        await _put(project, name, settings(_path_of(folder, component), attributes, kept, looking))
    # They were in a file of Designer's own before.
    agent_tests._place(folder, component).unlink(missing_ok=True)
    agent_tests._went(folder, component).unlink(missing_ok=True)
    return kept


async def begin(project: Any, folder: Path, component: str, attributes: dict[str, Any], only: list[str] | None = None, every_tool: bool = False, looking: list[str] | None = None, given: dict[str, Any] | None = None,
                start: agent_tests.Start | None = None, llm: Callable[[str, str], Awaitable[str]] | None = None) -> asyncio.Task:
    """Runs them as one run of Dagster. `looking`: what `looking_tools` made of the agent's tools. `given`, `start`, `llm`: for a project that keeps them the old way."""
    step = step_of(project.components, folder, component)
    if step is None and not available(folder):
        return agent_tests.begin(project.id, folder, component, attributes, given or attributes, start, llm, only)
    tests = tests_of(project, folder, component)
    chosen = [t["id"] for t in tests if only is None or t["id"] in only]
    if not chosen:
        raise ValueError("There are no tests to run yet. Add one first.")
    if any(p == project.id and not j["over"] for (p, _), j in _jobs.items()):
        raise ValueError("Tests are running already. Wait until they are done, or stop them.")
    if step is None or looking is not None and (step.attributes or {}).get("looking_tools") != (looking or None):
        await save(project, folder, component, attributes, tests, looking)
        from .project_service import project_service
        project = project_service.get_project(project.id) or project
        step = step_of(project.components, folder, component)
    asset = str(step.attributes["asset_name"])
    job = _jobs[(project.id, component)] = {"only": chosen, "over": False, "stop": False, "problem": None, "asset": asset}

    async def work() -> None:
        from ..api.projects import MaterializeRequest, materialize_assets
        try:
            config = {**({"only": chosen} if len(chosen) < len(tests) else {}), "with_every_tool": every_tool}
            # The agent's own answers come before it on the map. Making those would run the agent for real.
            came = await materialize_assets(project.id, MaterializeRequest(asset_keys=[asset], config=run_config(asset, config), only_these=True))
            if not came.success and not job["stop"]:
                job["problem"] = f"They broke off before the end. {_reason(came.stderr) or _reason(came.stdout) or 'The Runs page says why.'}"
        except Exception as e:  # noqa: BLE001 -- nobody waits for this: say it on screen
            job["problem"] = str(getattr(e, "detail", None) or e or type(e).__name__)
        finally:
            job["over"] = True

    job["task"] = asyncio.create_task(work())
    return job["task"]


def run_config(asset: str, config: dict[str, Any]) -> dict[str, Any]:
    return {"ops": {asset.replace("/", "__"): {"config": config}}}


def _reason(text: str) -> str:
    """The last error in what Dagster printed."""
    found = re.findall(r"(?m)^\s*(?:[\w.]+\.)?\w*(?:Error|Exception): (.+)$", text or "")
    return found[-1].strip()[:300] if found else ""


async def stop(project: Any, folder: Path, component: str) -> None:
    step = step_of(project.components, folder, component)
    if step is None:
        await asyncio.to_thread(agent_tests.stop, project.id, component)
        return
    job = _jobs.get((project.id, component))
    if job and not job["over"]:
        job["stop"] = True
    # Dagster takes a few seconds to say which run it is.
    for _ in range(20):
        said = await look(_asker(project), str(step.attributes.get("asset_name") or ""))
        if said and said["running"]:
            await end(project, said["running"])
            return
        if job is None or job["over"]:
            return
        await asyncio.sleep(1)
    raise ValueError("Dagster doesn't say which run this is, so it couldn't be stopped here. Stop it on the Runs page.")


async def end(project: Any, runs: list[str]) -> None:
    from ..api.runs import terminate_run
    for run in runs:
        await terminate_run(project.id, run)


# --- A deployment ---------------------------------------------------------------------------------------------------------------

def of(nodes: list[dict[str, Any]], agent: str, location: str) -> dict[str, Any] | None:
    """The asset that tests this agent."""
    name = re.sub(r"[^A-Za-z0-9_.-]", "_", agent)[:63]
    return next((n for n in nodes if "eval" in (n.get("kinds") or []) and ((n.get("repository") or {}).get("location") or {}).get("name") == location
                 and any(t.get("key") == _OF and t.get("value") == name for t in n.get("tags") or [])), None)


def _plus(project: Any) -> Ask:
    return lambda gql, values: plus_change._ask(project, gql, None, values)


async def _there(project: Any, location: str, agent: str) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    node = of((await plus_change._ask(project, _FIND)).get("assetNodes") or [], agent, location)
    return node, await look(_plus(project), "/".join(node["assetKey"]["path"])) if node else None


async def deployed(project: Any, location: str, agent: str) -> dict[str, Any]:
    node, said = await _there(project, location, agent)
    return {**shown((said or {}).get("tests") or [], said), "ready": True, "there": node is not None}


async def run_deployed(project: Any, location: str, agent: str, only: list[str] | None = None, every_tool: bool = False) -> str:
    from .plus_live import _launch
    node, _ = await _there(project, location, agent)
    if node is None:
        raise plus_change.ChangeError(f"Nothing tests {agent} on Dagster+ yet.")
    asset = "/".join(node["assetKey"]["path"])
    return await _launch(project, project.dagster_plus_deployment, {
        "selector": {"repositoryName": node["repository"]["name"], "repositoryLocationName": location, "pipelineName": "__ASSET_JOB", "assetSelection": [{"path": node["assetKey"]["path"]}]},
        "runConfigData": run_config(asset, {**({"only": only} if only else {}), "with_every_tool": every_tool}), "mode": "default", "executionMetadata": {"tags": []}})


async def stop_deployed(project: Any, location: str, agent: str) -> None:
    _, said = await _there(project, location, agent)
    await end(project, said["running"] if said else [])


def together(files: dict[str, str], agent: str, tests: list[dict[str, Any]]) -> tuple[dict[str, str], dict[str, tuple[str, dict[str, Any]]], list[str]]:
    """(files that change, steps to add, what it does in words), for these tests in a repository."""
    from .agent_change import _parts
    from .plus_receipts import _a, _kind, _set
    docs = [(path, d) for path, text in files.items() for _, d in _parts(text) if isinstance(d, dict)]
    path, its = next(((p, _a(d)) for p, d in docs if _kind(d) == "AgenticPipelineComponent" and _a(d).get("asset_name_prefix") == agent), (None, None))
    at = re.search(r"(?:^|/)defs/(.+)/defs\.ya?ml$", path or "")
    if at is None or sum(p == path and _kind(d) == "AgenticPipelineComponent" for p, d in docs) > 1:
        raise plus_change.ChangeError(f"{agent} isn't a step of its own in this repository, so its tests can't be kept there from here.")
    n = len(tests)
    says = f"Tests {agent} with {n} example{'' if n == 1 else 's'}. It tries each one with only the tools that look, and checks the answer."
    for p, d in docs:
        if _kind(d) == KIND and str(_a(d).get("agent") or "").strip("/") == at[1]:
            def mine(x: Any, name: Any = _a(d).get("asset_name")) -> bool:
                return _kind(x) == KIND and _a(x).get("asset_name") == name
            now = _set(files[p], mine, lambda a: {**a, "golden_set": golden(tests, a.get("golden_set"))})
            return ({p: now} if now != files[p] else {}), {}, [says]
    return {}, {f"{at[1].split('/')[-1]}_eval": (COMPONENT, settings(at[1], its, tests))}, [says, f"Needs a component library newer than {WITHOUT_IT}. If this repository has that version pinned, upgrade it first."]


async def draft(project: Any, location: str, agent: str, tests: list[dict[str, Any]]) -> dict[str, Any]:
    from . import library_versions, plus_receipts
    kept = cleaned(tests)
    if not kept:
        raise plus_change.ChangeError("Add at least one test.")
    latest = ((await library_versions.pypi_info()) or {}).get("latest")
    if not library_versions.is_newer(latest, WITHOUT_IT):
        raise plus_change.ChangeError("The part that tests an agent isn't in a release of the component library yet, so Dagster+ couldn't load it. It works once the next release is out.")
    return await plus_receipts.drafted(project, location, lambda files: together(files, agent, kept))
