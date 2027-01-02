"""A project's connections to accounts and databases, and the real values behind them.

A connection is a Dagster resource (a step like SlackResourceComponent, reused by any other step through `resource_key`) or
just a key saved in the project's `.env`. `look_up` asks the service itself for the names and ids a step needs, so nobody has
to hunt for a Slack channel's id. Keys only ever go to the service they belong to, and never into an answer."""
import asyncio
import json
import os
import re
import time
from io import StringIO
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

import httpx
from dotenv.parser import parse_stream

from ..core.uv_binary import project_subprocess_env
from .project_service import project_service
from .warehouse_recipe_service import env_value, read_env_file

MAX_VALUES = 200
_MAX_PAGES = 10
_SLACK_PAGES = 40  # Slack takes archived channels out of a page after counting them, so a big workspace has many short pages
_KEPT_SECONDS = 60
_kept: dict[tuple, tuple[float, list[dict[str, Any]]]] = {}  # lists that were just read, so searching one doesn't ask for all of it again
_SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "list_database.py"


class LookupProblem(Exception):
    """Something to tell the person, in words."""


class MayNotList(LookupProblem):
    """The key is good, but isn't allowed to list these."""

    def __init__(self, message: str, needed: str = ""):
        super().__init__(message)
        self.needed = needed  # the permissions that would allow it, as the service names them


# --- What the project has -------------------------------------------------------------------------------------------------

def _type(component: Any) -> str:
    return component.component_type.split(".")[-1]


def is_connection(component: Any) -> bool:
    """Branding is shared the same way, but it isn't an account: it has a page of its own."""
    return _type(component).endswith("ResourceComponent") and _type(component) != "BrandingResourceComponent"


_default_keys: dict[str, str] = {}


def key_of(component: Any) -> str:
    """The name other steps use for this connection."""
    return str((component.attributes or {}).get("resource_key") or _default_keys.get(_type(component)) or component.id)


async def catalog_entry(component: Any) -> dict[str, Any] | None:
    from .genie_service import fetch_manifest
    kind = _type(component)
    return next((c for c in (await fetch_manifest()).get("components", []) if (c.get("component_type") or "").split(".")[-1] == kind), None)


async def learn_default_keys(project: Any) -> None:
    """A connection that doesn't say its resource_key uses its component's own default. Find those out before anyone asks."""
    from .genie_service import _fetch_schema
    for c in project.components:
        if not is_connection(c) or (c.attributes or {}).get("resource_key") or _type(c) in _default_keys:
            continue
        try:
            entry = await catalog_entry(c)
            schema = await _fetch_schema(entry["schema_url"]) if entry and entry.get("schema_url") else None
            default = ((schema or {}).get("attributes") or {}).get("resource_key", {}).get("default")
        except Exception as e:  # noqa: BLE001 -- offline: the step's own name is the next best guess
            print(f"[connections] no default name for {_type(c)}: {e}", flush=True)
            continue
        if default:
            _default_keys[_type(c)] = str(default)


def _mentions(settings: Any, key: str, name: str = "") -> bool:
    if isinstance(settings, dict):
        # `resources: {redis: redis_resource}` hands a connection to a function's argument, whatever that is called.
        return any(_mentions(v, key, name if name == "resources" else str(k)) for k, v in settings.items())
    if isinstance(settings, list):
        return any(_mentions(v, key, name) for v in settings)
    return settings == key and "resource" in name


def in_project(project: Any) -> list[dict[str, Any]]:
    return [
        {"connection": key_of(c), "step": c.id, "component": _type(c),
         "used_by": [s.id for s in project.components if s.id != c.id and _mentions(s.attributes, key_of(c))]}
        for c in project.components if is_connection(c)
    ]


