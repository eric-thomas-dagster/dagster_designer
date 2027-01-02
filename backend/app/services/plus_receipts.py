"""Setting up receipts and ratings in a deployment, with parts of the component library and nothing else: the receipt store with its own sensor,
`receipts` on the agent, the same store for the knowledge servers, and an asset that keeps a rating. It all goes in one pull request."""
import asyncio
import re
from typing import Any

from . import plus_change
from .plus_ratings import TOOL

DATABASE = "RECEIPTS_DATABASE_URL"
_DATABASES = re.compile(r"RECEIPTS?_(.*_)?(URL|URI|DSN)$")
# What a store needs to reach a Postgres.
_DRIVER = ["sqlalchemy", "psycopg2-binary"]
_SENSOR = "_usage_sensor"  # the store's own, named after its resource
_SERVERS = ("KnowledgeSearchServerComponent", "HybridKnowledgeSearchServerComponent")
# What a store calls it, and what a knowledge server calls it.
_SAME = {"sql_url_env_var": "receipts_sql_url_env_var", "sql_connection": "receipts_sql_connection", "sql_schema": "receipts_sql_schema", "sql_table_prefix": "receipts_sql_table_prefix"}
_HAS = """query ReceiptsSetUp { repositoriesOrError { ... on RepositoryConnection { nodes { location { name } sensors { name sensorState { status } } } } } }"""
_USES = "query AgentResources($keys: [AssetKeyInput!]) { assetNodes(assetKeys: $keys) { requiredResources { resourceKey } } }"


async def state(project: Any, location: str, assets: list[str]) -> dict[str, Any]:
    """`sensor`: the store's own, {name, on}. `receipts`: this agent writes them. `rates`: there is an asset that keeps a rating."""
    from .plus_ratings import tool
    # At the same time: in a big deployment each of them takes a few seconds.
    has, used, keeps = await asyncio.gather(plus_change._ask(project, _HAS), plus_change._ask(project, _USES, None, {"keys": [{"path": a.split("/")} for a in assets]}), tool(project, location))
    nodes = (has.get("repositoriesOrError") or {}).get("nodes") or []
    sensors = [s for n in nodes if (n.get("location") or {}).get("name") == location for s in n.get("sensors") or [] if s["name"].endswith(_SENSOR)]
    uses = {r["resourceKey"] for n in used.get("assetNodes") or [] for r in n.get("requiredResources") or []}
    mine = next((s for s in sensors if s["name"].removesuffix(_SENSOR) in uses), next(iter(sensors), None))
    return {"sensor": {"name": mine["name"], "on": (mine.get("sensorState") or {}).get("status") == "RUNNING"} if mine else None,
            "receipts": bool(mine and mine["name"].removesuffix(_SENSOR) in uses), "rates": keeps is not None}


def _kind(doc: Any) -> str:
    return str(doc.get("type") or "").split(".")[-1] if isinstance(doc, dict) else ""


def _a(doc: Any) -> dict[str, Any]:
    a = doc.get("attributes") if isinstance(doc, dict) else None
    return a if isinstance(a, dict) else {}


def _set(text: str, is_it: Any, change: Any) -> str:
    """The file with one of its steps changed, and everything else in it as it was. `change`: its settings before → after."""
    from .agent_change import _parts, _same_end
    from .yaml_patch import patched
    out, done = [], False
    for piece, doc in _parts(text):
        if not done and isinstance(doc, dict) and is_it(doc):
            done, after = True, change(_a(doc))
            if after != _a(doc):
                piece = _same_end(piece, patched(piece, {**doc, "attributes": after}))
        out.append(piece)
    new = "".join(out)
    return new.replace("\n", "\r\n") if "\r\n" in text else new


def _is_base(doc: Any, name: str) -> bool:
    return _kind(doc) == "ContextEngineeringPipelineComponent" and _a(doc).get("asset_name") == name


def _learning(receipts: Any, store: str) -> dict[str, Any]:
    """The same as a knowledge base made here gets (LEARN in agentLookups.ts). What somebody set stays."""
    now = receipts if isinstance(receipts, dict) else {}
    return {**now, "resource_key": now.get("resource_key") or store, "window_days": now.get("window_days") or 30,
            "quarantine": now.get("quarantine") or {"mean_outcome_below": -0.3, "mode": "flag"}}


