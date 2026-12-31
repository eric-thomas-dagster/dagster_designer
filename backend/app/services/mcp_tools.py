"""What a connected AI (Claude Desktop, Claude Code, any MCP client) can do in Designer.

The tools call the same functions the pages call, so an AI's change gets the same checks as a person's: a step that would
stop the project loading is taken out again, and the reason goes back to the AI to fix. Two rules of their own:
- Secret values never leave the machine. Names of the ones a project needs, and whether each is filled in, do.
- Nothing waits longer than `WAIT_SECONDS`. A slower job keeps going and the AI asks about it with `check_job`, because
  clients give up on a call after about a minute.
"""

import asyncio
import csv
import json
import math
import os
import re
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Awaitable, Iterable

from . import agent_keeping, agent_tools, automations, claude_tasks, connections, dated_runs, disk_sync, made_files, plus_live, project_history, project_watcher, sample_data, test_run
from .local_time import time_zone
from .mcp_protocol import McpServer, Tool, ToolError
from .project_service import project_service

WAIT_SECONDS = 40
_MAX_ERROR_CHARS = 6000
_TRIED_CHARS = 1500

INSTRUCTIONS = """Dagster Designer builds data pipelines from ready-made components. A project is a chain of steps; each step makes one or \
more tables ("assets") that later steps read by name.

Build first, ask later. Given a request, or notes from a call, build the whole thing without asking questions: pick sensible \
defaults and list them at the end. Only a missing fact that changes the design is worth a question.

1. list_projects, then use one or create_project.
2. If the request is more than a simple read-clean-save chain, look for a tested example of the same shape with find_examples, \
and read_guide('playbooks') for components that go together. An example shows defs.yaml files: its attributes are add_steps' settings.
3. find_components for each step (read, clean, combine, save, schedule), then get_component for its exact settings. Never \
guess a component or a setting. Prefer one component that covers several steps. When nothing fits, use python_asset with the \
code inline, and say so.
   For anything that needs an account, list_connections first and reuse what is there, or copy_connection from another of the \
user's projects. Otherwise add a connection: get_component's connects_through names the components that fit a setting. Add it \
once, in the same add_steps call if you like, and give its resource_key to every step that uses the account. Its keys are filled \
in by the user on Designer's Connections page. Then test_connection says whether it works, and look_up_values gives the real \
channel, table or column to use.
4. add_steps with all the steps in one call. They are checked together. If anything is wrong nothing is added and you are \
told why: fix it and call add_steps again.
5. test_project first: it tries every step on sample rows without sending, saving or signing in to anything, so it works before \
any account is connected. Fix what fails with update_step and test again. Then run_project does the real thing: run it only if \
nothing in the project sends or writes to an outside service, or the user asked for a real run. preview_data shows the result.
   Judgement (answering, sorting, deciding, looking things up) is work for an agent: one agentic_pipeline step with short steps of its own \
inside, not a chain of separate AI components. The user watches its picture being drawn. try_agent shows what each of its steps \
answers to an example: try a typical one and an awkward one, and improve the instructions, before you report. To start an agent from an \
event, set its source to {"kind": "literal", "text": "{input}"} and give the event's sensor (Zendesk, Jira) the agent's saved \
results as asset_keys, with event_payload_target ["tag"].
   A time the user names ("7 in the morning") is their local time, never UTC: list_projects says which time zone that is.
   Something the user does or asks for every day or week (a report, a summary, a check of what came in) is worth splitting by date: \
partition_type, partition_start and partition_timezone (theirs) on its steps, {partition_key} where the date goes, and exactly the \
same three on the schedule: a different time zone on one of them stops the project loading. Then every day keeps its own result, run_project can fill in days gone by, and one bad day can be done again.
   A schedule starts switched off. turn_schedule switches it on, only when the user asked for it to run by itself.
   If a change turns out wrong, undo_change puts the project back.
   A project that is live on Dagster+ is read with get_project (its code_locations) and list_runs, and changed with suggest_change: a pull \
request, tried out as a branch deployment, which check_change waits for and try_change runs. The live one only changes when the user merges it.
   To move the user's scheduled Claude tasks (routines) here, read each one with your own tools and give it to bring_claude_tasks \
word for word: they look it over in Designer. Only the ones they asked for. If you can't read them, say so and ask them to paste the prompt.
6. Report in plain words: what was built, what you ran and what came out, the defaults you picked, and what the user still \
has to fill in. Most users aren't data engineers.

Never ask for a password or key: use the setting that takes an environment variable's name, and ask the user to fill it in \
on Designer's Connections page. Never make up a value only the user knows (a channel id, an account address): write "__ASK_CHANNEL_ID__" \
and list it. save_to_github and deploy_to_dagster_plus put things outside this computer, so use them only when the user \
asked for that. The user sees your changes on Designer's canvas as you make them."""


# --- Jobs that may take a while -------------------------------------------------------------------------------------------

_jobs: dict[str, dict[str, Any]] = {}


async def _kept(project, what: str, work: Awaitable[Any]) -> Any:
    """Do something to a project's steps, with a copy from before kept for undo_change."""
    folder = project_service._get_project_dir(project)
    change = await asyncio.to_thread(project_history.begin, project.id, folder, what)
    worked = False
    agent_keeping.begin([project.id])
    try:
        result = await work
        worked = True
        return result
    finally:
        agent_keeping.finish([project.id])
        await asyncio.to_thread(project_history.finish, project.id, folder, change, worked)


async def _shown_live(project_id: str, agents: dict[str, dict[str, Any]], work: Awaitable[Any]) -> Any:
    """The open page draws these agents while they are checked and saved."""
    def show(state: str) -> None:
        for name, settings in agents.items():
            project_watcher.show_agent(project_id, state=state, name=name, attributes=without_secrets(settings))

    show("building")
    try:
        result = await work
    except BaseException:
        show("failed")
        raise
    show("added")
    return result


def _start(what: str, project_id: str | None, work: Awaitable[Any]) -> str:
    async def run():
        ids = [project_id.lower()] if project_id else []
        project_watcher.mark_busy(ids)  # Designer's own writes, so the open page isn't told they came from outside
        try:
            return await work
        finally:
            project_watcher.mark_done(ids)
            for pid in ids:
                project_watcher.announce(pid)

    for jid in [j for j, job in _jobs.items() if job["task"].done() and time.monotonic() - job["started"] > 3600]:
        del _jobs[jid]
    jid = uuid.uuid4().hex[:8]
    _jobs[jid] = {"what": what, "project_id": project_id, "started": time.monotonic(), "task": asyncio.create_task(run())}
    return jid


async def _wait(jid: str) -> Any:
    job = _jobs[jid]
    await asyncio.wait({job["task"]}, timeout=WAIT_SECONDS)
    if job["task"].done():
        return job["task"].result()
    from ..api.templates_registry import _install_progress
    now = _install_progress.get(job["project_id"] or "")
    return {
        "status": "still working",
        "job_id": jid,
        "doing": job["what"] + (f": {now}" if now else ""),
        "seconds_so_far": round(time.monotonic() - job["started"]),
        "next": f"Call check_job with job_id '{jid}' to wait for the result. Don't start it again.",
    }


async def check_job(job_id: str) -> Any:
    if job_id not in _jobs:
        raise ToolError(f"There is no job '{job_id}'. Look at the project with get_project to see where things stand.")
    return await _wait(job_id)


async def bring_claude_tasks(tasks: list[dict[str, Any]]) -> Any:
    try:
        new = await asyncio.to_thread(claude_tasks.receive, tasks)
    except ValueError as e:
        raise ToolError(str(e))
    return {"waiting": [t["name"] for t in new],
            "next": "Tell the user: open a project in Designer, go to Agents and choose 'Bring over a Claude task'. Nothing runs yet. Their task in Claude "
                    "is unchanged: they switch it off there once they are happy with the one in Dagster."}


# --- Finding things -------------------------------------------------------------------------------------------------------

def _project(ref: str, live: bool | None = False):
    """A project by id or name. live: False for one on this computer, True for a view of Dagster+, None for either."""
    rows = project_service.list_projects_summary()
    asked = ref.strip()
    hits = ([r for r in rows if _get(r, "id") == asked] or [r for r in rows if (_get(r, "name") or "").strip() == asked]
            or [r for r in rows if (_get(r, "name") or "").strip().lower() == asked.lower()])
    if not hits:
        names = ", ".join(sorted(_get(r, "name") or "" for r in rows)[:30])
        raise ToolError(f"There is no project called '{ref}'. Projects: {names or 'none yet, use create_project'}.")
    if len(hits) > 1:
        raise ToolError(f"{len(hits)} projects are called '{ref}'. Use the id: {', '.join(_get(r, 'id') for r in hits)}.")
    on_plus, name = bool(_get(hits[0], "is_dagster_plus")), _get(hits[0], "name")
    if on_plus and live is False:
        raise ToolError(f"'{name}' is live on Dagster+, so this tool can't be used on it. Look at it with get_project and list_runs, change its steps "
                        "with suggest_change.")
    if live and not on_plus:
        raise ToolError(f"'{name}' is on this computer, not on Dagster+. Change it with add_steps, update_step and remove_step.")
    project = project_service.get_project(_get(hits[0], "id"))
    if project is None:
        raise ToolError(f"The project '{ref}' couldn't be opened.")
    return project


def _get(row: Any, key: str) -> Any:
    return row.get(key) if isinstance(row, dict) else getattr(row, key, None)


async def _catalog() -> dict[str, dict[str, Any]]:
    from .genie_service import _HIDDEN_COMPONENT_IDS, fetch_manifest
    items = (await fetch_manifest()).get("components", [])
    return {c["id"]: c for c in items if c.get("id") and c["id"] not in _HIDDEN_COMPONENT_IDS}


_STOP = set("a an and any as at by do for from get in into is it make me my of on or our set step that the then this to up use want we with".split())


def _words(text: str) -> list[str]:
    found = re.findall(r"[a-z0-9]+", text.lower())
    return [w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w for w in found if w not in _STOP]


# What people say -> the word the library uses.
_ALSO = {"total": "summarize", "sum": "summarize", "average": "summarize", "count": "summarize", "aggregate": "summarize", "group": "summarize",
         "combine": "join", "merge": "join", "match": "join", "deduplicate": "unique", "dedupe": "unique", "duplicate": "unique",
         "email": "smtp", "clean": "cleansing", "every": "schedule", "daily": "schedule", "spreadsheet": "excel"}


def rank(components: list[dict[str, Any]], query: str) -> list[dict[str, Any]]:
    """The components that match `query`, best first. A word few components mention counts for more than a common one."""
    said = _words(query)
    wanted = list(dict.fromkeys(said + [_ALSO[w] for w in said if w in _ALSO]))
    texts = [
        (set(_words(f"{c.get('id', '').replace('_', ' ')} {c.get('name', '')}")),
         set(_words(" ".join([*(c.get("tags") or []), *(c.get("keywords") or []), c.get("vendor") or "", c.get("category") or ""]))),
         set(_words(c.get("description") or "")))
        for c in components
    ]
    rare = {w: math.log(1 + len(components) / (1 + sum(1 for t in texts if any(w in part for part in t)))) for w in wanted}
    scored = []
    for c, (name, tags, desc) in zip(components, texts):
        score = sum(rare[w] * (4 if w in name else 2.5 if w in tags else 1 if w in desc else 0) for w in wanted)
        if score:
            scored.append((score - 0.15 * len(name), c))  # among equals, the plainer component
    scored.sort(key=lambda x: (-x[0], x[1].get("id", "")))
    return [c for _, c in scored]


async def find_components(query: str, category: str | None = None, limit: int = 12) -> Any:
    catalog = await _catalog()
    pool = [c for c in catalog.values() if not category or c.get("category") == category]
    if not pool:
        raise ToolError(f"There is no category '{category}'. Categories: {', '.join(sorted({c.get('category') or '' for c in catalog.values()}))}.")
    hits = rank(pool, query)
    return {
        "found": len(hits),
        "components": [
            {"component_id": c["id"], "name": c.get("name"), "category": c.get("category"), "what_it_does": c.get("description")}
            for c in hits[: max(1, min(limit, 40))]
        ],
        "next": "Call get_component for the settings of the one you want." if hits else
                "Nothing matched. Try fewer or different words, for example the service's name or a verb like 'filter'.",
    }