async def steps_for(component: Any) -> list[dict[str, Any]]:
    """The library's steps that accept this connection, and in which setting."""
    from .genie_service import MANIFEST_URL, _fetch_schema, fetch_manifest
    index = await _fetch_schema(MANIFEST_URL.rsplit("/", 1)[0] + "/field_index.json") or {}
    kind, service = _type(component).split(".")[-1].removesuffix("Component"), (component.attributes or {}).get("service")
    out = []
    for c in (await fetch_manifest()).get("components", []):
        if c.get("category") == "resource" or c.get("produces") == ["resource"] or c.get("deprecated"):
            continue
        for takes in (index.get("connections") or {}).get(c["id"], []):
            if kind in takes["types"] and (kind != "ServiceLoginResource" or takes.get("service") == service):
                out.append({"id": c["id"], "name": c.get("name") or c["id"], "summary": c.get("summary") or c.get("description") or "", "category": c.get("category"), "field": takes["field"]})
                break
    return out


def has_value(saved: dict[str, str], name: str) -> bool:
    return bool(saved.get(name) or os.environ.get(name))


def one_line(value: str) -> str:
    """A pasted JSON key file on one line; anything else as it is."""
    if "\n" in value and value.lstrip().startswith("{"):
        try:
            return json.dumps(json.loads(value))
        except ValueError as e:
            raise LookupProblem("That looks like a JSON key file, but part of it is missing or changed. Paste the whole file.") from e
    return value


def given_key(typed: Any, folder: Path) -> tuple[str | None, str]:
    """(the variable it is kept in already, the key) for what a form sends: the key itself, or {"variable": its name}."""
    if not isinstance(typed, dict):
        return None, one_line(str(typed or "").strip())
    name = str(typed.get("variable") or "").strip()
    value = read_env_file(folder).get(name)
    if not value:
        raise LookupProblem(f"{name or 'That key'} isn't saved in this project. Paste the key itself.")
    return name, value


def save_key(folder: Path, name: str, value: str) -> None:
    """Set one variable in `.env`, leaving every other line as it is."""
    if not re.fullmatch(r"[A-Za-z_]\w*", name):
        raise LookupProblem(f"'{name}' isn't a usable name for a key.")
    if not value:
        raise LookupProblem("The key is empty.")
    path = folder / ".env"
    text = path.read_text(encoding="utf-8", errors="replace") if path.exists() else ""
    kept = "".join(b.original.string for b in parse_stream(StringIO(text)) if b.key != name)  # a value can be many lines long
    if kept and not kept.endswith("\n"):
        kept += "\n"
    path.write_text(f"{kept}{name}={env_value(value)}\n", encoding="utf-8")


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
            raise LookupProblem(f"{name} is still empty. It has to be filled in under Connections first.")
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


_SLACK_LISTS = {
    "conversations.list": "To pick from a list, give your Slack app the channels:read permission and install it again. Until then: a channel's ID is at the bottom of its details in Slack.",
    "users.list": "To pick from a list, give your Slack app the users:read permission and install it again. Until then: someone's ID is in their Slack profile, under Copy member ID.",
}

_SLACK_LISTS["users.conversations"] = _SLACK_LISTS["conversations.list"]