def together(files: dict[str, str], agent: str | None = None, knowledge: str | None = None, there: str | None = None, prefix: str = "") -> tuple[dict[str, str], dict[str, tuple[str, dict[str, Any]]], list[str]]:
    """(files that change, steps to add as {folder: (component, settings)}, what it does in words). `agent`: what it needs to be rated.
    `knowledge`: has this knowledge base learn from ratings. Neither: only turns the store's sensor on.
    `there`: a variable of the deployment that has the address of a receipts database. Another project may use it too, so the tables here start with `prefix`."""
    from .agent_change import _parts, _strings
    docs = [(path, d) for path, text in files.items() for _, d in _parts(text) if isinstance(d, dict)]
    now, add, says = dict(files), {}, []

    def edit(path: str, is_it: Any, change: Any, why: str) -> None:
        new = _set(now[path], is_it, change)
        if new != now[path]:
            now[path] = new
            says.append(why)

    stores = [(p, d) for p, d in docs if _kind(d) == "ContextReceiptStoreComponent"]
    database = {"backend": "sql", "sql_url_env_var": there or DATABASE, **({"sql_table_prefix": prefix} if there and prefix else {})}
    where = (f"It uses the database in {there}, which Dagster+ has already" + (f", with tables of its own that start with {prefix}." if prefix else ".") if there
             else f"Before you merge, set {DATABASE} on Dagster+ to the address of a database, such as Postgres.")
    kept = next(((p, d) for p, d in stores if str(_a(d).get("backend") or "sqlite").lower() != "sqlite"), None)
    if kept is None and agent is None and knowledge is None and not stores:
        raise plus_change.ChangeError("This repository has no receipt store yet. Open one of its agents and choose “Set up ratings”.")
    path, doc = kept or (stores[0] if stores else (None, None))
    if doc is None:
        settings = {"resource_key": "context_receipts", **database, "usage_sensor_enabled": True}
        add["context_receipts"] = ("context_receipt_store", settings)
        says.append(f"Adds a receipt store. {where}")
    else:
        key = _a(doc).get("resource_key")
        settings = {**_a(doc), "usage_sensor_enabled": True}
        why = "Turns on the receipt store's own sensor, which says on each asset how it is used and rated. It starts no runs."
        if kept is None:
            # A file is gone when a run on Dagster+ ends.
            settings = {k: v for k, v in settings.items() if k != "database_path"} | database
            why = f"Keeps receipts in a database instead of a file, which Dagster+ throws away after each run. {where} {why}"
        edit(path, lambda d: _kind(d) == "ContextReceiptStoreComponent" and _a(d).get("resource_key") == key, lambda _: settings, why)
    if agent is None and knowledge is None:
        return {p: t for p, t in now.items() if t != files[p]}, add, says

    store = str(settings.get("resource_key") or "context_receipts")
    uses: set[str] = set()
    if knowledge is not None:
        base = next((d for _, d in docs if _is_base(d, knowledge)), None)
        if base is None:
            raise plus_change.ChangeError(f"{knowledge} isn't made by a knowledge base step of this repository, so it can't be changed from here.")
        if _a(base).get("execution_mode") == "sql":
            raise plus_change.ChangeError(f"{knowledge} is built inside a warehouse. Open it in its project, and say there where the ratings are kept.")
        for p, d in docs:
            if _is_base(d, knowledge):
                edit(p, lambda d: _is_base(d, knowledge), lambda a: {**a, "receipts": _learning(a.get("receipts"), store)},
                     f"Has {knowledge} read the ratings each time it is built. Agents no longer get passages that keep being rated badly. Nothing is deleted.")
    for p, d in docs:
        if _kind(d) == "AgenticPipelineComponent" and _a(d).get("asset_name_prefix") == agent:
            uses = _strings(_a(d))
            edit(p, lambda d: _kind(d) == "AgenticPipelineComponent" and _a(d).get("asset_name_prefix") == agent,
                 lambda a: a if (a.get("receipts") or {}).get("resource_key") else {**a, "receipts": {"resource_key": store}}, "Has the agent write a receipt for each run.")
        elif _a(d).get("asset_name") == agent:
            uses = _strings(_a(d))
    servers = [(p, d) for p, d in docs if _kind(d) in _SERVERS and _a(d).get("mcp_server_resource_key") and (_a(d).get("knowledge_base") == knowledge if knowledge else not uses or _a(d)["mcp_server_resource_key"] in uses)]
    can = settings.get("sql_url_env_var") or settings.get("sql_connection")
    for p, d in servers if can else []:
        name = _a(d)["mcp_server_resource_key"]
        if not any(_a(d).get(k) for k in ("receipts_sql_url_env_var", "receipts_sql_connection")):
            edit(p, lambda d, name=name: _kind(d) in _SERVERS and _a(d).get("mcp_server_resource_key") == name,
                 lambda a: {k: v for k, v in a.items() if k != "receipts_db_path"} | {_SAME[k]: settings[k] for k in _SAME if settings.get(k)}, f"Has {name} write a receipt for each lookup.")
    if knowledge is None and not any(_kind(d) == "AnswerRatingsComponent" or (_kind(d) == "MCPToolCallComponent" and _a(d).get("tool_name") == TOOL) for _, d in docs):
        add["answer_ratings"] = ("answer_ratings", {"asset_name": "answer_ratings", "store_resource_key": store})
        says.append("Adds an asset that puts a rating in the receipt store. Each rating is one short run of it.")
    return {p: t for p, t in now.items() if t != files[p]}, add, says