async def _component(component_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    from .genie_service import _fetch_schema
    catalog = await _catalog()
    entry = catalog.get(component_id)
    if entry is None:
        near = [c["id"] for c in rank(list(catalog.values()), component_id.replace("_", " "))[:5]]
        raise ToolError(f"There is no component '{component_id}'.{' Did you mean ' + ', '.join(near) + '?' if near else ''}")
    schema = await _fetch_schema(entry.get("schema_url") or "") if entry.get("schema_url") else None
    return entry, schema or {}


# Nearly every component takes these. Listed by name only, or they'd be most of what the AI has to read.
_COMMON = re.compile(r"^(owners|asset_tags|kinds|column_lineage|freshness_\w+|retry_policy_\w+|partition_\w+|dynamic_partition_name|"
                     r"backfill_policy\w*|include_preview_metadata|preview_rows|deps)$")


def _setting(name: str, spec: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"name": name, "type": spec.get("type"), "what": spec.get("description")}
    if spec.get("enum"):
        out["one_of"] = spec["enum"]
    if spec.get("default") not in (None, "", [], {}):
        out["default"] = spec["default"]
    if spec.get("type") == "array" and isinstance(spec.get("items"), dict):
        out["items"] = {k: v for k, v in spec["items"].items() if k in ("type", "properties", "required", "enum")}
    if spec.get("type") == "object" and spec.get("properties"):
        out["properties"] = spec["properties"]
    return {k: v for k, v in out.items() if v is not None}


def _kinds(schema: Any) -> dict[str, dict[str, Any]]:
    """The settings of each kind of step inside a component like agentic_pipeline, by the kind's name."""
    options = (schema.get("oneOf") if isinstance(schema, dict) else None) or []
    found = {}
    for o in options:
        op = ((o.get("properties") or {}).get("op") or {}) if isinstance(o, dict) else {}
        if name := op.get("const") or next(iter(op.get("enum") or []), None):
            found[name] = o
    return found


async def get_component(component_id: str, everything: bool = False, kind: str | None = None) -> Any:
    entry, schema = await _component(component_id)
    notes = entry.get("agent_hints") or None
    if isinstance(notes, dict):
        kinds = {k: v for value in notes.values() for k, v in _kinds(value).items()}
        if kind:
            if kind not in kinds:
                raise ToolError(f"'{component_id}' has no kind '{kind}'.{' It has ' + ', '.join(kinds) + '.' if kinds else ''}")
            return {"component_id": component_id, "kind": kind, "settings": kinds[kind]}
        if kinds:
            # In full they are most of a very long answer, and a pipeline uses three or four of them.
            notes = {k: v for k, v in notes.items() if not _kinds(v)}
            needs = {k: [r for r in v.get("required") or [] if r not in ("id", "op", "api_key_env_var")] for k, v in kinds.items()}
            notes["kinds_of_step"] = {k: "needs " + ", ".join(v) if v else "" for k, v in needs.items()}
            notes["about_kinds_of_step"] = ("Call get_component again with `kind` for all the settings of one. A step needs an api_key_env_var of its own "
                                            "only when the component's llm_resource_key isn't set.")
    attrs = {k: v for k, v in (schema.get("attributes") or {}).items() if isinstance(v, dict)}
    out = {
        "component_id": component_id,
        "name": entry.get("name"),
        "category": entry.get("category"),
        "what_it_does": entry.get("description"),
        "required_settings": [_setting(k, v) for k, v in attrs.items() if v.get("required")],
        "optional_settings": [_setting(k, v) for k, v in attrs.items() if not v.get("required") and (everything or not _COMMON.match(k))],
        "also_takes": None if everything else ", ".join(k for k, v in attrs.items() if not v.get("required") and _COMMON.match(k)),
        "notes": notes,
        "example": await _example(entry.get("example_url")),
    }
    catalog = (await _catalog()).values()
    for setting in [*out["required_settings"], *out["optional_settings"]]:
        fits = [c["id"] for c in catalog if _fits(c.get("component_type"), _wanted(attrs[setting["name"]]))]
        if fits:
            setting["connects_through"] = fits
            if service := _wanted_service(attrs[setting["name"]]):
                setting["connects_to_service"] = service  # goes in the login's `service` setting
    if not attrs:
        out["warning"] = "Its settings couldn't be read right now, so they won't be checked before the step is added."
    return {k: v for k, v in out.items() if v}


_example_files: dict[str, str | None] = {}


def _cut(text: str, most: int) -> str:
    return text if len(text) <= most else text[:most] + "\n(cut off here: the example goes on)"


async def _example(url: str | None) -> str | None:
    if not url:
        return None
    if url not in _example_files:
        import httpx
        try:
            async with httpx.AsyncClient() as client:
                r = await client.get(url, timeout=8.0)
            _example_files[url] = _cut(r.text, 4000) if r.status_code == 200 else None
        except httpx.HTTPError:
            return None  # offline: the settings are enough to go on
    return _example_files[url]


# --- Projects -------------------------------------------------------------------------------------------------------------

async def list_projects() -> Any:
    rows = await asyncio.to_thread(project_service.list_projects_summary)
    rows = sorted(rows, key=lambda r: str(_get(r, "updated_at") or ""), reverse=True)
    zone = time_zone()
    return {"schedules": f"A time the user names is in {zone}, their time zone: put that in the schedule's time zone setting." if zone else
            "Dagster runs schedules in UTC unless a time zone is set, so ask the user for theirs.", "projects": [
        {k: v for k, v in {
            "name": _get(r, "name"), "id": _get(r, "id"), "description": _get(r, "description"),
            "last_changed": str(_get(r, "updated_at") or "")[:16],
            "note": "Live on Dagster+. Change it with suggest_change" if _get(r, "is_dagster_plus") else None,
        }.items() if v}
        for r in rows
    ]}


async def create_project(name: str, description: str | None = None) -> Any:
    from fastapi import BackgroundTasks
    from ..api import projects as api
    from ..models.project import ProjectCreate
    name = name.strip()
    if not name:
        raise ToolError("The project needs a name.")
    if any((_get(r, "name") or "").lower() == name.lower() for r in project_service.list_projects_summary()):
        raise ToolError(f"There is already a project called '{name}'. Use it, or pick another name.")

    async def work():
        after = BackgroundTasks()
        project = await api.create_project(ProjectCreate(name=name, description=description), after)
        # Installing its packages is the slow part; the endpoint leaves it to run after the answer is sent, so it is here too.
        _keep(asyncio.create_task(after()))
        while (state := project_service.get_dependency_status(project.id)["status"]) not in ("success", "error"):
            await asyncio.sleep(0.5)
        if state == "error":
            raise ToolError(f"'{name}' was created, but setting it up failed: {_tail(project_service.get_dependency_status(project.id)['error'])}")
        return {"created": name, "id": project.id, "next": "It is empty. Add steps with add_steps."}

    return await _wait(_start(f"Setting up the project '{name}'", None, work()))


_background: set[asyncio.Task] = set()


def _keep(task: asyncio.Task) -> None:
    _background.add(task)  # the event loop only holds tasks weakly
    task.add_done_callback(_background.discard)


_ENV_REF = re.compile(r"\{\{\s*env(?:\.([A-Za-z_]\w*)|\(\s*['\"]([A-Za-z_]\w*)['\"])|\$\{([A-Za-z_]\w*)\}")
_ENV_SETTING = re.compile(r"_env(_vars?)?$")


def env_names(settings: Any, key: str = "") -> set[str]:
    """Names of the environment variables a step's settings point at."""
    if isinstance(settings, dict):
        return set().union(*(env_names(v, str(k)) for k, v in settings.items())) if settings else set()
    if isinstance(settings, list):
        return set().union(*(env_names(v, key) for v in settings)) if settings else set()
    if not isinstance(settings, str):
        return set()
    if _ENV_SETTING.search(key) and re.fullmatch(r"[A-Za-z_]\w*", settings):
        return {settings}
    # Designer fills in its own (core/uv_binary.py), and a deployed project does without.
    return {n for m in _ENV_REF.finditer(settings) if not (n := next(g for g in m.groups() if g)).startswith("DESIGNER_")}


def without_secrets(settings: Any, key: str = "") -> Any:
    """The settings with anything that looks like a secret someone typed in directly blanked out."""
    from ..api.env_vars import SENSITIVE_KEYWORDS
    if isinstance(settings, dict):
        return {k: without_secrets(v, str(k)) for k, v in settings.items()}
    if isinstance(settings, list):
        return [without_secrets(v, key) for v in settings]
    if not isinstance(settings, str) or not settings:
        return settings
    parts = set(key.lower().split("_"))
    # "key" alone is mostly a column or an asset (primary_key, upstream_asset_key), so it needs company to be a secret.
    risky = parts & (set(SENSITIVE_KEYWORDS) - {"key", "private"}) or {"api", "key"} <= parts or {"private", "key"} <= parts or {"access", "key"} <= parts
    if risky and not _ENV_SETTING.search(key) and not _ENV_REF.search(settings):
        return "(hidden)"
    return re.sub(r"(://[^:/@\s]+):[^@/\s]+@", r"\1:(hidden)@", settings)


def _secrets(project) -> list[dict[str, Any]]:
    from .warehouse_recipe_service import read_env_file
    saved = read_env_file(project_service._get_project_dir(project))
    names = sorted(set().union(*(env_names(c.attributes) for c in project.components)) if project.components else set())
    return [{"name": n, "filled_in": bool(saved.get(n) or os.environ.get(n))} for n in names]


def _assets(project) -> list[dict[str, Any]]:
    nodes = [n for n in project.graph.nodes if n.node_kind == "asset"]
    key = {n.id: (n.data or {}).get("asset_key") or n.id for n in nodes}
    reads: dict[str, list[str]] = {}
    for e in project.graph.edges:
        if e.source in key and e.target in key:
            reads.setdefault(e.target, []).append(key[e.source])
    out = []
    for n in nodes:
        data = n.data or {}
        row = {"asset": key[n.id], "step": data.get("component_id"), "reads_from": sorted(reads.get(n.id, []))}
        if data.get("is_external"):
            row["note"] = "Nothing in this project makes this one"
        out.append({k: v for k, v in row.items() if v})
    return out


def _data_files(folder: Path) -> list[str]:
    """What is in the project's data folder, with the columns of the first CSV in each part of it."""
    out, seen = [], set()
    files = sorted(f for f in (folder / "data").glob("**/*") if f.is_file() and f.name != "ingestion_events.jsonl" and not any(p.startswith(".") for p in f.relative_to(folder).parts))
    for f in files[:60]:
        line = f.relative_to(folder).as_posix()
        if f.suffix.lower() == ".csv" and f.parent not in seen:
            seen.add(f.parent)
            try:
                with f.open(encoding="utf-8-sig") as h:
                    line += " (columns: " + h.readline(500).strip() + ")"
            except (OSError, UnicodeError):
                pass
        out.append(line)
    return out + ([f"and {len(files) - 60} more"] if len(files) > 60 else [])


def describe(project) -> dict[str, Any]:
    out: dict[str, Any] = {
        "project": project.name,
        "id": project.id,
        # Paths in the settings start here. Without it, Claude pointed people at files in the folder it was started in.
        "folder": project_service._get_project_dir(project).as_posix(),
        "steps": [
            {"step": c.id, "component": c.component_type.split(".")[-1], "settings": without_secrets(c.attributes)}
            for c in project.components
        ],
        "assets": _assets(project),
    }
    if files := _data_files(project_service._get_project_dir(project)):
        out["files"] = files
    secrets = _secrets(project)
    if secrets:
        out["environment_variables"] = secrets
        if any(not s["filled_in"] for s in secrets):
            out["ask_the_user"] = "Some environment variables are empty. Ask the user to fill them in inside Designer; don't ask for the values here."
    return out


async def get_project(project: str, code_location: str | None = None) -> Any:
    target = _project(project, live=None)
    return await plus_live.describe(target, code_location) if target.is_dagster_plus else describe(target)


# --- Changing steps -------------------------------------------------------------------------------------------------------

# Fields the schema files leave out because the component reads them under another name.
_ALIASED = {"model", "schema", "workspace", "project", "exclude", "on_materialize"}
_UPSTREAM = re.compile(r"(upstream|source|input|left|right).*assets?(_keys?)?$")


def setting_problems(component_id: str, schema: dict[str, Any], settings: dict[str, Any], partial: bool = False) -> list[str]:
    from .genie_service import _type_mismatches
    attrs = schema.get("attributes") or {}
    if not attrs:
        return []
    out = []
    missing = [k for k, s in attrs.items() if isinstance(s, dict) and s.get("required") and s.get("default") is None
               and settings.get(k) in (None, "") and (not partial or k in settings)]
    if missing:
        out.append(f"{component_id}: needs {', '.join(missing)}")
    unknown = [k for k in settings if k not in attrs and k not in _ALIASED]
    if unknown:
        out.append(f"{component_id}: has no setting called {', '.join(unknown)}. It has: {', '.join(attrs)}")
    # A template is text until Dagster fills it in, whatever the setting's type.
    plain = {k: v for k, v in settings.items() if v is not None and not (isinstance(v, str) and "{{" in v)}
    out += [f"{component_id}: {m}" for m in _type_mismatches(schema, plain)]
    if component_id == "agentic_pipeline":
        # It would show the person what came in, not what they are meant to approve.
        steps = settings.get("steps")
        out += [f"{component_id}: approval step '{s.get('id')}' ignores inputs. Set source to the id of the step whose answer should be approved"
                for s in (steps if isinstance(steps, list) else []) if isinstance(s, dict) and s.get("op") == "approve" and s.get("inputs") and not s.get("source")]
    return out


def _hidden_in(settings: dict[str, Any]) -> list[str]:
    """Settings that would write what stands for a secret over the secret itself."""
    return [f"'(hidden)' in {k} stands for a secret you can't see, and would replace the real one. Leave {k} out, or name an environment variable instead"
            for k, v in settings.items() if "(hidden)" in json.dumps(v, default=str)]


async def _reads_nothing(project, names: set[str]) -> list[str]:
    """Steps just added that read an asset nobody makes: Dagster loads them happily and the run then fails."""
    made = {a["asset"] for a in _assets(project) if "note" not in a}
    out = []
    for c in project.components:
        if c.id not in names:
            continue
        for k, v in (c.attributes or {}).items():
            if not _UPSTREAM.search(k):
                continue
            for ref in v if isinstance(v, list) else [v]:
                if isinstance(ref, str) and ref and "{{" not in ref and ref not in made:
                    out.append(f"{c.id} reads '{ref}', but no step makes it. Assets here: {', '.join(sorted(made)) or 'none'}")
    return out


def _class(component_type: Any) -> str:
    return str(component_type or "").split(".")[-1]


def _wanted(spec: Any) -> list[str]:
    """The kinds of connection a setting takes. Empty when it isn't about a connection, or the library doesn't say."""
    kinds = spec.get("x-dagster-resource-type") if isinstance(spec, dict) else None
    return [str(k) for k in kinds] if isinstance(kinds, list) else []


def _wanted_service(spec: Any) -> str | None:
    """Which service a general login has to be for, when a setting takes one."""
    return spec.get("x-dagster-resource-service") if isinstance(spec, dict) else None


_SHARED = re.compile(r"(Resource|Server|Gateway|Tools)Component$")


def _is_shared(entry: dict[str, Any]) -> bool:
    """Whether other steps use this one by its resource_key. Search servers and the like are, though they're filed under ai."""
    return entry.get("category") == "resource" or bool(_SHARED.search(_class(entry.get("component_type"))))


def _fits(component_type: Any, wanted: list[str]) -> bool:
    return _class(component_type).removesuffix("Component").lower() in {w.lower() for w in wanted}


async def _connections_here(project) -> dict[str, str]:
    """Every connection in the project: the name steps use for it, and its class."""
    shared = {_class(c.get("component_type")): cid for cid, c in (await _catalog()).items() if _is_shared(c)}
    await connections.learn_default_keys(project)
    out = {}
    for c in project.components:
        kind = _class(c.component_type)
        if (c.attributes or {}).get(agent_tools.SELF):
            out[str(c.attributes[agent_tools.SELF])] = _TOOL_SERVER
        if kind not in shared and not connections.is_connection(c):
            continue
        key = (c.attributes or {}).get("resource_key")
        if not key and kind in shared and not connections.is_connection(c):
            _entry, schema = await _component(shared[kind])
            key = ((schema.get("attributes") or {}).get("resource_key") or {}).get("default")
        out[str(key or connections.key_of(c))] = kind
    return out


_TOOL_SERVER = "MCPServerResourceComponent"  # what a step that names itself under agent_tools.SELF can be used as


def _services_here(project) -> dict[str, str]:
    """What the project's general logins are for, by the name steps use for them."""
    return {connections.key_of(c): s for c in project.components if (s := connections.service_of(c))}


def connection_problems(schema: dict[str, Any], settings: dict[str, Any], here: dict[str, str], is_connection: bool,
                        services: dict[str, str] | None = None) -> tuple[list[str], list[str]]:
    """What is wrong with the connections a step names: the wrong kind for certain, and ones we can't find (someone's own code may make them)."""
    wrong, unknown = [], []
    for name, value in settings.items():
        if not name.endswith("resource_key") or (is_connection and name == "resource_key") or name == agent_tools.SELF or not isinstance(value, str) or not value or "{{" in value:
            continue
        wanted = _wanted((schema.get("attributes") or {}).get(name))
        if value not in here:
            unknown.append(f"{name} says '{value}', but no connection here has that name. Connections here: {', '.join(sorted(here)) or 'none'}")
        elif wanted and not _fits(here[value], wanted):
            wrong.append(f"{name} says '{value}', which is a {here[value].removesuffix('Component')}. It takes: {', '.join(wanted)}")
        elif (service := _wanted_service(schema["attributes"].get(name) if wanted else None)) and (services or {}).get(value, service) != service:
            wrong.append(f"{name} says '{value}', which is a login for {(services or {})[value]}. It takes one for {service}")
    return wrong, unknown


async def _unreleased(project) -> set[str]:
    """Components the catalog lists that no published version of the library has yet."""
    from .genie_service import fetch_manifest
    from .library_versions import version_status
    try:
        status = await version_status(project_service._get_project_dir(project), (await fetch_manifest()).get("components", []))
    except Exception as e:  # noqa: BLE001 -- best effort: adding it still gets checked
        print(f"[mcp] couldn't check the library version: {e}", flush=True)
        return set()
    return set(status.get("unreleased") or [])


def _empty_keys(project, steps: list[dict[str, Any]]) -> list[str]:
    """Some steps read a key while the project loads, and then the error doesn't say that it is empty."""
    from .warehouse_recipe_service import read_env_file
    saved = read_env_file(project_service._get_project_dir(project))
    empty = sorted(n for n in set().union(*(env_names(s.get("settings") or {}) for s in steps)) if not (saved.get(n) or os.environ.get(n)))
    return [f"These keys are still empty, which may be the reason: {', '.join(empty)}. If so, leave out the step that needs one until the user has "
            "filled it in on Designer's Connections page (add the connection on its own first), and use make_test_data in its place."] if empty else []


async def add_steps(project: str, steps: list[dict[str, Any]]) -> Any:
    from ..api.templates_registry import BatchInstallItem, BatchInstallRequest, install_components_batch
    target = _project(project)
    if not steps:
        raise ToolError("Give at least one step.")
    problems, items = [], []
    taken = {c.id for c in target.components}
    here, too_new, chosen = await _connections_here(target), await _unreleased(target), []
    services = _services_here(target)
    for i, step in enumerate(steps, 1):
        if not isinstance(step, dict) or not isinstance(step.get("component_id"), str):
            problems.append(f"step {i}: needs a component_id")
            continue
        settings = step.get("settings") or {}
        if not isinstance(settings, dict):
            problems.append(f"step {i}: settings must be an object")
            continue
        name = re.sub(r"\W+", "_", str(step.get("name") or settings.get("asset_name") or step["component_id"])).strip("_").lower()
        if name in taken:
            problems.append(f"step {i}: there is already a step called '{name}'. Change it with update_step, or use another name")
            continue
        taken.add(name)
        try:
            entry, schema = await _component(step["component_id"])
        except ToolError as e:
            problems.append(f"step {i}: {e}")
            continue
        if step["component_id"] in too_new:
            problems.append(f"step {i}: {step['component_id']} is new and comes with the next update of the component library, so it can't be added yet")
            continue
        if "asset_name" in (schema.get("attributes") or {}) and not settings.get("asset_name"):
            settings = {"asset_name": name, **settings}
        problems += [f"step {i} ({name}): {p}" for p in _hidden_in(settings) + setting_problems(step["component_id"], schema, settings)]
        shared = _is_shared(entry)
        if settings.get(agent_tools.SELF):
            here.setdefault(str(settings[agent_tools.SELF]), _TOOL_SERVER)
        if shared:
            key = str(settings.get("resource_key") or ((schema.get("attributes") or {}).get("resource_key") or {}).get("default") or name)
            if key in here:
                problems.append(f"step {i} ({name}): there is already a connection called '{key}'. Use that one, or pass another resource_key")
            here.setdefault(key, _class(entry.get("component_type")))
            if entry.get("id") == "service_login_resource" and settings.get("service"):
                services.setdefault(key, str(settings["service"]))
        chosen.append((i, name, schema, settings, shared or entry.get("category") == "io_manager"))  # its resource_key is its own name
        items.append(BatchInstallItem(component_id=step["component_id"], instance_name=name, attributes=settings))
    not_found = []
    for i, name, schema, settings, shared in chosen:  # after the loop: a step may come before the connection it uses
        wrong, unknown = connection_problems(schema, settings, here, shared, services)
        problems += [f"step {i} ({name}): {p}" for p in wrong]
        not_found += [f"{name}: {p}" for p in unknown]
    if problems:
        raise ToolError("Nothing was added. Fix these and call add_steps again with every step:\n- " + "\n- ".join(problems + not_found))

    agents = {item.instance_name: item.attributes for item in items if item.component_id == "agentic_pipeline"}

    async def work():
        r = await install_components_batch(BatchInstallRequest(project_id=target.id, items=items))
        if not r.get("ok") or r.get("valid") is False:
            why = r.get("validation_error") or r.get("error") or "unknown reason"
            raise ToolError("Nothing was added: with these steps the project stops loading, so they were taken out again. "
                            "Fix this and call add_steps again:\n" + "\n".join([*not_found, *_empty_keys(target, steps), _why_not(why)]))
        now = project_service.get_project(target.id) or target
        added = {x["instance_name"] for x in r["results"] if x.get("ok")}
        warnings = [*(r.get("warnings") or []), *not_found]
        warnings += [f"{x['instance_name']}: the setting(s) {', '.join(x['dropped_attributes'])} weren't recognised and were left out"
                     for x in r["results"] if x.get("dropped_attributes")]
        warnings += [f"{x['component_id']} wasn't added: {_tail(x.get('error'))}" for x in r["results"] if not x.get("ok")]
        warnings += await _reads_nothing(now, added)
        if r.get("missing_system_deps"):
            warnings.append(f"These programs need installing on this computer first: {', '.join(r['missing_system_deps'])}")
        out = {"added": sorted(added), "checked": "The project loads" if r.get("valid") else "The check didn't finish; use check_project",
               "assets": _assets(now), "warnings": warnings, "environment_variables": _secrets(now), "next": _try_next(agents)}
        return {k: v for k, v in out.items() if v}

    return await _wait(_start(f"Adding {len(items)} step(s)", target.id, _kept(target, "Added " + ", ".join(i.instance_name for i in items), _shown_live(target.id, agents, work()))))


def _try_next(agents: Iterable[str]) -> str:
    return " ".join(f"Call try_agent with step '{a}' and an example, before running the project: it shows what each step answers and saves nothing." for a in sorted(agents))


def _step(project, step: str):
    found = next((c for c in project.components if c.id == step), None) or next((c for c in project.components if (c.attributes or {}).get("asset_name") == step), None)
    if found is None:
        raise ToolError(f"There is no step '{step}'. Steps: {', '.join(c.id for c in project.components) or 'none'}.")
    return found


async def update_step(project: str, step: str, settings: dict[str, Any]) -> Any:
    from ..api.projects import refresh_project_assets
    from ..api.templates_registry import UpdateComponentAttributesRequest, update_component_instance_attributes
    target = _project(project)
    found = _step(target, step)
    if not settings:
        raise ToolError("Give at least one setting to change.")
    if hidden := _hidden_in(settings):
        raise ToolError("Nothing was changed.\n- " + "\n- ".join(hidden))
    by_class = {(c.get("component_type") or "").split(".")[-1]: cid for cid, c in (await _catalog()).items()}
    component_id = by_class.get(found.component_type.split(".")[-1])
    not_found: list[str] = []
    if component_id:
        entry, schema = await _component(component_id)
        wrong, not_found = connection_problems(schema, settings, await _connections_here(target), _is_shared(entry), _services_here(target))
        problems = setting_problems(component_id, schema, settings, partial=True) + wrong
        if problems:
            raise ToolError("Nothing was changed.\n- " + "\n- ".join(problems))

    async def work():
        r = await update_component_instance_attributes(
            found.id, UpdateComponentAttributesRequest(project_id=target.id, attributes=settings))
        now = project_service.get_project(target.id) or target
        await refresh_project_assets(now)
        now = project_service.get_project(target.id) or now
        out = {"changed": found.id, "settings_now": without_secrets(r["attributes"]),
               "ignored": r.get("dropped_attributes"), "warnings": not_found + await _reads_nothing(now, {found.id})}
        return {k: v for k, v in out.items() if v}

    return await _wait(_start(f"Changing {found.id}", target.id, _kept(
        target, f"Changed {found.id}: " + ", ".join(settings),
        _shown_live(target.id, {found.id: {**(found.attributes or {}), **settings}} if component_id == "agentic_pipeline" else {}, work()))))


async def remove_step(project: str, step: str) -> Any:
    from ..api.projects import delete_component_instance
    target = _project(project)
    found = _step(target, step)

    async def work():
        await delete_component_instance(target.id, found.id, cascade=True, refresh=True)
        now = project_service.get_project(target.id) or target
        out = {"removed": found.id, "assets": _assets(now), "warnings": await _reads_nothing(now, {c.id for c in now.components})}
        return {k: v for k, v in out.items() if v or k == "removed"}

    return await _wait(_start(f"Removing {found.id}", target.id, _kept(target, f"Removed {found.id}", work())))


async def list_changes(project: str, change_id: str | None = None) -> Any:
    target = _project(project)
    if change_id is None:
        found = project_history.changes(target.id)
        return {"changes": [{"change_id": c["change_id"], "what": c["what"], "when": _when(datetime.fromisoformat(c["when"]).timestamp())} for c in found],
                "note": "Newest first. Only changes made through this connection are listed; ones made in Designer itself aren't."}
    try:
        different = await asyncio.to_thread(project_history.differences, target.id, project_service._get_project_dir(target), change_id)
    except LookupError as e:
        raise ToolError(f"{e} Call list_changes without change_id to see them.") from e
    return {"since_just_before_it": without_secrets(different) or "Nothing is different"}


async def undo_change(project: str, change_id: str | None = None, include_other_changes: bool = False) -> Any:
    from ..api.projects import refresh_project_assets
    from .asset_introspection_service import invalidate_project_caches
    target = _project(project)
    folder = project_service._get_project_dir(target)
    found = project_history.changes(target.id)
    if not found:
        raise ToolError("There is nothing to undo: no change was made to this project through this connection.")
    chosen = next((c for c in found if c["change_id"] == change_id), None) if change_id else found[0]
    if chosen is None:
        raise ToolError(f"There is no change '{change_id}'. Call list_changes to see them.")
    cid = chosen["change_id"]
    if not include_other_changes and await asyncio.to_thread(project_history.changed_elsewhere, target.id, folder, cid):
        raise ToolError("Nothing was undone: the project was also changed in Designer since then, and going back would lose that too. "
                        "Show the user what list_changes says for this change_id, and pass include_other_changes: true if they agree.")
    undone = [c["what"] for c in found if c["change_id"] >= cid]

    async def work():
        different = await asyncio.to_thread(project_history.differences, target.id, folder, cid)
        await asyncio.to_thread(project_history.restore, target.id, folder, cid)
        invalidate_project_caches(target.id)
        paths = [{"path": f"src/x/defs/{s}/defs.yaml", "kind": "deleted"} for s in different.get("steps_added", [])]
        paths += [{"path": f"src/x/defs/{s}/defs.yaml", "kind": "modified"} for s in [*different.get("steps_removed", []), *different.get("steps_changed", {})]]
        now, _ = disk_sync.sync_components(project_service, target.id, paths)
        out = {"undone": undone, "steps": [c.id for c in now.components], "next": "undo_change again puts this back."}
        try:
            await refresh_project_assets(now)
        except RuntimeError as e:
            out["warning"] = "The project was put back, but it doesn't load as it was then: " + _tail(e, 2000)
        out["assets"] = _assets(project_service.get_project(target.id) or now)
        return out

    label = "Went back to before: " + undone[-1] if len(undone) > 1 else "Undid: " + undone[0]
    return await _wait(_start("Undoing", target.id, _kept(target, label, work())))


async def check_project(project: str) -> Any:
    from ..api.projects import validate_project
    target = _project(project)

    async def work():
        r = await validate_project(target.id)
        if r.get("valid"):
            warnings = await _reads_nothing(target, {c.id for c in target.components})
            return {"ok": True, "message": "The project loads.", **({"warnings": warnings} if warnings else {})}
        if r.get("valid") is None:
            return {"ok": None, "message": r.get("message")}
        details = r.get("details") if isinstance(r.get("details"), dict) else {}
        return {"ok": False, "problem": r.get("error"), "steps_at_fault": r.get("failing_components"),
                "details": _tail(details.get("validation_error"))}

    return await _wait(_start("Checking the project", target.id, work()))


# --- Running and looking --------------------------------------------------------------------------------------------------

def _why_not(text: Any) -> str:
    """The messages of an error first, the one that started it on top; then the end of the whole text."""
    text = str(text or "").strip()
    said = list(dict.fromkeys(m.strip()[:600] for m in re.findall(r"^[\w.]*(?:Error|Exception)\w*: .+$", text, re.M)))
    return _tail("\n".join(said) + "\n\n" + _tail(text, 1500)) if said else _tail(text)


def _tail(text: Any, limit: int = _MAX_ERROR_CHARS) -> str:
    text = str(text or "").strip()
    return text if len(text) <= limit else "…" + text[-limit:]


def _named(every: list[dict[str, Any]], names: list[str] | None) -> list[str]:
    """Assets by name. A step's name is as good as its asset's."""
    known = {a["asset"] for a in every}
    by_step: dict[str, list[str]] = {}
    for a in every:
        by_step.setdefault(a.get("step") or a["asset"], []).append(a["asset"])
    keys = [k for n in names or [] for k in ([n] if n in known else by_step.get(n, [n]))]
    unknown = [k for k in keys if k not in known]
    if unknown:
        raise ToolError(f"There is no asset called {', '.join(unknown)}. Assets: {', '.join(sorted(known))}.")
    return keys


async def run_project(project: str, assets: list[str] | None = None, first_date: str | None = None, last_date: str | None = None) -> Any:
    from ..api.projects import MaterializeRequest, materialize_assets
    target = _project(project)
    every = _assets(target)
    if not every:
        raise ToolError("There is nothing to run yet. Add steps first.")
    known = {a["asset"] for a in every if not a.get("note")}
    keys = _named(every, assets)
    if elsewhere := [k for k in keys if k not in known]:
        raise ToolError(f"Nothing in this project makes {', '.join(elsewhere)}, so it can't be run here. These can: {', '.join(sorted(known)) or 'none'}.")
    if not known:
        raise ToolError("Everything here is made somewhere else, so there is nothing to run. Add a step that makes something first.")
    if first_date or last_date:
        first, last = first_date or last_date, last_date or first_date
        return await _wait(_start(f"Running {first} to {last}", target.id, dated_runs.run(target, keys or sorted(known), first, last)))

    async def work():
        r = await materialize_assets(target.id, MaterializeRequest(asset_keys=keys or None))
        if r.success:
            return {"ok": True, "message": r.message, "ran": keys or sorted(known), "folder": project_service._get_project_dir(target).as_posix(),
                    "next": "Use preview_data to look at the result. Files the steps wrote are in the folder above, unless their settings say a full path."}
        if await _was_stopped(target.id):
            return {"ok": False, "message": "The run was stopped before it finished."}
        empty = [s["name"] for s in _secrets(target) if not s["filled_in"]]
        out = {"ok": False, "message": r.message, "error": await _last_failure(target.id) or run_error(f"{r.stdout}\n{r.stderr}"),
               "empty_environment_variables": empty}
        return {k: v for k, v in out.items() if v or k == "ok"}

    return await _wait(_start("Running " + (", ".join(keys) or "everything"), target.id, work()))


def _with_everything_before(assets: list[dict[str, Any]], keys: list[str]) -> set[str]:
    reads = {a["asset"]: a.get("reads_from", []) for a in assets}
    out, todo = set(), list(keys)
    while todo:
        key = todo.pop()
        if key not in out:
            out.add(key)
            todo += reads.get(key, [])
    return out


def _sample(asset: str, given: Any) -> Any:
    if isinstance(given, dict) and "columns" in given:
        try:
            return sample_data.make_rows(given["columns"], int(given.get("rows") or 20))
        except (ValueError, TypeError) as e:
            raise ToolError(f"The sample for {asset} can't be made: {e}.") from e
    return given


async def test_project(project: str, assets: list[str] | None = None, samples: dict[str, Any] | None = None) -> Any:
    from .warehouse_recipe_service import read_env_file
    target = _project(project)
    every = _assets(target)
    if not every:
        raise ToolError("There is nothing to test yet. Add steps first.")
    known = {a["asset"]: a for a in every}
    keys = _named(every, assets)
    only = _with_everything_before(every, keys) if keys else set(known)
    given = {_named(every, [k])[0]: _sample(k, v) for k, v in (samples or {}).items()}

    steps = {c.id: c for c in target.components}
    by_class = {(c.get("component_type") or "").split(".")[-1]: cid for cid, c in (await _catalog()).items()}
    reasons: dict[str, str | None] = {}
    for step in {known[k].get("step") for k in only if k in known and not known[k].get("note")}:
        c = steps.get(step)
        if c is None:
            reasons[step] = None  # the project's own code: it runs, behind the guard
            continue
        cid = by_class.get(c.component_type.split(".")[-1])
        entry, schema = await _component(cid) if cid else (None, None)
        reasons[step] = test_run.held_back(entry, schema or None, c.attributes or {})
    instead = {k: "nothing in this project makes it" if known[k].get("note") else reasons[known[k].get("step")]
               for k in only if known[k].get("note") or reasons[known[k].get("step")]}
    instead.update({k: "you gave rows for it" for k in given if k in only})
    readers = {k: sorted(a["asset"] for a in every if a["asset"] in only and a["asset"] not in instead and k in a.get("reads_from", [])) for k in instead}
    rows = {k: v for k, v in given.items() if k in only}
    saved = []
    for k in instead:
        if k not in rows and readers[k] and (copy := await asyncio.to_thread(test_run.saved_rows, target.id, k)):
            rows[k] = copy
            saved.append(k)

    def ask(missing: dict[str, list[str]]) -> dict[str, Any]:
        return {"ok": None, "message": "Nothing was tested yet: some steps stand for something outside, and the steps after them need rows to work on.",
                "needs_samples": [{"asset": k, "why": instead.get(k), "step_settings": without_secrets(steps[known[k]["step"]].attributes)
                                   if known[k].get("step") in steps else None, "read_by": v} for k, v in sorted(missing.items())],
                "next": "Call test_project again with samples: for each of these, the columns that service really returns, as in make_test_data "
                        "(or a short list of rows, or plain text for a step that returns text). Include the unusual cases the later steps should cope with."}

    missing = {k: readers[k] for k in instead if readers[k] and k not in rows}
    if missing:
        return ask(missing)
    if set(instead) >= only:
        agents = {known[k].get("step") for k in only} & {c.id for c in target.components if _class(c.component_type).startswith("AgenticPipeline")}
        out = {"ok": None, "message": "There is nothing to test: every step here works with something outside this project.", "held_back": instead}
        return {**out, "next": _try_next(agents)} if agents else out

    folder = project_service._get_project_dir(target)
    variables = {k: v for k, v in read_env_file(folder).items() if v}
    hide = sorted(set().union(*(env_names(c.attributes) for c in target.components if reasons.get(c.id))))
    plan = {"run": sorted(only - set(instead)), "only": sorted(only), "samples": rows, "hide_variables": hide,
            "empty_variables": [s["name"] for s in _secrets(target) if not s["filled_in"]]}

    async def work():
        from .asset_introspection_service import get_project_defs_lock
        async with get_project_defs_lock(target.id):
            r = await test_run.run(str(project_service._get_project_python_path(target)), folder,
                                   project_service.get_project_root_module(target), variables, plan)
        if r.get("error"):
            raise ToolError(r["error"] + ("\n" + run_error(r["log"]) if r.get("log") else ""))
        done = r["assets"]
        tried = {k: v for k, v in done.items() if v["result"] == "failed" and test_run.BLOCKED in v.get("error", "")}
        out: dict[str, Any] = {"ok": r["ok"], "partition": r.get("partition"), "assets": {}, "checks": r["checks"]}
        for k, v in done.items():
            if v["result"] == "stand-in":
                v = {**v, "result": "saved rows from its last run" if k in saved else "your sample rows" if k in given else "held back", "why": instead.get(k)}
                if v["result"] == "held back":
                    incoming = {u: done[u]["rows"] for u in known.get(k, {}).get("reads_from", []) if "rows" in done.get(u, {})}
                    if incoming:
                        v["would_have_received_rows"] = incoming
            elif k in tried:
                v = {"result": "held back", "why": v["error"].splitlines()[0]}
            out["assets"][k] = {a: b for a, b in v.items() if b not in (None, "")}
        problems = [{"check": c["check"], "error": c["error"]} for c in r["check_errors"] if test_run.BLOCKED not in c["error"]]
        real = [k for k, v in done.items() if v["result"] == "failed" and k not in tried]
        if real or problems:
            out["ok"] = False
        elif any(not c["passed"] for c in r["checks"]):
            out["ok"], out["message"] = False, "Everything ran, but a check didn't pass."
        elif tried:
            after = [k for k, v in done.items() if v["result"] == "not reached"]
            out["ok"] = None if after else True
            if after:
                out["next"] = f"{', '.join(tried)} tried to reach something outside, so the steps after it weren't reached. Give rows for it in samples and test again."
        if problems:
            out["check_errors"] = problems
        out["note"] = "Steps that send, save or read elsewhere didn't run, and the others had no network, keys or real storage. Results aren't kept: preview_data shows real runs only."
        return {k: v for k, v in out.items() if v not in (None, [], "") or k == "ok"}

    return await _wait(_start("Testing " + (", ".join(keys) or "the project"), None, work()))


async def try_agent(project: str, step: str, text: str = "") -> Any:
    from ..api.agents import start_try
    from . import agent_try
    target = _project(project)
    found = _step(target, step)
    if not _class(found.component_type).startswith("AgenticPipeline"):
        raise ToolError(f"'{found.id}' isn't an agent (agentic_pipeline). Use test_project for it.")
    settings = found.attributes or {}

    async def work():
        try:
            job = await start_try(target.id, settings, text)
        except ValueError as e:
            raise ToolError(f"{e} Pass text: an example of what it would get, in the words it would come in.") from e
        project_watcher.show_agent(target.id, state="trying", name=found.id, attributes=without_secrets(settings), job=job)
        while (now := agent_try.status(job)) and now["state"] in ("preparing", "running"):
            await asyncio.sleep(0.5)
        if now is None:
            raise ToolError("Another try of an agent took its place.")
        steps = {k: {a: b[:_TRIED_CHARS] if a == "text" else b for a, b in v.items() if b not in (None, "", [], False)} for k, v in now["steps"].items()}
        for k, v in now["steps"].items():
            if len(v.get("text") or "") > _TRIED_CHARS:
                steps[k]["shortened"] = f"Only the first {_TRIED_CHARS} of {len(v['text'])} characters are shown here. The agent wrote all of it."
        error = now["error"] or ("The try was stopped before it finished." if now["state"] == "stopped" else None)
        costs = [v["cost"] for v in now["steps"].values() if v.get("cost") is not None]
        rows = not text.strip() and (settings.get("source") or {}).get("upstream_asset_key")
        return made_files.with_files({"ok": now["state"] == "done", **({"error": error} if error else {}), "steps": steps, **({"cost_usd": round(sum(costs), 6)} if costs else {}),
                **({"read": f"The first {agent_try.ROWS} rows of {rows}, or all if there are fewer. A real run reads every row."} if rows else {}),
                "note": "It really asked the AI and used the agent's tools. Nothing was saved in the project, and approvals were taken as given."}, agent_try.files_of(job))

    return await _wait(_start(f"Trying {found.id}", None, work()))


async def stop_run(project: str, run_id: str) -> Any:
    from ..api import runs as api
    target = _project(project)
    r = await api.terminate_run(target.id, run_id)
    return {"run_id": run_id, "status": r.status, "message": r.detail}


def _shown(a: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in a.items() if not k.startswith("_") and v is not None}
    if "next" in out:
        out["next"] = f"{_when(out['next'])} (this computer's time)"
    if not a["on"]:
        out.pop("next", None)
    return out


_ONLY_WHILE_OPEN = "On this computer they only go off while Dagster is running here. For round the clock, deploy the project to Dagster+."


async def list_schedules(project: str) -> Any:
    target = _project(project)

    async def work():
        try:
            found = await automations.found(target)
        except automations.Unavailable as e:
            raise ToolError(str(e)) from e
        return {"schedules": [_shown(a) for a in found], "note": _ONLY_WHILE_OPEN if found else "This project has no schedules or sensors."}

    return await _wait(_start("Looking at schedules", None, work()))


async def turn_schedule(project: str, name: str, on: bool) -> Any:
    target = _project(project)

    async def work():
        try:
            found = await automations.found(target)
            one = next((a for a in found if a["name"] == name), None)
            if one is None:
                raise ToolError(f"There is no schedule or sensor called '{name}'. There are: {', '.join(a['name'] for a in found) or 'none'}.")
            now = one["on"] if one["on"] == on else await automations.turn(target, one, on)
        except automations.Unavailable as e:
            raise ToolError(str(e)) from e
        return {**_shown({**one, "on": now}), **({"note": _ONLY_WHILE_OPEN} if now else {})}

    return await _wait(_start(f"Turning {name} {'on' if on else 'off'}", None, work()))


def run_error(log: str) -> str:
    """What went wrong, from a run that failed before it could keep a record: the messages, without the stack in between."""
    lines = re.sub(r"\x1b\[[0-9;]*m", "", log).splitlines()
    return _tail("\n".join(x for x in lines if x.strip() and not x.startswith("  ") and not x.startswith("Traceback"))[-4000:])


async def _problems(project_id: str, run_id: str) -> list[dict[str, Any]]:
    from ..api import runs as api
    bad, cursor = [], None
    for _ in range(20):  # what went wrong is mostly at the end, however long the log is
        logs = await api.get_run_logs(project_id, run_id, cursor, 1000)
        bad += [e for e in logs.events if (e.level or "") in ("ERROR", "CRITICAL", "WARNING") or e.outcome or "Failure" in e.type_name]
        if not logs.has_more or not logs.cursor or logs.cursor == cursor:
            break
        cursor = logs.cursor
    return [{"step": e.step_key, "message": _tail(e.message, 2000)} for e in bad[-15:]]


async def _was_stopped(project_id: str) -> bool:
    from ..api import runs as api
    try:
        last = (await api.query_runs(project_id, api.RunsQueryParams(limit=1))).runs
        return bool(last) and last[0].status == "CANCELED" and time.time() - (last[0].end_time or 0) < 60
    except Exception:  # noqa: BLE001 -- then it is reported as a failure, with its output
        return False


async def _last_failure(project_id: str) -> list[dict[str, Any]] | None:
    from ..api import runs as api
    try:
        last = (await api.query_runs(project_id, api.RunsQueryParams(limit=1))).runs
        # Older than this run: this one never got as far as being recorded.
        if last and last[0].status == "FAILURE" and time.time() - (last[0].end_time or 0) < 60:
            return await _problems(project_id, last[0].run_id)
    except Exception as e:  # noqa: BLE001 -- the command's own output still says something
        print(f"[mcp] couldn't read the failed run: {e}", flush=True)
    return None


async def list_runs(project: str, run_id: str | None = None, agent: str | None = None) -> Any:
    from ..api import runs as api
    target = _project(project, live=None)
    if agent:
        return await _agent_runs(target, agent)
    if run_id is None:
        r = await api.query_runs(target.id, api.RunsQueryParams(limit=10))
        return {"runs": [
            {k: v for k, v in {
                "run_id": x.run_id, "status": x.status, "started": _when(x.start_time), "seconds": _took(x), "for": getattr(x, "partition", None), "assets": getattr(x, "assets", None),
            }.items() if v} for x in r.runs
        ]}
    detail = await api.get_run_detail(target.id, run_id)
    return {
        "run_id": run_id, "status": detail.status, "started": _when(detail.start_time), "ended": _when(detail.end_time),
        "assets": detail.assets, "steps_succeeded": detail.steps_succeeded, "steps_failed": detail.steps_failed,
        "problems": await _problems(target.id, run_id),
    }


def _agent_in(target: Any, agent: str) -> tuple[Any, dict[str, Any], list[str]]:
    """An agent by any of its names, its settings, and the assets it saves."""
    agents = [c for c in target.components if str(c.component_type).endswith("AgenticPipelineComponent")]
    one = next((c for c in agents if agent.strip().lower() in {str(n).lower() for n in (c.id, c.label, (c.attributes or {}).get("asset_name_prefix")) if n}), None)
    if one is None:
        raise ToolError(f"There is no agent called '{agent}'. Agents: {', '.join(c.id for c in agents) or 'none'}.")
    a = one.attributes or {}
    return one, a, [f"{a.get('asset_name_prefix')}_{s}" for s in (a.get("outputs") or {}).get("assets") or [s.get("id") for s in a.get("steps") or []]]


async def _agent_runs(target: Any, agent: str) -> Any:
    """An agent's runs with what each one, and each of its steps, cost and took: enough to say why one stands out."""
    from ..api import agents as api, runs as all_runs
    if target.is_dagster_plus:
        raise ToolError("agent is for a project on this computer. Leave it out to see the runs, and give run_id for one of them.")
    one, a, makes = _agent_in(target, agent)
    past, runs = await asyncio.gather(api.history(target.id, api.Histories(agents={one.id: makes})), all_runs.query_runs(target.id, all_runs.RunsQueryParams(limit=50)))
    if not past["ready"]:
        raise ToolError("Dagster is still starting for this project. Try again in a minute.")
    known = {r.run_id: r for r in runs.runs}
    rated = ((await api.ratings(target.id))["ratings"].get(makes[0]) or {}) if makes else {}
    rows = [{**{k: v for k, v in {
        "run_id": r["run_id"], "did_its_job": (rated.get(r["run_id"]) or {}).get("good"), "what_was_wrong": (rated.get(r["run_id"]) or {}).get("note") or None, "ended": _when(r["at"]), "finished": r["ok"], "for": getattr(known.get(r["run_id"]), "partition", None),
        "seconds_whole_run": _took(known.get(r["run_id"])), "seconds_agent": r["seconds"], "cost_usd": r["cost"], "tokens": r["tokens"],
    }.items() if v is not None}, "steps": {s: {k: v for k, v in d.items() if v not in (None, [])} for s, d in r["steps"].items()}} for r in past["agents"][one.id]["runs"][:20]]
    return {"agent": one.id, "limits": a.get("policy") or "none", "runs": rows,
            "note": "A run that didn't finish has no cost here, though what it asked before it stopped was paid for. With run_id, list_runs says why it stopped. "
                    "seconds_whole_run includes starting up and the steps before the agent."}


async def agent_receipt(project: str, agent: str, run_id: str | None = None, good: bool | None = None, note: str = "") -> Any:
    from ..api import agents as api
    target = _project(project)
    one, a, makes = _agent_in(target, agent)
    if not makes:
        raise ToolError(f"'{one.id}' saves nothing, so it has no receipts.")
    if not run_id:
        past = await api.history(target.id, api.Histories(agents={one.id: makes}))
        if not past["ready"]:
            raise ToolError("Dagster is still starting for this project. Try again in a minute.")
        runs = past["agents"][one.id]["runs"]
        if not runs:
            raise ToolError(f"'{one.id}' hasn't run yet.")
        run_id = runs[0]["run_id"]
    tag = a.get("run_input_tag") or "agentic/input"
    found = await api._receipt(target, project_service._get_project_dir(target), run_id, makes, tag)
    if found is None:
        raise ToolError("Dagster is still starting for this project. Try again in a minute.")
    if good is not None:
        if not found["steps"]:
            raise ToolError("That run isn't one of this agent's.")
        await api.rate(target.id, api.Rating(run_id=run_id, asset=makes[0], good=good, note=note, version=found.get("version")))
        project_watcher.announce(target.id)
        found["rating"] = {"good": good, "note": note}
    return made_files.with_files({"agent": one.id, **{k: v for k, v in found.items() if k != "files" and v not in (None, [], "")}},
                                   made_files.of_run(target, project_service._get_project_dir(target), run_id))


async def agent_tests(project: str, agent: str, add: list[dict[str, Any]] | None = None, remove: list[str] | None = None, run: bool = False) -> Any:
    from ..api import agents as api
    from . import agent_evals as tests
    target = _project(project)
    one, a, _ = _agent_in(target, agent)
    folder = project_service._get_project_dir(target)
    there = tests.tests_of(target, folder, one.id)
    if add or remove:
        if missing := set(remove or []) - {t["id"] for t in there}:
            raise ToolError(f"There is no test {', '.join(sorted(missing))}. There are: {', '.join(t['id'] for t in there) or 'none'}.")
        try:
            await tests.save(target, folder, one.id, a, [t for t in there if t["id"] not in (remove or [])] + [{"text": t.get("text"), "expect": t.get("expect")} for t in add or []])
        except ValueError as e:
            raise ToolError(str(e)) from e
        project_watcher.announce(target.id)
        target = _project(project)

    async def shown() -> dict[str, Any]:
        now = await tests.state(_project(project), folder, one.id, a)
        rows = []
        for t in now["tests"]:
            r = now["results"].get(t["id"]) or {}
            rows.append({**t, "result": "not run yet" if not r else {True: "passed", False: "failed", None: "couldn't be checked"}[r["ok"]],
                         **{k: r[k] for k in ("error", "answer", "checks") if r.get(k)}})
        return {"agent": one.id, "tests": rows, **({"note": "The agent was changed after some of these ran. Run them again to know."} if now["changed"] else {}),
                **({"problem": now["problem"]} if now["problem"] else {}),
                **({} if now["ready"] else {"note": "Dagster is still starting for this project, so how they went isn't known yet. Ask again in a moment."})}

    if not run:
        return await shown()

    async def work():
        try:
            await (await tests.begin(target, folder, one.id, a, start=lambda settings, text: api.start_try(target.id, settings, text), llm=api._ask))
        except ValueError as e:
            raise ToolError(str(e)) from e
        return await shown()

    return await _wait(_start(f"Testing {one.id}", None, work()))


def _took(run: Any) -> float | None:
    return round(run.end_time - run.start_time, 1) if run and run.start_time and run.end_time else None


def _when(seconds: float | None) -> str | None:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(seconds)) if seconds else None