async def _slack(http, token, method, params, field):
    out, cursor = [], ""
    for _ in range(_SLACK_PAGES):
        try:
            d = await _get(http, "GET", f"https://slack.com/api/{method}", headers={"Authorization": f"Bearer {token}"},
                           params={**params, "limit": 1000, **({"cursor": cursor} if cursor else {})})
        except LookupProblem:
            if out:  # asked too often: what was read so far is better than nothing
                break
            raise
        if d.get("error") in ("invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"):
            raise LookupProblem(f"Slack didn't accept this key ({d['error']}). Check that the whole token was pasted and is still active.")
        if not d.get("ok"):
            if d.get("error") == "missing_scope":
                raise MayNotList(_SLACK_LISTS.get(method, "Slack doesn't let this app see the list."), str(d.get("needed") or ""))
            raise LookupProblem(f"Slack said no: {d.get('error')}")
        out += d.get(field) or []
        cursor = (d.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor:
            break
    return out


async def _slack_channels(http, token, _):
    async def read(types):
        ask = {"exclude_archived": "true", "types": types}
        return await asyncio.gather(_slack(http, token, "users.conversations", ask, "channels"), _slack(http, token, "conversations.list", ask, "channels"))
    try:
        mine, rows = await read("public_channel,private_channel")
    except MayNotList as e:
        if "groups:read" not in e.needed:
            raise
        mine, rows = await read("public_channel")  # the app may not see private channels, which is common
    joined = {c["id"] for c in mine} | {c["id"] for c in rows if c.get("is_member")}
    every = {c["id"]: c for c in [*rows, *mine]}.values()
    # The ones the app is in first: those are where it can post.
    return [{"id": c["id"], "name": f"#{c['name']}", **({"private": True} if c.get("is_private") else {}), "app_is_a_member": c["id"] in joined}
            for c in sorted(every, key=lambda c: (c["id"] not in joined, c["name"]))]


async def _slack_people(http, token, _):
    rows = await _slack(http, token, "users.list", {}, "members")
    people = [{"id": u["id"], "name": u.get("real_name") or u.get("name")} for u in rows if not u.get("deleted") and not u.get("is_bot") and u["id"] != "USLACKBOT"]
    return sorted(people, key=lambda p: str(p["name"]).lower())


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


async def _mistral_models(http, token, _):
    d = await _get(http, "GET", "https://api.mistral.ai/v1/models", headers={"Authorization": f"Bearer {token}"})
    return [{"name": f"mistral/{m['id']}", "title": m.get("name")} for m in d["data"]]


async def _nvidia_models(http, token, _):
    d = await _get(http, "GET", "https://integrate.api.nvidia.com/v1/models", headers={"Authorization": f"Bearer {token}"})
    return [{"name": f"nvidia_nim/{m['id']}"} for m in d["data"]]


async def _xai_models(http, token, _):
    d = await _get(http, "GET", "https://api.grok.com/v1/models", headers={"Authorization": f"Bearer {token}"})
    return [{"name": f"xai/{m['id']}"} for m in d["data"]]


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
    "mistral_models": Service("Mistral models", "Mistral", ["MISTRAL_API_KEY"], _mistral_models),
    "nvidia_models": Service("NVIDIA models", "NVIDIA", ["NVIDIA_NIM_API_KEY", "NVIDIA_API_KEY"], _nvidia_models),
    "xai_models": Service("Grok models", "xAI", ["XAI_API_KEY"], _xai_models),
}
DATABASE = {"tables": "tables in a database", "columns": "columns of a table"}
_DATABASES = {"Postgres": "postgresql", "Redshift": "postgresql", "MySQL": "mysql", "Mssql": "mssql", "Snowflake": "snowflake",
              "DuckDB": "duckdb", "SQLUrl": "url"}
# Databases whose tables can be watched: their connections run plain queries, which is what the checks use.
WATCHABLE = {"Postgres", "Snowflake", "DuckDB"}
KINDS = {**DATABASE, **{k: s.label for k, s in SERVICES.items()}}


def counted(n: int, what: str) -> str:
    """"1 table in a database", "3 tables in a database"."""
    if n == 1:
        what = re.sub(r"\b(people|repositories|(?:table|column|channel|database|base|team|model)s)\b",
                      lambda m: {"people": "person", "repositories": "repository"}.get(m[0], m[0][:-1]), what, count=1)
    return f"{n} {what}"


def service_of(component: Any) -> str | None:
    """The service a general login (service_login_resource) is for. None for every other kind of connection."""
    return str((component.attributes or {}).get("service") or "") or None if _type(component) == "ServiceLoginResourceComponent" else None


def title_of(component: Any) -> str:
    """Whose connection it is, for people to read."""
    family = _family(component)
    return service_of(component) or _PLAIN_NAMES.get(family, family)


# Kinds whose class name is not what people call the service.
_PLAIN_NAMES = {"Adls": "Azure Data Lake", "FabricWorkspace": "Microsoft Fabric", "HTTP": "Web service", "MSTeams": "Microsoft Teams", "Mssql": "SQL Server",
                "ResourceGate": "Shared limits and locks", "SapRFC": "SAP", "SMTP": "Email (SMTP)", "SQLUrl": "Database by address"}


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


def key_here(project: Any, service: Service) -> str | None:
    """The name of a key for this service that is filled in on this computer."""
    env = _Env(project_service._get_project_dir(project))
    return next((n for n in service.env if env.get(n)), None)