async def _database(project: Any, location: str) -> str | None:
    """The variable of this deployment that has the address of a receipts database, by its name. Its value isn't read."""
    from .dagster_plus_client import SECRETS_QUERY, DagsterPlusError
    try:
        found = (await plus_change._ask(project, SECRETS_QUERY)).get("secretsOrError") or {}
    except DagsterPlusError:
        return None
    names = {s["secretName"] for s in found.get("secrets") or [] if s.get("fullDeploymentScope") and (not s.get("locationNames") or location in s["locationNames"])}
    return DATABASE if DATABASE in names else min((n for n in names if _DATABASES.search(n)), default=None)


def _driver(before: dict[str, str], after: dict[str, str], add: dict[str, tuple[str, dict[str, Any]]]) -> list[str]:
    """What is needed when a receipt store moves to a database here."""
    from .agent_change import _parts
    in_one = lambda text: any(_kind(d) == "ContextReceiptStoreComponent" and _a(d).get("backend") == "sql" and _a(d).get("sql_url_env_var") for _, d in _parts(text))  # noqa: E731
    new = any(kind == "context_receipt_store" for kind, _ in add.values()) or any(in_one(t) and not in_one(before.get(p, "")) for p, t in after.items())
    return _DRIVER if new else []


async def setup(project: Any, location: str, agent: str | None = None, knowledge: str | None = None) -> dict[str, Any]:
    """The change to its repository: {files: [{path, before, after}], why}. Nothing is sent."""
    there = await _database(project, location)
    prefix = re.sub(r"[^a-z0-9]+", "_", location.lower()).strip("_")[:24] + "_"
    return await drafted(project, location, lambda before: together(before, agent, knowledge, there, prefix), "It works once Dagster+ has deployed it, and with its sensor on.")


async def _repository(project: Any, location: str) -> tuple[Any, str]:
    from .dagster_plus_token import project_token
    from .promotion_service import _resolve_target_git_branch
    home = await plus_change.home_of(project, location)
    return home, await _resolve_target_git_branch(project.dagster_plus_org or "", project_token(project), project.dagster_plus_deployment, home.default_branch, project.dagster_plus_region)


async def files_of(project: Any, location: str) -> dict[str, str]:
    """Every step file of a code location, by its path."""
    from .plus_live import _steps
    home, ref = await _repository(project, location)
    async with plus_change.GitHub(home.owner_repo) as gh:
        return {s["path"]: s["text"] for s in (await _steps(gh, home.defs_subdir, ref)).values()}


async def drafted(project: Any, location: str, change: Any, after_that: str = "", packages: list[str] | None = None) -> dict[str, Any]:
    """`change`: the repository's step files → (files that change, steps to add, what it does in words)."""
    from .plus_live import _steps
    home, ref = await _repository(project, location)
    async with plus_change.GitHub(home.owner_repo) as gh:
        steps = await _steps(gh, home.defs_subdir, ref)
        before = {s["path"]: s["text"] for s in steps.values()}
        after, add, says = change(before)
        # Never over a folder that has something else in it.
        named = {next(n for n in (name, *(f"{name}_{i}" for i in range(2, 100))) if n not in steps): what for name, what in add.items()}
        needs = [*_driver(before, after, add), *(packages or [])]
        if named or needs:
            made = await plus_change.files_for_steps(gh, home, ref, named, needs)
            for path in made:
                before[path] = before.get(path) or await gh.read(path, ref) or ""
            after |= made
    if not after:
        raise plus_change.ChangeError(f"{home.owner_repo} has all of this already. {after_that}".strip())
    files = [{"path": p, "before": before.get(p, ""), "after": t} for p, t in after.items()]
    return {**files[0], "files": files, "why": "\n".join(f"- {s}" for s in dict.fromkeys(says))}