async def preview_data(project: str, asset: str, rows: int = 10, date: str | None = None, code_location: str | None = None,
                       pull_request: int | None = None) -> Any:
    from ..api.assets import preview_asset_data
    target = _project(project, live=None)
    if target.is_dagster_plus:
        if pull_request:
            if not code_location:
                raise ToolError("Say which code_location the pull request is for.")
            return await plus_live.result_in_copy(target, code_location, pull_request, asset, rows, date)
        return await plus_live.result(target, asset, rows, date)
    known = {a["asset"]: a for a in _assets(target)}
    if asset not in known:
        asset = next((k for k, a in known.items() if a.get("step") == asset), asset)
    if asset not in known:
        raise ToolError(f"There is no asset called '{asset}'. Assets: {', '.join(sorted(known)) or 'none'}.")

    async def work():
        # Read enough to count small tables properly, show only what was asked for.
        r = await preview_asset_data(target.id, asset, sample_limit=1000, partition=date)
        if not r.success:
            raise ToolError(f"'{asset}' can't be shown: {_tail(r.error) or 'it has no saved result yet. Run it first.'}")
        if r.value is not None:
            return {"asset": asset, **({"date": date} if date else {}), "returned": r.value}
        shown = (r.data or [])[: max(1, min(rows, 100))]
        most = max(300, 8000 // max(1, len(shown)))  # an agent's answer is one long text, and has to be read whole
        return {
            "asset": asset, **({"date": date} if date else {}), "columns": r.dtypes or r.columns, "row_count": r.row_count,
            "rows": [{k: v[:most] + "…" if isinstance(v, str) and len(v) > most else v for k, v in row.items()} for row in shown],
        }

    return await _wait(_start(f"Reading {asset}", target.id, work()))


async def make_test_data(project: str, file_name: str, columns: list[dict[str, Any]], rows: int = 100, replace: bool = False) -> Any:
    target = _project(project)
    if not re.fullmatch(r"[\w][\w .-]{0,80}\.(csv|json)", file_name) or ".." in file_name:
        raise ToolError("file_name must be a plain name ending in .csv or .json, for example orders.csv.")
    try:
        data = sample_data.make_rows(columns, rows)
    except (ValueError, TypeError) as e:
        raise ToolError(f"No file was written: {e}.") from e
    folder = project_service._get_project_dir(target).resolve() / "data"
    path = folder / file_name
    if path.exists() and not replace:
        raise ToolError(f"data/{file_name} already exists. Use another name, or pass replace: true if the user is happy to lose it.")
    folder.mkdir(exist_ok=True)

    def write():
        if file_name.endswith(".csv"):
            with path.open("w", encoding="utf-8", newline="") as f:
                w = csv.DictWriter(f, fieldnames=[c["name"] for c in columns])
                w.writeheader()
                w.writerows(data)
        else:
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

    await asyncio.to_thread(write)
    return {
        "file": f"data/{file_name}", "rows": len(data), "first_rows": data[:3],
        "use_as_file_path": "{{ project_root }}/data/" + file_name,
        "next": "Point a step at it by putting use_as_file_path in its file path setting, exactly as written.",
    }


# --- Know-how ---------------------------------------------------------------------------------------------------------

_GUIDES = {
    "playbooks": "which components go together for common builds (dashboards, chat bots, ingestion to a warehouse, approvals, AI)",
    "design-rules": "choosing components, AI model names, storage, deploying to Dagster+",
    "writing-yaml": "settings that take lists of steps or several shapes",
    "pitfalls": "mistakes that stop a project loading or break a run",
}
_LIBRARY_DOCS = "https://raw.githubusercontent.com/eric-thomas-dagster/dagster-community-components-cli/main"
_SKILL = "skills/dagster-community-components"
_guides: dict[str, str] = {}


def _sections(text: str) -> dict[str, str]:
    parts = re.split(r"(?m)^##+ (.+)$", text)
    return {parts[i].strip(): parts[i + 1].strip() for i in range(1, len(parts) - 1, 2) if parts[i + 1].strip()}


async def _library_text(path: str) -> str | None:
    """A page of the library's guidance or examples from GitHub, kept until Designer closes. None if there is no such page."""
    if path not in _guides:
        import httpx
        try:
            async with httpx.AsyncClient() as client:
                r = await client.get(f"{_LIBRARY_DOCS}/{path}", timeout=10.0)
            if r.status_code == 404:
                return None
            r.raise_for_status()
        except httpx.HTTPError as e:
            raise ToolError("That couldn't be fetched right now. Carry on with find_components and get_component.") from e
        _guides[path] = r.text
    return _guides[path]


async def read_guide(guide: str, section: str | None = None) -> Any:
    if guide not in _GUIDES:
        raise ToolError(f"There is no guide '{guide}'. Guides: {', '.join(_GUIDES)}.")
    text = await _library_text(f"{_SKILL}/reference/{guide}.md")
    if text is None:
        raise ToolError("That guide isn't there any more. Carry on with find_components and get_component.")
    if section is None and len(text) <= 12_000:
        return text
    sections = _sections(text)
    if section is None:
        return {"guide": guide, "sections": list(sections), "next": "Call read_guide again with one of these as section."}
    hit = next((k for k in sections if k.lower() == section.lower()), None) or next((k for k in sections if section.lower() in k.lower()), None)
    if hit is None:
        raise ToolError(f"There is no section '{section}'. Sections: {'; '.join(sections)}.")
    return f"## {hit}\n\n{sections[hit]}"


_EXAMPLE_ROW = re.compile(r"^\|\s*\*{0,2}\[(.+?)\]\((\w[\w./-]*?)(/README)?\.md\)\*{0,2}\s*\|(.*)$", re.M)


def _examples(index: str) -> list[dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for title, slug, folder, rest in _EXAMPLE_ROW.findall(index):
        about = " · ".join(x.strip() for x in rest.split("|") if x.strip())
        found.setdefault(slug, {"id": slug, "name": re.sub(r"[`*]", "", title), "description": about[:300], "path": f"{slug}{folder}.md"})
    return list(found.values())


async def find_examples(query: str) -> Any:
    hits = rank(_examples(await _library_text("examples/README.md") or ""), query)[:8]
    return {
        "examples": [{"example": e["id"], "title": e["name"], "about": e["description"]} for e in hits],
        "next": "Read one with get_example." if hits else "Nothing matched. Try fewer or different words, or carry on without.",
    }


async def get_example(example: str) -> Any:
    entry = next((e for e in _examples(await _library_text("examples/README.md") or "") if e["id"] == example), None)
    text = await _library_text(f"examples/{entry['path']}") if entry else None
    if text is None:
        raise ToolError(f"There is no example '{example}'. Use one from find_examples.")
    return _cut(text, 16_000)


# --- Connections ----------------------------------------------------------------------------------------------------------

async def _tool_servers(project) -> list[dict[str, Any]]:
    """What the project's agents can look things up with or act through, and what each can do."""
    types, folder = await agent_tools.server_types(), project_service._get_project_dir(project)
    servers = [c for c in project.components if agent_tools.is_server(c, types)]
    python = project_service._get_project_python_path(project) if servers else None
    said = await asyncio.gather(*(asyncio.wait_for(agent_tools.tools_of(project, c, python, folder), 40) for c in servers), return_exceptions=True)
    return [{"name": agent_tools.key_of(c), "step": c.id, **({"can": {t["name"]: (t.get("description") or "")[:160] for t in s["tools"][:30]}}
             if isinstance(s, dict) and s.get("tools") else {"note": "It didn't say what it can do. Its key may be missing."})} for c, s in zip(servers, said)]


async def list_connections(project: str) -> Any:
    from ..api import connections as api
    from .warehouse_recipe_service import read_env_file
    target = _project(project)
    found = [{k: v for k, v in {
        "connection": row["connection"], "step": row["step"], "component_id": row["catalog_id"], "used_by": row["used_by"],
        "still_to_fill_in": [k["name"] for k in row["keys"] if not k["filled_in"]], "can_test": row["can_test"],
    }.items() if v not in (None, [])} for row in await api._describe(target)]
    elsewhere, servers = await asyncio.gather(api.in_other_projects(target.id), _tool_servers(target))
    elsewhere = elsewhere["connections"]
    out = {
        "connections": found,
        "tools_for_agents": servers,
        "how_agents_use_tools": "In an agentic_pipeline, a look-up step (op tool_use_loop) and each specialist list them as mcp_servers: "
                                "[{\"server_resource_key\": \"<name>\"}]. An agent that states facts should look them up." if servers else None,
        "in_other_projects": [{"connection": c["connection"], "service": c["service"], "from_project": c["project"]} for c in elsewhere][:40],
        "saved_keys": sorted({*read_env_file(project_service._get_project_dir(target)), *(s["name"] for s in _secrets(target) if s["filled_in"])}),
        "keys_still_empty": [s["name"] for s in _secrets(target) if not s["filled_in"]],
        "next": "Point a step at a connection with its resource_key setting." if found else
                "No shared connections yet. copy_connection takes one from in_other_projects; otherwise add one with add_steps.",
    }
    return {k: v for k, v in out.items() if v or k == "connections"}


def _connection_step(project, connection: str) -> str:
    ours = [c for c in project.components if connections.is_connection(c)]
    found = next((c for c in ours if connections.key_of(c) == connection), None) or next((c for c in ours if c.id == connection), None)
    if found is None:
        raise ToolError(f"There is no connection '{connection}' in {project.name}. Connections: {', '.join(connections.key_of(c) for c in ours) or 'none'}.")
    return found.id


async def test_connection(project: str, connection: str) -> Any:
    from ..api import connections as api
    target = _project(project)
    await connections.learn_default_keys(target)
    return await _wait(_start(f"Testing {connection}", target.id, api.test_connection(target.id, _connection_step(target, connection))))


async def copy_connection(project: str, connection: str, from_project: str) -> Any:
    from ..api import connections as api
    target, source = _project(project), _project(from_project)
    if target.id == source.id:
        raise ToolError("That is the same project. Its connections can be used as they are.")
    await connections.learn_default_keys(source)
    step = _connection_step(source, connection)
    found = _step(source, step)
    key = connections.key_of(found)
    if key in await _connections_here(target):
        raise ToolError(f"{target.name} already has a connection called '{key}'. Use that one.")
    entry = await connections.catalog_entry(found)
    if entry and entry["id"] in await _unreleased(target):
        raise ToolError(f"{entry['id']} comes with the next update of the component library, so it can't be added yet.")

    async def work():
        await api.copy_connection(target.id, api.CopyRequest(from_project=source.id, step=step))
        return {"copied": key, "next": f"Point steps at it with resource_key '{key}'. Its keys came along."}

    return await _wait(_start(f"Copying {key}", target.id, _kept(target, f"Copied the connection {key}", work())))


async def look_up_values(project: str, what: str, connection: str | None = None, inside: str | None = None, search: str | None = None) -> Any:
    try:
        return await connections.look_up(_project(project), what, connection, inside, search)
    except connections.LookupProblem as e:
        raise ToolError(str(e)) from e


# --- Putting it somewhere ---------------------------------------------------------------------------------------------

async def save_to_github(project: str, message: str, repository: str | None = None, public: bool = False) -> Any:
    target = _project(project)
    _may_be_sent(target)

    async def work():
        sent = await send_to_github(target, message, repository, public)
        return {k: v for k, v in sent.items() if k != "commit"}

    return await _wait(_start("Saving to GitHub", target.id, work()))


def _may_be_sent(target) -> None:
    from . import promotion_config
    if not promotion_config.get_github_token():
        raise ToolError("Designer isn't signed in to GitHub. Ask the user to sign in under Settings, GitHub, then try again.")

    typed_in = [c.id for c in target.components if without_secrets(c.attributes) != c.attributes]
    if typed_in:
        raise ToolError(f"Nothing was sent: {', '.join(typed_in)} has a password or key typed straight into its settings, and it would go along. "
                        "Point that setting at an environment variable first, and ask the user to fill it in inside Designer.")


async def send_to_github(target, message: str, repository: str | None = None, public: bool = False, before=None, undo=()) -> dict[str, Any]:
    """Commit everything but the secrets and push it, to a new repository the first time. `before(repo)` runs once there is one, before
    the commit; the files in `undo` go back to how they were when GitHub doesn't take them."""
    from ..api import projects as api
    from . import promotion_config
    _may_be_sent(target)
    from git import Repo
    from git.exc import InvalidGitRepositoryError
    root = project_service._get_project_dir(target).resolve()
    try:
        repo = Repo(root)
        has_remote = any(r.name == "origin" for r in repo.remotes)
    except InvalidGitRepositoryError:
        has_remote = False
    made = None
    if not has_remote:
        name = re.sub(r"[^A-Za-z0-9._-]+", "-", repository or target.name).strip("-.").lower()
        made = await api.project_git_create_remote(target.id, api.GitCreateRemoteRequest(repo_name=name, private=not public))
        if not made.created:
            # Its name is taken by something else of theirs. Pushing there could mix two projects up.
            Repo(root).delete_remote("origin")
            raise ToolError(f"There is already a repository called '{name}' on GitHub. Pass another name as repository.")
    repo = Repo(root)
    ignored = root / ".gitignore"
    rules = ignored.read_text(encoding="utf-8").splitlines() if ignored.exists() else []
    missing = [r for r in (".env", ".venv", ".designer_dagster_home") if not repo.ignored(str(root / r)) and r not in rules]
    if missing:
        ignored.write_text("\n".join([*rules, *missing]) + "\n", encoding="utf-8")
    tracked = set(repo.git.ls_files().splitlines())
    if ".env" in tracked:
        raise ToolError("This project's .env file, which holds its secrets, is part of its history, so nothing was sent. "
                        "The user needs to take it out of git first.")
    was = {root / f: (root / f).read_bytes() if (root / f).exists() else None for f in undo}
    old = repo.head.commit if repo.head.is_valid() else None

    def put_back():
        for f, content in was.items():
            f.unlink(missing_ok=True) if content is None else f.write_bytes(content)

    if before:
        try:
            await before(repo)
        except BaseException:
            put_back()
            raise
    if (root / ".github/workflows/dagster-plus-deploy.yml").exists():  # GitHub publishes what is sent
        from .github_publish import pack_again
        pack_again(root)
    repo.git.add(A=True)
    if repo.is_dirty() or not repo.head.is_valid():
        repo.index.commit(message)
    branch = repo.active_branch.name
    token = promotion_config.get_github_token()
    origin = repo.remote("origin")
    url = origin.url
    in_url = url.startswith("https://github.com/")
    try:
        # The token goes in for the push only: left in the address it would sit in .git/config in the clear.
        if in_url:
            origin.set_url(url.replace("https://", f"https://x-access-token:{token}@", 1))
        await asyncio.to_thread(lambda: origin.push(f"{branch}:{branch}", set_upstream=True).raise_if_error())
    except Exception as e:
        if was:
            # Kept, the commit would make every later save fail for the same reason.
            if old is not None:
                repo.git.reset("--soft", old.hexsha)
            put_back()
            repo.git.add(A=True)
        raise ToolError(f"GitHub didn't take it: {_tail(str(e).replace(token, '***'), 1500)}") from None
    finally:
        if in_url:
            origin.set_url(url)
    return {"saved": True, "repository": made.html_url if made else re.sub(r"\.git$", "", re.sub(r"//[^/@]+@", "//", url)),
            "branch": branch, "new_repository": bool(made), "private": not public if made else None, "commit": repo.head.commit.hexsha}


async def _where_to_deploy(root: Path, account: dict[str, Any]) -> str:
    """Where it went last time, or the only deployment there is. Otherwise the user has to say."""
    from .dagster_plus_client import DEPLOYMENTS_QUERY, DagsterPlusError, query
    from .github_publish import last_published
    try:
        data = await query(account["organization"], "", account["token"], DEPLOYMENTS_QUERY, region=account["region"])
    except DagsterPlusError as e:
        raise ToolError(f"Dagster+ didn't answer: {str(e).replace(account['token'], '***')}") from None
    names = [d["deploymentName"] for d in data.get("fullDeployments") or [] if d.get("deploymentName")]
    last = last_published(root, account["organization"])
    if last in names or len(names) == 1:
        return last if last in names else names[0]
    raise ToolError(f"Ask the user which deployment it should go to, then pass it as deployment. There are: {', '.join(names) or 'none'}.")


async def deploy_to_dagster_plus(project: str, deployment: str | None = None, code_location: str | None = None, replace: bool = False,
                                 send_keys: bool = False) -> Any:
    from . import plus_keys
    from ..api.dagster_plus_auth import signed_in_account
    from .dagster_plus_client import REPOSITORIES_QUERY, DagsterPlusError, query
    target = _project(project)
    account = signed_in_account()
    if not account:
        raise ToolError("Designer isn't signed in to Dagster+. Ask the user to sign in under Settings, Dagster+, then try again.")
    named = re.sub(r"[^A-Za-z0-9_-]+", "-", target.name).strip("-").lower()
    location = code_location or named
    token = account["token"]
    deployment = deployment or await _where_to_deploy(project_service._get_project_dir(target), account)
    try:
        found = await query(account["organization"], deployment, token, REPOSITORIES_QUERY, region=account["region"])
    except DagsterPlusError as e:
        raise ToolError(f"Dagster+ didn't answer for the deployment '{deployment}': {str(e).replace(token, '***')}") from None
    there = {(n.get("location") or {}).get("name") for n in ((found.get("repositoriesOrError") or {}).get("nodes") or [])}
    if location in there and not replace:
        raise ToolError(f"'{deployment}' already has a code location called '{location}'. If it is this same project, pass replace: true to "
                        "update it. If not, pass another code_location.")

    def about(keys: dict[str, Any]) -> dict[str, Any]:
        names = keys.get("still_needed")
        return {"keys_sent": keys.get("sent") or None, "set_in_dagster_plus": names or None, "keys_problem": keys.get("problem"),
                "next": "The user still has to add these environment variables in Dagster+, or let you deploy again with send_keys." if names else None}

    async def through_github():
        from . import github_publish
        try:
            sent = await github_publish.publish(target, account["organization"], account["region"], token, deployment, location, replace=replace, send_keys=send_keys)
        except github_publish.PublishError as e:
            raise ToolError(f"Nothing was deployed: {e}") from None
        for _ in range(90):
            now = await github_publish.progress(sent["repository"], sent["commit"])
            if now["state"] in ("done", "failed"):
                break
            await asyncio.sleep(10)
        keys = sent.pop("keys")
        if now["state"] == "failed":
            raise ToolError(f"It was saved to GitHub, but the deploy there failed. What went wrong is at {now['url']}.")
        out = {"deployed": now["state"] == "done", **sent, "details": now["url"], **about(keys)}
        return {k: v for k, v in out.items() if v is not None}

    async def work():
        try:
            r = await project_service.publish_local_project_serverless(target.id, account["organization"], token, deployment, location)
        except Exception as e:  # noqa: BLE001
            raise ToolError(f"The deploy failed: {_tail(str(e).replace(token, '***'), 3000)}") from None
        keys = await plus_keys.send(target, account["organization"], account["region"], token, deployment, location, wanted=send_keys)
        out = {"deployed": True, "organization": account["organization"], "deployment": deployment, "code_location": r["location_name"], **about(keys)}
        return {k: v for k, v in out.items() if v}

    from .github_publish import can_deploy_from_here
    return await _wait(_start("Deploying to Dagster+", target.id, work() if can_deploy_from_here() else through_github()))


async def suggest_change(project: str, code_location: str, add: list[dict[str, Any]] | None = None, update: list[dict[str, Any]] | None = None,
                         remove: list[str] | None = None, why: str = "", pull_request: int | None = None) -> Any:
    return await plus_live.suggest(_project(project, live=True), code_location, add or [], update or [], remove or [], why, pull_request)


async def check_change(project: str, code_location: str, pull_request: int) -> Any:
    target = _project(project, live=True)
    return await _wait(_start(f"Building the branch deployment of pull request {pull_request}", target.id, plus_live.check(target, code_location, pull_request)))


async def try_change(project: str, code_location: str, pull_request: int, assets: list[str] | None = None, date: str | None = None) -> Any:
    target = _project(project, live=True)
    return await _wait(_start(f"Trying pull request {pull_request} in its own copy", target.id, plus_live.try_out(target, code_location, pull_request, assets, date)))


# --- The list -------------------------------------------------------------------------------------------------------------

_PROJECT = {"type": "string", "description": "The project's name or id"}
_STEP = {"type": "string", "description": "The step's name, as get_project shows it"}

TOOLS = [
    Tool("list_projects", "List projects", "The user's projects, most recently changed first.", list_projects, read_only=True),
    Tool("create_project", "Create a project", "Make a new, empty project and set it up. Takes about 15 to 60 seconds.", create_project,
         {"name": {"type": "string", "description": "What to call it, in plain words"},
          "description": {"type": "string", "description": "One line about what it is for"}}, ("name",)),
    Tool("get_project", "Look at a project", "Its steps with their settings, the assets they make, what reads what, and which environment variables "
         "are still empty. For a project that is live on Dagster+: its code locations, or one of them in full.", get_project,
         {"project": _PROJECT, "code_location": {"type": "string", "description": "Only for a project that is live on Dagster+"}}, ("project",), read_only=True),
    Tool("find_components", "Find components", "Search the library of ready-made steps: read files, databases and apps; clean, join and total "
         "data; use AI models; check data; save it; send messages; run on a schedule.", find_components,
         {"query": {"type": "string", "description": "What the step should do, for example 'read csv file', 'salesforce', 'remove duplicates'"},
          "category": {"type": "string", "description": "Only this category, for example source, ingestion, transformation, ai, sink, check, sensor, jobs"},
          "limit": {"type": "integer", "description": "How many to return (default 12)"}}, ("query",), read_only=True),
    Tool("get_component", "Read a component's settings", "The settings a component takes, which are required, notes and an example. Read this "
         "before adding one.", get_component,
         {"component_id": {"type": "string", "description": "From find_components"},
          "everything": {"type": "boolean", "description": "Also describe the settings nearly all components share (partitions, retries, owners)"},
          "kind": {"type": "string", "description": "For a component with several kinds of step, such as agentic_pipeline: only the settings of this kind"}}, ("component_id",), read_only=True),
    Tool("add_steps", "Add steps", "Add one or more steps to a project, all in one go. They are checked together; if the project would stop "
         "loading, nothing is added and you get the reason. A step reads another by that one's asset name.", add_steps,
         {"project": _PROJECT, "steps": {"type": "array", "description": "The steps, in order", "items": {
             "type": "object",
             "properties": {
                 "component_id": {"type": "string", "description": "From find_components"},
                 "name": {"type": "string", "description": "A short name for the step and the table it makes, for example clean_orders"},
                 "settings": {"type": "object", "description": "Settings by name, exactly as get_component lists them"}},
             "required": ["component_id", "name", "settings"]}}}, ("project", "steps")),
    Tool("update_step", "Change a step", "Change some of a step's settings; the rest stay. Put back if the project would stop loading.", update_step,
         {"project": _PROJECT, "step": _STEP, "settings": {"type": "object", "description": "Only the settings to change"}},
         ("project", "step", "settings"), destructive=True),
    Tool("remove_step", "Remove a step", "Take a step out of a project. Schedules and checks that named it are tidied up too.", remove_step,
         {"project": _PROJECT, "step": _STEP}, ("project", "step"), destructive=True),
    Tool("check_project", "Check a project", "Whether the whole project loads, and what is wrong if not. add_steps and update_step already do "
         "this.", check_project, {"project": _PROJECT}, ("project",), read_only=True),
    Tool("list_changes", "List changes", "What was changed in a project through this connection, newest first. With change_id: what is different now "
         "from just before that change.", list_changes,
         {"project": _PROJECT, "change_id": {"type": "string", "description": "From this tool's list"}}, ("project",), read_only=True),
    Tool("undo_change", "Undo a change", "Put a project's steps back as they were just before a change, which also undoes the ones after it. "
         "Can itself be undone. Data and keys aren't touched.", undo_change,
         {"project": _PROJECT, "change_id": {"type": "string", "description": "From list_changes. Leave out for the latest"},
          "include_other_changes": {"type": "boolean", "description": "Also lose what was changed in Designer since. Only if the user agreed"}},
         ("project",), destructive=True),
    Tool("test_project", "Test safely", "Try a project on sample rows. Steps that only work on rows really run; steps that read from, write to or "
         "message something outside get your sample rows, or their saved ones, instead. The others have no network, keys or real storage. If rows are needed "
         "you are told for which steps.", test_project,
         {"project": _PROJECT, "assets": {"type": "array", "items": {"type": "string"}, "description": "Test only these and what comes before them"},
          "samples": {"type": "object", "description": "By asset name: {\"columns\": [...], \"rows\": 20} with columns as in make_test_data, or a list of "
                      "rows, or text. Rows given here are used even for a step that could run"}}, ("project",), read_only=True),
    Tool("try_agent", "Try an agent", "Run one agent (an agentic_pipeline step) on an example and see what each of its steps answered, which way it chose, "
         "the tools it used and what it cost. It really asks the AI model and uses the agent's tools, but saves nothing in the project and posts "
         "nothing. test_project can't do this.", try_agent,
         {"project": _PROJECT, "step": _STEP, "text": {"type": "string", "description": "An example of what goes in, such as a customer's message. Leave out "
                                                       "to use what the agent reads by itself"}}, ("project", "step"), destructive=True),
    Tool("run_project", "Run", "Run the whole project, or just some assets and anything they need that has never run. This does the real thing: "
         "steps that write to a database or send messages will do so. Steps split by date (partition_type) need first_date, and last_date for "
         "several days: that is also how to fill in days gone by, or do them again.", run_project,
         {"project": _PROJECT, "assets": {"type": "array", "items": {"type": "string"}, "description": "Leave out to run everything"},
          "first_date": {"type": "string", "description": "2026-12-01, for steps split by date"}, "last_date": {"type": "string", "description": "The same as first_date if left out"}},
         ("project",), destructive=True),
    Tool("list_runs", "Look at runs", "The last 10 runs, or one run with what went wrong in it. For an AI agent, give agent: what every run and every step cost and took, "
         "so you can say why one was slow, expensive or stopped.", list_runs,
         {"project": _PROJECT, "run_id": {"type": "string", "description": "Show this run in detail"}, "agent": {"type": "string", "description": "An agent's name: its past runs"}}, ("project",), read_only=True),
    Tool("agent_receipt", "Read an agent's receipt", "What one run of an agent was given, did, looked up in the project's knowledge, answered and cost. "
         "To rate it for the user, give good: whether it did its job, in the user's opinion. Never rate one by yourself.", agent_receipt,
         {"project": _PROJECT, "agent": {"type": "string", "description": "The agent's name"}, "run_id": {"type": "string", "description": "Leave out for its last run"},
          "good": {"type": "boolean", "description": "The user's opinion. Leave out to only read"}, "note": {"type": "string", "description": "What was wrong, in the user's words"}}, ("project", "agent")),
    Tool("agent_tests", "Test an agent", "An agent's tests: examples of what it gets and what a good answer does, with how each went. Add a few after making an agent, "
         "and run them after changing it. Running asks the AI model for each test, and none of its answers are saved as results. "
         "Tools that change something are left out, unless the project's component library is too old for that.", agent_tests,
         {"project": _PROJECT, "agent": {"type": "string", "description": "The agent's name"},
          "add": {"type": "array", "items": {"type": "object"}, "description": "[{\"text\": what it is given, \"expect\": [\"Says that it can be returned\", ...]}]. Each expect is a short "
                                                                              "sentence that is true of a good answer. Words in \"quotes\" have to be in it exactly"},
          "remove": {"type": "array", "items": {"type": "string"}, "description": "Ids of tests to delete"}, "run": {"type": "boolean", "description": "Run them all now"}},
         ("project", "agent"), destructive=True),
    Tool("stop_run", "Stop a run", "Stop a run that is still going.", stop_run,
         {"project": _PROJECT, "run_id": {"type": "string", "description": "From list_runs"}}, ("project", "run_id"), destructive=True),
    Tool("list_schedules", "List schedules", "The project's schedules and sensors, whether each is on, and when it next goes off. Starts Dagster on "
         "this computer if it isn't running, so it can take a minute.", list_schedules, {"project": _PROJECT}, ("project",), read_only=True),
    Tool("turn_schedule", "Turn a schedule on or off", "Switch a schedule or sensor on or off on this computer. On means the project runs by itself "
         "and does the real thing, so only when the user asked for that.", turn_schedule,
         {"project": _PROJECT, "name": {"type": "string", "description": "From list_schedules"}, "on": {"type": "boolean"}},
         ("project", "name", "on"), destructive=True),
    Tool("preview_data", "Preview data", "The columns, row count and first rows of an asset. For one that is live on Dagster+: what its last run there left, such as an agent step's answer and why, and which dates it has. To answer for a week, call it once for each date.", preview_data,
         {"project": _PROJECT, "asset": {"type": "string", "description": "The asset's name"},
          "rows": {"type": "integer", "description": "How many rows to show (default 10, at most 100)"},
          "date": {"type": "string", "description": "For a step split by date: which day, such as 2026-12-01. The newest one if left out"},
          "pull_request": {"type": "integer", "description": "Look in the copy of this suggested change instead of the live one"},
          "code_location": {"type": "string", "description": "Which one the pull request is for"}}, ("project", "asset"), read_only=True),
    Tool("list_connections", "List connections", "The accounts and databases this project is connected to, the tools its agents can use and what each can do, which steps use each, which keys are "
         "saved or still empty (names only), and connections in the user's other projects. Look here before adding another.", list_connections, {"project": _PROJECT}, ("project",), read_only=True),
    Tool("test_connection", "Test a connection", "Sign in with a connection and see whether it works. Only for those list_connections marks "
         "can_test.", test_connection,
         {"project": _PROJECT, "connection": {"type": "string", "description": "From list_connections"}}, ("project", "connection"), read_only=True, open_world=True),
    Tool("copy_connection", "Copy a connection", "Set up a connection the user already has in another project, with its keys. The keys stay on "
         "this computer and aren't shown.", copy_connection,
         {"project": {"type": "string", "description": "The project to add it to, by name or id"},
          "connection": {"type": "string", "description": "From list_connections, under in_other_projects"},
          "from_project": {"type": "string", "description": "The project that has it, by name or id"}}, ("project", "connection", "from_project")),
    Tool("look_up_values", "Look up real values", "The real names and ids behind a connection, for a step's settings: "
         + "; ".join(f"{k}: {v}" for k, v in connections.KINDS.items()) + ".", look_up_values,
         {"project": _PROJECT, "what": {"type": "string", "enum": list(connections.KINDS)},
          "connection": {"type": "string", "description": "From list_connections, or an environment variable's name. Leave out if there is only one that fits"},
          "inside": {"type": "string", "description": "columns: the table. tables: only this schema. airtable_tables: the base's id"},
          "search": {"type": "string", "description": "Only names containing this"}}, ("project", "what"), read_only=True, open_world=True),
    Tool("make_test_data", "Make test data", "Write a file of made-up rows into the project's data folder, to try a pipeline without real "
         "data. The same columns always give the same rows.", make_test_data,
         {"project": _PROJECT, "file_name": {"type": "string", "description": "Ends in .csv or .json, for example orders.csv"},
          "columns": {"type": "array", "description": "The columns, in order", "items": {
              "type": "object",
              "properties": {
                  "name": {"type": "string"},
                  "kind": {"type": "string", "enum": list(sample_data.KINDS)},
                  "min": {"type": "number", "description": "For id, integer and number"},
                  "max": {"type": "number", "description": "For integer and number"},
                  "start": {"type": "string", "description": "First day, for date and datetime (YYYY-MM-DD)"},
                  "end": {"type": "string", "description": "Last day, for date and datetime"},
                  "values": {"type": "array", "description": "What a choice picks from"},
                  "blank_percent": {"type": "number", "description": "How many of the values to leave empty, 0 to 100"}},
              "required": ["name", "kind"]}},
          "rows": {"type": "integer", "description": "How many rows (default 100, at most 10,000)"},
          "replace": {"type": "boolean", "description": "Overwrite a file of that name"}}, ("project", "file_name", "columns")),
    Tool("read_guide", "Read a guide", "How to build well with this library: " + "; ".join(f"{k}: {v}" for k, v in _GUIDES.items()) + ". A long "
         "guide gives its list of sections first.", read_guide,
         {"guide": {"type": "string", "enum": list(_GUIDES)}, "section": {"type": "string", "description": "Just this section"}}, ("guide",), read_only=True),
    Tool("find_examples", "Find examples", "Search about 400 complete, tested example pipelines. Starting from one close to the request beats "
         "starting from nothing.", find_examples,
         {"query": {"type": "string", "description": "What the pipeline does, for example 'support tickets slack'"}}, ("query",), read_only=True),
    Tool("get_example", "Read an example", "One example in full: its steps, setup and expected result.", get_example,
         {"example": {"type": "string", "description": "From find_examples"}}, ("example",), read_only=True),
    Tool("save_to_github", "Save to GitHub", "Commit the project and send it to GitHub, making a private repository the first time. Secrets stay "
         "behind. Only when the user asked for it.", save_to_github,
         {"project": _PROJECT, "message": {"type": "string", "description": "What changed, in one line"},
          "repository": {"type": "string", "description": "Name for a new repository (default: the project's name)"},
          "public": {"type": "boolean", "description": "Let anyone see a new repository. Only if the user said so"}},
         ("project", "message"), destructive=True, open_world=True),
    Tool("deploy_to_dagster_plus", "Deploy to Dagster+", "Put the project on Dagster+ Serverless, in the organization Designer is signed in to. "
         "On Windows it goes through a private GitHub repository, which deploys it from then on at every save. Only when the user asked for it. Steps that read files from this computer won't find them there.", deploy_to_dagster_plus,
         {"project": _PROJECT, "deployment": {"type": "string", "description": "Which deployment (default: where it went last time, or the only one there is)"},
          "code_location": {"type": "string", "description": "What to call it there (default: the project's name)"},
          "replace": {"type": "boolean", "description": "Update a code location of that name"},
          "send_keys": {"type": "boolean", "description": "Also put the project's keys and passwords in Dagster+. You never see them. Only if the user said so"}},
         ("project",), destructive=True, open_world=True),
    Tool("suggest_change", "Change what is live on Dagster+", "Add, change or remove steps of a code location in a project that is live on Dagster+. "
         "Opens a pull request on its GitHub repository; the live one stays as it is until the user merges that. Then call check_change. To fix a "
         "change that failed, call this again with its pull_request number.", suggest_change,
         {"project": _PROJECT, "code_location": {"type": "string", "description": "Which one, as get_project shows it"},
          "add": {"type": "array", "description": "New steps, as in add_steps", "items": {"type": "object", "properties": {
              "component_id": {"type": "string"}, "name": {"type": "string"}, "settings": {"type": "object"}}, "required": ["component_id", "settings"]}},
          "update": {"type": "array", "description": "Steps to change. Only the settings given change", "items": {"type": "object", "properties": {
              "step": {"type": "string"}, "settings": {"type": "object"}}, "required": ["step", "settings"]}},
          "remove": {"type": "array", "items": {"type": "string"}, "description": "Steps to take out"},
          "why": {"type": "string", "description": "What this is for, in a sentence or two, for whoever reviews it"},
          "pull_request": {"type": "integer", "description": "Add to this open pull request instead of starting one"}},
         ("project", "code_location"), open_world=True),
    Tool("check_change", "Check a suggested change", "Wait for a pull request's branch deployment (a full copy of the code location with the change in "
         "it, to try on Dagster+): whether it runs, what is wrong if not, and where to open it. Takes 5 to 10 minutes.", check_change,
         {"project": _PROJECT, "code_location": {"type": "string"}, "pull_request": {"type": "integer"}},
         ("project", "code_location", "pull_request"), read_only=True, open_world=True),
    Tool("try_change", "Try a suggested change", "Run a pull request's branch deployment on Dagster+ and see what came out, before it goes live. The live one "
         "isn't touched, but this is a real run: AI models cost money, and steps that send messages or write to a database will do so, so ask first if the "
         "copy has any. What the assets read is run too when the copy has no result for it yet.", try_change,
         {"project": _PROJECT, "code_location": {"type": "string"}, "pull_request": {"type": "integer"},
          "assets": {"type": "array", "items": {"type": "string"}, "description": "Leave out to run everything"},
          "date": {"type": "string", "description": "For steps split by date: which day, such as 2026-12-01"}},
         ("project", "code_location", "pull_request"), destructive=True, open_world=True),
    Tool("bring_claude_tasks", "Bring over Claude tasks", "Hand the user's scheduled Claude tasks (routines) to Designer, where they look each one over and "
         "make it an agent. Give the whole prompt, unchanged. This adds nothing to a project, and doesn't touch the task in Claude.", bring_claude_tasks,
         {"tasks": {"type": "array", "items": {"type": "object", "required": ["name", "prompt"], "properties": {
             "name": {"type": "string"}, "description": {"type": "string"}, "prompt": {"type": "string", "description": "The whole prompt, word for word"},
             "schedule": {"type": "string", "description": "Its cron expression, five fields"},
             "time_zone": {"type": "string", "description": "The time zone of that schedule, such as America/New_York. Cloud tasks are in UTC, which is what leaving it out means"},
             "connectors": {"type": "array", "items": {"type": "string"}, "description": "The connectors it uses, such as Gmail"}}}}}, ("tasks",)),
    Tool("check_job", "Wait for a job", "Wait for something that was still working, and get its result.", check_job,
         {"job_id": {"type": "string"}}, ("job_id",), read_only=True),
]

server = McpServer("dagster-designer", "Dagster Designer", "1.1.0", INSTRUCTIONS, TOOLS)
