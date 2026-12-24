"""A project's connections to accounts and databases, and the real values behind them.

A connection is a Dagster resource (a step like SlackResourceComponent, reused by any other step through `resource_key`) or
just a key saved in the project's `.env`. `look_up` asks the service itself for the names and ids a step needs, so nobody has
to hunt for a Slack channel's id. Keys only ever go to the service they belong to, and never into an answer."""
import asyncio
import json
import os
import re
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

import httpx

from ..core.uv_binary import project_subprocess_env
from .project_service import project_service
from .warehouse_recipe_service import read_env_file

MAX_VALUES = 200
_MAX_PAGES = 10
_SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "list_database.py"


class LookupProblem(Exception):
    """Something to tell the person, in words."""


# --- What the project has -------------------------------------------------------------------------------------------------

def _type(component: Any) -> str:
    return component.component_type.split(".")[-1]


def is_connection(component: Any) -> bool:
    return _type(component).endswith("ResourceComponent")


def key_of(component: Any) -> str:
    """The name other steps use for this connection. The component's own default isn't in its settings, so fall back to the step's name."""
    return str((component.attributes or {}).get("resource_key") or component.id)


def _mentions(settings: Any, key: str, name: str = "") -> bool:
    if isinstance(settings, dict):
        return any(_mentions(v, key, str(k)) for k, v in settings.items())
    if isinstance(settings, list):
        return any(_mentions(v, key, name) for v in settings)
    return settings == key and "resource" in name


def in_project(project: Any) -> list[dict[str, Any]]:
    return [
        {"connection": key_of(c), "step": c.id, "component": _type(c),
         "used_by": [s.id for s in project.components if s.id != c.id and _mentions(s.attributes, key_of(c))]}
        for c in project.components if is_connection(c)
    ]


# --- Values from .env -----------------------------------------------------------------------------------------------------

class _Env:
    """The project's environment, remembering which values were read so they can be taken out of any error."""

    def __init__(self, folder: Path):
        self.folder = folder
        self.saved = read_env_file(folder)
        self.used: set[str] = set()

    def get(self, name: str | None) -> str | None:
        value = (self.saved.get(name) or os.environ.get(name)) if name else None
        if value:
            self.used.add(value)
        return value

    def need(self, name: str) -> str:
        value = self.get(name)
        if not value:
            raise LookupProblem(f"{name} is still empty. Ask the user to fill it in inside Designer, then look again.")
        return value

    def fill(self, value: Any) -> Any:
        """A setting with `{{ env.X }}`, `{{ env('X') }}`, `${X}` and `{{ project_root }}` filled in."""
        if not isinstance(value, str):
            return value
        value = re.sub(r"\{\{\s*project_root\s*\}\}", lambda _: str(self.folder), value)
        return re.sub(r"\{\{\s*env(?:\.(\w+)|\(\s*['\"](\w+)['\"][^)]*\))\s*\}\}|\$\{(\w+)\}",
                      lambda m: self.need(next(g for g in m.groups() if g)), value)

    def hide(self, text: str) -> str:
        for value in sorted(self.used, key=len, reverse=True):
            if len(value) > 3:
                text = text.replace(value, "(hidden)").replace(quote(value, safe=""), "(hidden)")
        return re.sub(r"(://[^:/@\s]+):[^@/\s]+@", r"\1:(hidden)@", text)


# --- Services -------------------------------------------------------------------------------------------------------------

async def _get(http: httpx.AsyncClient, method: str, url: str, **kw: Any) -> Any:
    r = await http.request(method, url, **kw)
    if r.status_code in (401, 403):
        raise LookupProblem(f"{r.url.host} turned the key down ({r.status_code}). It may be wrong, expired, or not allowed to list this.")
    if r.status_code >= 400:
        raise LookupProblem(f"{r.url.host} answered {r.status_code}: {r.text[:300]}")
    return r.json()