def key_name(project: Any, env: _Env, service: Service) -> str | None:
    """What the variable with a service's key is called in this project."""
    try:
        component = _pick(project, {service.component}, None)
    except LookupProblem:
        component = None
    said = (component.attributes or {}) if component is not None else {}
    return said.get("token_env_var") or said.get("api_key_env_var") or next((n for n in service.env if env.get(n)), None)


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


async def _ask_database(project: Any, folder: Path, request: dict[str, Any], seconds: int = 35) -> list[dict[str, Any]]:
    proc = await asyncio.create_subprocess_exec(
        str(project_service._get_project_python_path(project)), "-X", "utf8", str(_SCRIPT), cwd=str(folder), env=project_subprocess_env(folder),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(json.dumps(request).encode("utf-8")), timeout=seconds)
    except asyncio.TimeoutError as e:
        proc.kill()
        raise LookupProblem(f"The database didn't answer within {seconds} seconds. It may be asleep, or this computer may not be able to reach it.") from e
    try:
        reply = json.loads(out.decode("utf-8", "replace").strip().splitlines()[-1])
    except (ValueError, IndexError) as e:
        raise LookupProblem(f"The database couldn't be read: {err.decode('utf-8', 'replace')[-500:]}") from e
    if "error" in reply:
        raise LookupProblem(f"The database couldn't be read: {reply['error'][:600]}")
    return reply["rows"]


def test_with(component: Any) -> str | None:
    """What to look up to see whether a connection works, or None when this kind can't be tried."""
    family = _family(component)
    return "tables" if family in _DATABASES else next((k for k, s in SERVICES.items() if s.component == family), None)


def ready_to_test(component: Any, settings: dict[str, Any], folder: Path) -> bool:
    """Whether it can be tried now: a kind that can be, with its key filled in. Slack with only a webhook has none."""
    what = test_with(component)
    if what is None:
        return False
    if what in DATABASE:
        return True
    name = settings.get("token_env_var") or settings.get("api_key_env_var") or SERVICES[what].env[0]
    return bool(has_value(read_env_file(folder), str(name)))


async def ask_to_watch(project: Any, connection: str, what: str, inside: Any = "") -> tuple[str, list[dict[str, Any]]]:
    """(kind of database, the tables and views in it for "overview" or what their data looks like for "profile")."""
    await learn_default_keys(project)
    folder = project_service._get_project_dir(project)
    env = _Env(folder)
    try:
        component = _pick(project, set(WATCHABLE), connection)
        if component is None:
            raise LookupProblem("That connection isn't there any more.")
        _, request = _database(project, env, connection)
        return request["kind"], await _ask_database(project, folder, {**request, "what": what, "inside": inside}, seconds=35 if what == "overview" else 150)
    except LookupProblem as e:
        raise LookupProblem(env.hide(str(e))) from None


def forget_lists() -> None:
    """The next look asks the service again."""
    _kept.clear()


async def look_up(project: Any, what: str, connection: str | None = None, inside: str | None = None, search: str | None = None) -> dict[str, Any]:
    await learn_default_keys(project)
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
            asked, now = (what, token, inside or ""), time.monotonic()
            for old in [k for k, (at, _) in _kept.items() if now - at > _KEPT_SECONDS]:
                del _kept[old]
            if asked not in _kept:
                async with httpx.AsyncClient(timeout=20.0) as http:
                    _kept[asked] = (now, await service.read(http, token, inside))
            rows = _kept[asked][1]
    except LookupProblem as e:
        raise type(e)(env.hide(str(e))) from None
    except httpx.HTTPError as e:
        raise LookupProblem(env.hide(f"The service couldn't be reached ({type(e).__name__}).")) from None
    if search:
        rows = [r for r in rows if search.lower().lstrip("#") in str(r.get("name", "")).lower() or search == r.get("id")]
    out: dict[str, Any] = {"what": KINDS[what], "connection": name, "found": len(rows), "values": rows[:MAX_VALUES]}
    if len(rows) > MAX_VALUES:
        out["note"] = f"Only the first {MAX_VALUES} are shown. Pass search to narrow it down."
    return out