async def _slack(http, token, method, params, field):
    out, cursor = [], ""
    for _ in range(_MAX_PAGES):
        d = await _get(http, "GET", f"https://slack.com/api/{method}", headers={"Authorization": f"Bearer {token}"},
                       params={**params, "limit": 200, **({"cursor": cursor} if cursor else {})})
        if not d.get("ok"):
            raise LookupProblem(f"Slack said no: {d.get('error')}" + (f" (the app needs the {d['needed']} permission)" if d.get("needed") else ""))
        out += d.get(field) or []
        cursor = (d.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor:
            break
    return out


async def _slack_channels(http, token, _):
    async def read(types):
        return await _slack(http, token, "conversations.list", {"exclude_archived": "true", "types": types}, "channels")
    try:
        rows = await read("public_channel,private_channel")
    except LookupProblem as e:
        if "groups:read" not in str(e):
            raise
        rows = await read("public_channel")  # the app may not see private channels, which is common
    return [{"id": c["id"], "name": f"#{c['name']}", **({"private": True} if c.get("is_private") else {}),
             "app_is_a_member": bool(c.get("is_member"))} for c in rows]


async def _slack_people(http, token, _):
    rows = await _slack(http, token, "users.list", {}, "members")
    return [{"id": u["id"], "name": u.get("real_name") or u.get("name")} for u in rows if not u.get("deleted") and not u.get("is_bot")]


async def _github_repositories(http, token, _):
    out: list[dict[str, Any]] = []
    for page in range(1, _MAX_PAGES + 1):
        d = await _get(http, "GET", "https://api.github.com/user/repos", params={"per_page": 100, "page": page, "sort": "pushed"},
                       headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"})
        out += [{"name": r["full_name"], "private": r["private"]} for r in d]
        if len(d) < 100:
            break
    return out


async def _notion_databases(http, token, _):
    out: list[dict[str, Any]] = []
    cursor = None
    for _page in range(_MAX_PAGES):
        d = await _get(http, "POST", "https://api.notion.com/v1/search", headers={"Authorization": f"Bearer {token}", "Notion-Version": "2025-09-03"},
                       json={"filter": {"property": "object", "value": "data_source"}, "page_size": 100, **({"start_cursor": cursor} if cursor else {})})
        # A database's id is the one in its link; what search finds are the data sources inside it.
        out += [{"id": (r.get("parent") or {}).get("database_id") or r["id"],
                 "name": "".join(t.get("plain_text", "") for t in r.get("title") or []) or "Untitled"} for r in d["results"]]
        cursor = d.get("next_cursor")
        if not cursor:
            break
    return out


async def _airtable_bases(http, token, _):
    out: list[dict[str, Any]] = []
    offset = None
    for _page in range(_MAX_PAGES):
        d = await _get(http, "GET", "https://api.airtable.com/v0/meta/bases", headers={"Authorization": f"Bearer {token}"},
                       params={"offset": offset} if offset else None)
        out += [{"id": b["id"], "name": b["name"]} for b in d["bases"]]
        offset = d.get("offset")
        if not offset:
            break
    return out


async def _airtable_tables(http, token, base):
    d = await _get(http, "GET", f"https://api.airtable.com/v0/meta/bases/{quote(base, safe='')}/tables", headers={"Authorization": f"Bearer {token}"})
    return [{"id": t["id"], "name": t["name"], "columns": [f["name"] for f in t.get("fields") or []]} for t in d["tables"]]


async def _linear_teams(http, token, _):
    d = await _get(http, "POST", "https://api.linear.app/graphql", headers={"Authorization": token},
                   json={"query": "{ teams(first: 250) { nodes { id key name } } }"})
    if d.get("errors"):
        raise LookupProblem(f"Linear said no: {d['errors'][0].get('message')}")
    return d["data"]["teams"]["nodes"]


async def _openai_models(http, token, _):
    d = await _get(http, "GET", "https://api.openai.com/v1/models", headers={"Authorization": f"Bearer {token}"})
    return [{"name": m["id"]} for m in sorted(d["data"], key=lambda m: -m.get("created", 0))]


async def _anthropic_models(http, token, _):
    d = await _get(http, "GET", "https://api.anthropic.com/v1/models", params={"limit": 1000}, headers={"x-api-key": token, "anthropic-version": "2023-06-01"})
    return [{"name": m["id"], "title": m.get("display_name")} for m in d["data"]]


class Service:
    def __init__(self, label: str, component: str, env: list[str], read: Callable, inside: str = ""):
        self.label, self.component, self.env, self.read, self.inside = label, component, env, read, inside


_SLACK = ["SLACK_BOT_TOKEN", "SLACK_TOKEN"]
_AIRTABLE = ["AIRTABLE_API_KEY", "AIRTABLE_TOKEN"]
SERVICES: dict[str, Service] = {
    "slack_channels": Service("Slack channels", "Slack", _SLACK, _slack_channels),
    "slack_people": Service("people in Slack", "Slack", _SLACK, _slack_people),
    "github_repositories": Service("GitHub repositories", "Github", ["GITHUB_TOKEN"], _github_repositories),
    "notion_databases": Service("Notion databases", "Notion", ["NOTION_TOKEN", "NOTION_API_KEY"], _notion_databases),
    "airtable_bases": Service("Airtable bases", "Airtable", _AIRTABLE, _airtable_bases),
    "airtable_tables": Service("tables in an Airtable base", "Airtable", _AIRTABLE, _airtable_tables, "the base's id, from airtable_bases"),
    "linear_teams": Service("Linear teams", "Linear", ["LINEAR_API_KEY"], _linear_teams),
    "openai_models": Service("OpenAI models", "OpenAI", ["OPENAI_API_KEY"], _openai_models),
    "anthropic_models": Service("Anthropic models", "Anthropic", ["ANTHROPIC_API_KEY"], _anthropic_models),
}
DATABASE = {"tables": "tables in a database", "columns": "columns of a table"}
_DATABASES = {"Postgres": "postgresql", "Redshift": "postgresql", "MySQL": "mysql", "Mssql": "mssql", "Snowflake": "snowflake",
              "DuckDB": "duckdb", "SQLUrl": "url"}
KINDS = {**DATABASE, **{k: s.label for k, s in SERVICES.items()}}


def _family(component: Any) -> str:
    """SlackResourceComponent and SlackResourceResourceComponent are both Slack."""
    return re.sub(r"(Resource)*Component$", "", _type(component))


# --- Looking up -----------------------------------------------------------------------------------------------------------

def _pick(project: Any, families: set[str], connection: str | None) -> Any | None:
    """The connection step to use: the one named, or the only one of its kind."""
    ours = [c for c in project.components if is_connection(c)]
    if connection:
        hit = next((c for c in ours if connection in (key_of(c), c.id)), None)
        if hit is not None and _family(hit) not in families:
            raise LookupProblem(f"'{connection}' is a {_family(hit)} connection, which can't list that.")
        return hit
    fits = [c for c in ours if _family(c) in families]
    if len(fits) > 1:
        raise LookupProblem(f"Several connections could be meant. Pass connection as one of: {', '.join(key_of(c) for c in fits)}.")
    return fits[0] if fits else None


def _env_name(env: _Env, connection: str, families: str) -> str:
    if not re.fullmatch(r"[A-Za-z_]\w*", connection) or (connection not in env.saved and connection not in os.environ):
        raise LookupProblem(f"There is no connection or saved key called '{connection}' in this project. list_connections shows what there is."
                            f" To add one, use the {families} connection component.")
    return connection


def _token(project: Any, env: _Env, service: Service, connection: str | None) -> tuple[str, str]:
    component = _pick(project, {service.component}, connection)
    if component is not None:
        settings = component.attributes or {}
        base = str(settings.get("api_base_url") or settings.get("base_url") or "")
        if base and not re.match(r"https://api\.(github\.com|linear\.app)(/|$)", base):
            raise LookupProblem(f"'{key_of(component)}' points at {base}. Only the public service can be looked up.")
        name = settings.get("token_env_var") or settings.get("api_key_env_var") or service.env[0]
        return key_of(component), env.need(str(name))
    if connection:
        return connection, env.need(_env_name(env, connection, service.component))
    name = next((n for n in service.env if env.get(n)), None)
    if name is None:
        raise LookupProblem(f"This project has no {service.component} connection yet. Add one with add_steps (find_components: '{service.component} "
                            f"resource') with its key in {service.env[0]}, ask the user to fill that in inside Designer, then look again.")
    return name, env.need(name)


def _database(project: Any, env: _Env, connection: str | None) -> tuple[str, dict[str, Any]]:
    component = _pick(project, set(_DATABASES), connection)
    if component is None:
        if not connection:
            raise LookupProblem("This project has no database connection yet. Add one with add_steps (find_components: 'postgres resource', "
                                "'snowflake resource', 'duckdb resource' and so on), or pass connection as the name of the environment variable that holds the database's address.")
        url = env.need(_env_name(env, connection, "database"))
        if "://" not in url:
            raise LookupProblem(f"{connection} doesn't hold a database address (like postgresql://…).")
        return connection, {"kind": "url", "connect": {"url": url}}

    s = {k: env.fill(v) for k, v in (component.attributes or {}).items() if v not in (None, "")}
    kind = _DATABASES[_family(component)]
    secret = env.need(s["password_env_var"]) if s.get("password_env_var") else None
    if kind == "url":
        name = s.get("connection_url_env_var") or s.get("connection_uri_env_var")
        connect = {"url": env.need(name) if name else s.get("connection_url")}
    elif kind == "duckdb":
        if s.get("quack_remote") or s.get("database", ":memory:") == ":memory:":
            raise LookupProblem("This DuckDB connection isn't a file, so there is nothing to look in.")
        connect = {"database": s["database"]}
    elif kind == "snowflake":
        connect = {
            "account": s.get("account") or (env.need(s["account_env_var"]) if s.get("account_env_var") else None),
            "user": s.get("user") or (env.need(s["user_env_var"]) if s.get("user_env_var") else None),
            "password": secret or (env.need(s["pat_env_var"]) if s.get("pat_env_var") else None),
            "private_key_file": env.need(s["private_key_path_env_var"]) if s.get("private_key_path_env_var") else None,
            "private_key_file_pwd": env.get(s.get("private_key_passphrase_env_var")),
            "database": s.get("database"), "warehouse": s.get("warehouse"), "role": s.get("role"),
        }
        if not connect["database"]:
            raise LookupProblem("This Snowflake connection doesn't say which database to use. Set its database first.")
    else:
        connect = {"username": s.get("username") or s.get("user"), "password": secret, "host": s.get("host"), "port": s.get("port"),
                   "database": s.get("database")}
        if _family(component) == "Redshift":
            connect["port"] = s.get("port") or 5439
        if s.get("sslmode"):
            connect["query"] = {"sslmode": s["sslmode"]}
    connect = {k: v for k, v in connect.items() if v is not None}
    return key_of(component), {"kind": kind, "connect": connect}


async def _ask_database(project: Any, folder: Path, request: dict[str, Any]) -> list[dict[str, Any]]:
    proc = await asyncio.create_subprocess_exec(
        str(project_service._get_project_python_path(project)), "-X", "utf8", str(_SCRIPT), cwd=str(folder), env=project_subprocess_env(folder),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(json.dumps(request).encode("utf-8")), timeout=35)
    except asyncio.TimeoutError as e:
        proc.kill()
        raise LookupProblem("The database didn't answer within 35 seconds. It may be asleep, or this computer may not be able to reach it.") from e
    try:
        reply = json.loads(out.decode("utf-8", "replace").strip().splitlines()[-1])
    except (ValueError, IndexError) as e:
        raise LookupProblem(f"The database couldn't be read: {err.decode('utf-8', 'replace')[-500:]}") from e
    if "error" in reply:
        raise LookupProblem(f"The database couldn't be read: {reply['error'][:600]}")
    return reply["rows"]


async def look_up(project: Any, what: str, connection: str | None = None, inside: str | None = None, search: str | None = None) -> dict[str, Any]:
    folder = project_service._get_project_dir(project)
    env = _Env(folder)
    try:
        if what in DATABASE:
            if what == "columns" and not inside:
                raise LookupProblem("Pass inside as the table's name, from what: tables.")
            name, request = _database(project, env, connection)
            rows = await _ask_database(project, folder, {**request, "what": what, "inside": inside or ""})
        else:
            service = SERVICES[what]
            if service.inside and not inside:
                raise LookupProblem(f"Pass inside as {service.inside}.")
            name, token = _token(project, env, service, connection)
            async with httpx.AsyncClient(timeout=20.0) as http:
                rows = await service.read(http, token, inside)
    except LookupProblem as e:
        raise LookupProblem(env.hide(str(e))) from None
    except httpx.HTTPError as e:
        raise LookupProblem(env.hide(f"The service couldn't be reached ({type(e).__name__}).")) from None
    if search:
        rows = [r for r in rows if search.lower().lstrip("#") in str(r.get("name", "")).lower()]
    out: dict[str, Any] = {"what": KINDS[what], "connection": name, "found": len(rows), "values": rows[:MAX_VALUES]}
    if len(rows) > MAX_VALUES:
        out["note"] = f"Only the first {MAX_VALUES} are shown. Pass search to narrow it down."
    return out
