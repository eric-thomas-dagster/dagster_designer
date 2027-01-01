"""MCP servers a project has registered, for its agents to use.

Which components are servers comes from the library itself: the types that `mcp_tool_call`'s server setting accepts
(`x-dagster-resource-type`), and any component that registers itself under `mcp_server_resource_key`. The general one takes
any server; three short forms here cover it, so nobody has to know what a transport or a header is.
"""
import asyncio
import json
import re
import shlex
import subprocess
import time
from pathlib import Path
from typing import Any

from ..core.uv_binary import project_subprocess_env
from . import cloud_sign_in, connection_form, connections, library_versions, server_sign_in, web_service_tools
from .connections import LookupProblem
from .warehouse_recipe_service import read_env_file

GENERAL = "mcp_server_resource"
SELF = "mcp_server_resource_key"
SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "list_agent_tools.py"
# Designer sets these up itself, from the knowledge base, graph or project they belong to.
OWN_LOOKUPS = {"knowledge_search_server", "hybrid_knowledge_search_server", "knowledge_graph_search_server", "knowledge_graph_capture_server",
               "dagster_instance_tools", "report_tools_server"}
# These only answer inside a chat thread that is being replied to.
_CHAT_ONLY = {"slack_chat_tools", "teams_chat_tools"}
# Earlier versions of the library can't start this one's current program.
SINCE = {"kubernetes_mcp_server": "0.10.292", "gmail_sign_in": "0.10.311", "google_calendar_sign_in": "0.10.311", "google_drive_sign_in": "0.10.311"}

_NAME = {"name": "resource_key", "label": "Name", "help": "What agents call it.", "type": "string", "required": False, "secret": False, "long": False,
         "default": None, "options": None, "more": True, "visible_when": None, "label_by": None}


def _field(name: str, label: str, help: str = "", **more: Any) -> dict[str, Any]:
    return {**_NAME, "name": name, "label": label, "help": help, "more": False, **more}


_CALLED = {**_NAME, "required": True, "more": False, "help": "What agents call it, such as company_wiki."}
def _account(example: str) -> dict[str, Any]:
    """Services people have several accounts at: the name is how an agent, and the person, tell them apart."""
    return {**_CALLED, "help": f"What agents call it, such as {example}. For another account or workspace, add it again under another name."}


_NOTES = _field("instructions", "Notes for agents", "Every agent that uses it follows these, such as “only read, never change anything”.", long=True, more=True)
LOOK, CHANGE = "Only look", "Also make changes"
_G = "https://www.googleapis.com/auth/"


def _google(name: str, summary: str, server: str, example: str, looking: list[str], changing: list[str]) -> dict[str, Any]:
    """Google doesn't let a program introduce itself, so the person makes a client there once."""
    return {"name": name, "summary": summary, "component": "hosted_mcp_server", "sign_in": f"https://{server}.googleapis.com/mcp/v1",
            "scopes": {LOOK: [_G + s for s in looking], CHANGE: [_G + s for s in looking + changing]}, "fields": [
                _account(example),
                _field("access", "What agents may do", options=[LOOK, CHANGE], default=LOOK, required=True),
                _field("client_id", "Client ID", "It ends in .apps.googleusercontent.com."),
                _field("client_secret", "Client secret", secret=True), _NOTES]}


FORMS: dict[str, dict[str, Any]] = {
    "web_server": {"name": "Another server on the web", "summary": "Any MCP server with a web address.", "fields": [
        _CALLED,
        _field("url", "Web address", "It usually ends in /mcp.", required=True),
        _field("key", "Key", "Leave empty if it doesn't need one.", secret=True), _NOTES,
        _field("header", "Header that carries the key", default="Authorization", more=True),
        _field("transport", "How it talks", default="http", options=["http", "sse"], more=True)]},
    # Has a form of its own (WebServiceTools.tsx), which asks the service what it can do.
    "web_service": {"name": "A web service", "summary": "Anything with an API and an OpenAPI description. Pick what agents may do with it.",
                    "component": web_service_tools.COMPONENT, "fields": [_CALLED, _field("key", "Key", secret=True)]},
    "program_server": {"name": "A program on this computer", "summary": "Any MCP server that is started with a command.", "fields": [
        _CALLED,
        _field("command", "Command", "What you would type to start it, such as npx -y some-package.", required=True),
        _field("key_name", "Name of the key it needs", "If it needs one, such as API_TOKEN. Its instructions say."),
        _field("key", "Key", secret=True), _NOTES]},
    "github_server": {"name": "GitHub", "summary": "Read and change repositories, issues and pull requests.", "url": "https://api.githubcopilot.com/mcp/", "fields": [
        _field("key", "GitHub token", "Make one on GitHub, under Settings, Developer settings. It can do whatever the token may do.", required=True, secret=True),
        _account("work_github"), _NOTES]},
    # These take a login in the browser instead of a key.
    "notion_sign_in": {"name": "Notion", "summary": "Search and read your Notion pages. You sign in once in your browser.", "component": "notion_mcp_server",
                       "sign_in": "https://mcp.notion.com/mcp", "fields": [_account("team_notion"), _NOTES]},
    "higgsfield_sign_in": {"name": "Higgsfield", "summary": "Make pictures and videos with many AI models. You sign in once in your browser, and what it makes uses credits of your Higgsfield account.",
                           "component": "hosted_mcp_server", "sign_in": "https://mcp.higgsfield.ai/mcp", "fields": [_account("studio"), _NOTES]},
    "gmail_sign_in": _google("Gmail", "Search and read your mail, and write drafts if you allow it. You sign in once in your browser.", "gmailmcp", "work_mail",
                             ["gmail.readonly"], ["gmail.compose"]),
    "google_calendar_sign_in": _google("Google Calendar", "See your calendars and find a free time. You sign in once in your browser.", "calendarmcp", "work_calendar",
                                       ["calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events.readonly"], ["calendar.events"]),
    "google_drive_sign_in": _google("Google Drive", "Search and read your files. You sign in once in your browser.", "drivemcp", "work_drive",
                                    ["drive.readonly"], ["drive.file"]),
    "other_sign_in": {"name": "Another service you sign in to", "summary": "Linear, Asana and other services whose MCP server opens a sign-in page instead of asking for a key.",
                      "component": "hosted_mcp_server", "sign_in": "", "fields": [
        _CALLED, _field("url", "Web address", "The service's help pages have it, such as https://mcp.linear.app/mcp.", required=True), _NOTES]},
}
# Several of these can be added, so the person says what each is called.
NO_NAME_YET = ("web_server", "program_server", "other_sign_in", "web_service")
_SIGN_INS = {f["component"]: i for i, f in FORMS.items() if "sign_in" in f}  # the last one for a component is its general form


def _may_change(form: str | None, attributes: dict[str, Any]) -> bool | None:
    """Whether a sign-in was allowed to change things too. None when it isn't known, or the service doesn't ask."""
    scopes, asked = FORMS.get(form or "", {}).get("scopes"), server_sign_in.asked_for(attributes.get("oauth_dir"))
    return set(scopes[CHANGE]) <= set(asked) if scopes and asked else None


def _sign_in_of(component_id: str | None, url: Any) -> str | None:
    """The form a server with a login was made with."""
    known = (i for i, f in FORMS.items() if f.get("component") == component_id and f.get("sign_in") and f["sign_in"] == url)
    return next(known, _SIGN_INS.get(component_id))


def family(component_type: str | None) -> str:
    """'x.SentryMcpServerComponent' -> 'SentryMcpServer', the way `x-dagster-resource-type` writes it."""
    return (component_type or "").split(".")[-1].removesuffix("Component")


def key_of(component: Any) -> str:
    return str((component.attributes or {}).get(SELF) or connections.key_of(component))


async def _library(file: str) -> Any:
    from .genie_service import MANIFEST_URL, _fetch_schema
    return await _fetch_schema(MANIFEST_URL.rsplit("/", 1)[0] + "/" + file)


async def server_types() -> set[str]:
    """What the library says can be named as an agent's server."""
    from .genie_service import _fetch_schema, fetch_manifest
    entry = next((c for c in (await fetch_manifest()).get("components", []) if c["id"] == "mcp_tool_call"), None)
    schema = await _fetch_schema(entry["schema_url"]) if entry and entry.get("schema_url") else None
    listed = (((schema or {}).get("attributes") or {}).get("server_resource_key") or {}).get("x-dagster-resource-type") or []
    return {"MCPServerResource", *listed}


def is_server(component: Any, types: set[str]) -> bool:
    return bool((component.attributes or {}).get(SELF)) or family(component.component_type) in types


def signs_in(component_id: str) -> bool:
    return component_id in _SIGN_INS


async def sign_in_form(component: Any) -> dict[str, Any] | None:
    """The short form of a server that uses a sign-in."""
    return FORMS.get(_sign_in_of((await connections.catalog_entry(component) or {}).get("id"), (component.attributes or {}).get("url")))


# What the library calls it says how it works, not what it is for.
_PLAINLY = {"context_sql_tool_server": {"name": "Tables in a database", "summary": "Answer questions from the tables you pick. It can only read them."}}


async def offered(folder: Path | None = None) -> list[dict[str, Any]]:
    """What can be added: the short forms, then every server the library has."""
    from .genie_service import fetch_manifest
    types, index = await asyncio.gather(server_types(), _library("field_index.json"))
    names_itself = {i for i, fields in ((index or {}).get("components") or {}).items() if SELF in fields}
    have = library_versions.installed_version(folder) if folder else None
    too_old = {i for i, since in SINCE.items() if library_versions.is_newer(since, have or (await library_versions.pypi_info() or {}).get("latest"))}
    out = [{"id": i, "name": f["name"], "summary": f["summary"]} for i, f in FORMS.items() if i not in too_old]
    for c in (await fetch_manifest()).get("components", []):
        cid = c["id"]
        if c.get("deprecated") or cid == GENERAL or cid in OWN_LOOKUPS | _CHAT_ONLY | too_old or cid in _SIGN_INS:
            continue
        if family(c.get("component_type")) in types or (cid in names_itself and c.get("produces") == ["resource"]):
            name = re.sub(r"\s+((MCP|Tool)\s+)?(Server|Tools)$", "", c.get("name") or cid)
            out.append({"id": cid, "name": name, "summary": c.get("summary") or c.get("description") or "", **_PLAINLY.get(cid, {})})
    return out


def _in_words(component: Any, form: str | None, names: dict[str, dict[str, Any]]) -> dict[str, str]:
    """What to call a server, and one line on what it is: many are the same general one, told apart only by their names."""
    a, key = component.attributes or {}, key_of(component)
    if isinstance(a.get("tables"), list) and a.get("sql_resource_key"):
        listed = [str(t.get("table")).split(".")[-1] for t in a["tables"] if isinstance(t, dict)]
        return {"service": f"Tables in {a['sql_resource_key']}", "about": f"Can read {', '.join(listed[:4])}{f' and {len(listed) - 4} more' if len(listed) > 4 else ''}"}
    if a.get("allow") == ["ask_agent"]:
        who = [str(x.get("name")).replace("_", " ") for x in a.get("agents") or [] if isinstance(x, dict)]
        return {"service": "Other agents", "about": f"Can ask {', '.join(who)}" if who else "No agent can be asked yet"}
    if form == "web_service":
        return web_service_tools.in_words(a)
    if str(getattr(component, "component_type", "")).endswith(".AgentMemoryToolsComponent"):
        return {"service": "Memory", "about": "Can remember people, and what they told it"}
    known = names.get(form or "") if form not in ("web_server", "program_server", "other_sign_in") else None
    notes = re.split(r"(?<=[.!?])\s", " ".join(str(a.get("instructions") or a.get("description") or "").split()))[0]
    if known:
        return {"service": known["name"], "about": notes or known["summary"]}
    if a.get("url"):
        where = f"On the web, at {re.sub(r'^https?://', '', str(a['url'])).split('/')[0]}"
    else:
        command = [str(x) for x in a.get("command") or []]
        script = next((x for x in command if re.search(r"\.(py|js|mjs|ts|sh)$", x)), None)
        what = re.split(r"[\\/]", script)[-1] if script else " ".join(re.split(r"[\\/]", x)[-1] for x in command[:3] if not re.search(r"env\b|\{", x))
        where = f"A program on this computer: {what}" if what else ""
    return {"service": key.replace("_", " ").replace("-", " ").strip().capitalize() or key, "about": notes or where}


def _form_for(component: Any, entry: dict[str, Any]) -> str | None:
    """The form it was made with, or could be changed with."""
    if entry.get("id") in (GENERAL, web_service_tools.COMPONENT):
        return form_of(component)
    return _sign_in_of(entry.get("id"), (component.attributes or {}).get("url")) or entry.get("id")


async def words_for(component: Any, names: dict[str, dict[str, Any]]) -> dict[str, str]:
    return _in_words(component, _form_for(component, await connections.catalog_entry(component) or {}), names)


async def in_project(project: Any, folder: Path | None = None) -> list[dict[str, Any]]:
    types, names = await server_types(), {o["id"]: o for o in await offered()}
    latest = (await library_versions.pypi_info() or {}).get("latest")
    out = []
    for c in project.components:
        if not is_server(c, types):
            continue
        entry, key = await connections.catalog_entry(c) or {}, key_of(c)
        if entry.get("id") in OWN_LOOKUPS:
            continue
        form = _form_for(c, entry)
        words = _in_words(c, form, names)
        if entry.get("id") == "hosted_mcp_server" and (c.attributes or {}).get("token_store") == "state":
            form = None  # its login is kept by Dagster, not here
        out.append({"step": c.id, "name": key, **words, "form": form,
                    # whether a project published to Dagster+ can use it; None when it has a key, which is published like any other
                    "on_dagster_plus": cloud_sign_in.state_of(c.attributes or {}, folder, latest) if entry.get("id") in _SIGN_INS else None,
                    "sign_in": {"form": _sign_in_of(entry["id"], (c.attributes or {}).get("url")), "url": (c.attributes or {}).get("url"),
                                "may_change": _may_change(_sign_in_of(entry["id"], (c.attributes or {}).get("url")), c.attributes or {})} if entry.get("id") in _SIGN_INS else None,
                    "renewer": getattr(cloud_sign_in.renewer_of(project, (c.attributes or {}).get("state_key")), "id", None),
                    "used_by": [s.id for s in project.components if s.id != c.id and connections._mentions(s.attributes, key)]})
    return out


# --- The short forms for the general server --------------------------------------------------------------------------------

def form_of(component: Any) -> str:
    a = component.attributes or {}
    if a.get("mode") == "mcp_server" and str(component.component_type).endswith("OpenApiToolServerComponent"):
        return "web_service"
    if a.get("url") == FORMS["github_server"]["url"]:
        return "github_server"
    return "web_server" if a.get("url") else "program_server"


def _header(a: dict[str, Any]) -> tuple[str, str] | None:
    return next(iter((a.get("headers_env") or {}).items()), None)


def _variable_in(value: Any) -> str | None:
    found = re.search(r"env(?:\.|\(\s*['\"])(\w+)", str(value))
    return found[1] if found else None


def values_of(form: str, a: dict[str, Any], saved: dict[str, str]) -> tuple[dict[str, Any], bool]:
    """(what to show in the form, whether its key is saved)"""
    if form == "web_service":
        return {k: v for k, v in {"resource_key": a.get(SELF), "url": a.get("spec_url"), "tools": a.get("operation_ids")}.items() if v}, \
            bool(a.get("api_key_env_var")) and connections.has_value(saved, a["api_key_env_var"])
    out = {"resource_key": a.get("resource_key"), "instructions": a.get("instructions")}
    if "sign_in" in FORMS[form]:
        return {k: v for k, v in {**out, "url": a.get("url"), "oauth_dir": a.get("oauth_dir") if "scopes" in FORMS[form] else None,
                                  "tools": a.get("allow")}.items() if v}, False
    if form == "program_server":
        key = next(iter((a.get("env") or {}).items()), None)
        out.update(command=subprocess.list2cmdline(a.get("command") or []), key_name=key[0] if key else None)
        name = _variable_in(key[1]) if key else None
    else:
        header = _header(a)
        out.update(url=a.get("url"), header=header[0] if header else "Authorization", transport=a.get("type") or "http")
        name = header[1] if header else None
    return {k: v for k, v in out.items() if v}, bool(name and connections.has_value(saved, name))


def signed_in_settings(form: str, values: dict[str, Any], key: str, job_id: str | None, now: dict[str, Any] | None = None) -> dict[str, Any]:
    """Settings for a server with a login: where the login is, and which tools may be used at all (every one it has now, or the ones in `tools`)."""
    now, fixed = now or {}, FORMS[form]["sign_in"]
    url = fixed or str(values.get("url") or "").strip()
    if not re.match(r"https?://[^\s/]+", url):
        raise LookupProblem("The web address has to start with https:// or http://.")
    out = {k: v for k, v in now.items() if k != "instructions"} | {"resource_key": key}
    if str(values.get("instructions") or "").strip():
        out["instructions"] = str(values["instructions"]).strip()
    job = server_sign_in.finished(job_id, url) if job_id else None
    if job is None and (not now.get("oauth_dir") or (not fixed and url != now.get("url"))):
        raise LookupProblem("Sign in first.")
    any_service = FORMS[form]["component"] == "hosted_mcp_server"  # it has to be told where, and what may be used
    if any_service:
        out["url"] = url
    if job:
        out["oauth_dir"] = server_sign_in.folder_of(job["id"])
    wanted = values.get("tools")
    if any_service and (job or wanted is not None):
        there = job["tools"] if job else server_sign_in.tools_of(now.get("oauth_dir")) or now.get("allow") or []
        out["allow"] = there if wanted is None else [t for t in there if t in wanted]
        if there and not out["allow"]:
            raise LookupProblem("Choose at least one tool.")
    return out


def _split(command: str) -> list[str]:
    try:  # not posix: Windows paths have backslashes
        return [p[1:-1] if len(p) > 1 and p[0] == p[-1] and p[0] in "\"'" else p for p in shlex.split(command, posix=False)]
    except ValueError as e:
        raise LookupProblem("The command has a quote that is never closed.") from e


def settings_from(form: str, values: dict[str, Any], key: str, folder: Path, now: dict[str, Any] | None = None) -> dict[str, Any]:
    """The general server's settings for what was typed. The key goes into `.env`, and only its name into the settings."""
    typed = {k: v.strip() if isinstance(v, str) else v for k, v in values.items()}
    named, secret = connections.given_key(typed.get("key"), folder)
    out = {k: v for k, v in (now or {}).items() if k not in ("instructions", "command", "url", "type", "env" if form == "program_server" else "headers_env")}
    out.update(resource_key=key, name=(now or {}).get("name") or key)
    if typed.get("instructions"):
        out["instructions"] = typed["instructions"]
    if form == "program_server":
        command = _split(typed.get("command") or "")
        if not command:
            raise LookupProblem("Fill in Command.")
        out.update(type="stdio", command=command)
        name, had = typed.get("key_name") or "", (now or {}).get("env") or {}
        if name and not re.fullmatch(r"[A-Za-z_]\w*", name):
            raise LookupProblem("The key's name can only have letters, numbers and underscores.")
        if secret and not name:
            raise LookupProblem("Say what the key is called. The server's instructions have the name.")
        if name and not secret and name not in had:
            raise LookupProblem("Fill in the key.")
        env = {k: v for k, v in had.items() if k == name or len(had) > 1}
        if secret:
            env[name] = "{{ env." + keep(folder, name, secret, _variable_in(had.get(name)), named) + " }}"
        if env:
            out["env"] = env
        return out
    url = FORMS[form].get("url") or typed.get("url") or ""
    if not re.match(r"https?://[^\s/]+", url):
        raise LookupProblem("The web address has to start with https:// or http://.")
    out.update(type=typed.get("transport") or "http", url=url)
    old, header = _header(now or {}), typed.get("header") or "Authorization"
    if secret:
        if header.lower() == "authorization" and " " not in secret:
            secret = f"Bearer {secret}"
        out["headers_env"] = {header: keep(folder, f"{key}_key".upper(), secret, old[1] if old else None, named)}
    elif old:
        out["headers_env"] = {header: old[1]}
    elif form == "github_server":
        raise LookupProblem("Fill in GitHub token.")
    return out


def keep(folder: Path, wanted: str, value: str, old: str | None, named: str | None = None) -> str:
    """The variable a key is in now. `named`: where it was already; used as it is, unless it has to be written another way ("Bearer …")."""
    saved = read_env_file(folder)
    if named:
        if saved.get(named) == value:
            return named
        old = None  # the one that was replaced may be used elsewhere, and so may this one
    name, i = old or wanted, 2
    while not old and saved.get(name) not in (None, "", value):
        name, i = f"{wanted}_{i}", i + 1
    connections.save_key(folder, name, value)
    return name


# "Use in an agent" on a connection sets this one up, with its tables: the form is for a database that isn't a connection here.
_NOT_IN_A_SERVER = {"sql_resource_key"}
# What a server can't start without, when any one of several settings will do.
_ONE_OF = {"ContextSqlToolServerComponent": [
    (("context_local_dir", "context_repo"), "Say where the list of tables is: a folder or a GitHub repository, not both."),
    (("duckdb_path", "warehouse"), "Say where the data is: a DuckDB file or a database, not both."),
]}


def form_schema(schema: dict[str, Any]) -> dict[str, Any]:
    """A library server's schema with one name to fill in: `library_settings` sets the other."""
    return {**schema, "attributes": {k: v for k, v in schema["attributes"].items() if k != SELF and not (k in _NOT_IN_A_SERVER and SELF in schema["attributes"])}}


def bring_files(settings: dict[str, Any], there: Path, here: Path) -> dict[str, Any]:
    """Copies the program a server runs when it lives in the project it comes from, and points the command at this project."""
    there, here, command = there.resolve(), here.resolve(), []
    copies: list[tuple[Path, Path]] = []
    for part in settings.get("command") or []:
        theirs = (there / str(part)).resolve() if str(part).strip() else there
        if not theirs.is_file() or not theirs.is_relative_to(there):
            command.append(part)
            continue
        ours = here / theirs.relative_to(there)
        if ".venv" in ours.parts:
            command.append(str(ours) if ours.is_file() else part)
            continue
        if ours.is_file() and ours.read_bytes() != theirs.read_bytes():
            raise LookupProblem(f"This project already has a different {ours.relative_to(here).as_posix()}, so nothing was copied.")
        copies.append((theirs, ours))
        command.append(str(ours) if Path(str(part)).is_absolute() else part)
    for theirs, ours in copies:
        ours.parent.mkdir(parents=True, exist_ok=True)
        ours.write_bytes(theirs.read_bytes())
    return {**settings, "command": command} if command else settings


def library_settings(schema: dict[str, Any], service: str, values: dict[str, Any], key: str, folder: Path, now: dict[str, Any] | None) -> dict[str, Any]:
    names_itself = SELF in schema["attributes"]
    for either, say in _ONE_OF.get(str(schema.get("component_type") or "").split(".")[-1], []):
        if sum(bool(str(values.get(n) or "").strip()) for n in either) != 1:
            raise LookupProblem(say)
    own = str((now or {}).get("resource_key") or f"{key}_tools") if names_itself else key
    settings = connection_form.settings_from(form_schema(schema), service, {**values, "resource_key": own}, folder, now)
    return {**settings, "resource_key": own, **({SELF: key} if names_itself else {})}


# --- What it offers --------------------------------------------------------------------------------------------------------

_KEEP_SECONDS = 900.0
_known: dict[tuple[str, str], tuple[float, str, dict[str, Any]]] = {}


def _ask(python: Path, folder: Path, request: dict[str, Any]) -> dict[str, Any]:
    try:
        done = subprocess.run([str(python), str(SCRIPT)], cwd=str(folder), env={**project_subprocess_env(folder), **read_env_file(folder)},
                              input=json.dumps(request), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        return {"error": "It didn't answer in time."}
    line = next((x for x in reversed(done.stdout.splitlines()) if x.startswith("@@TOOLS ")), None)
    return json.loads(line[8:]) if line else {"error": (done.stderr.strip().splitlines() or ["It couldn't be started."])[-1][:500]}


def defs_of(folder: Path) -> str:
    """Where a project's steps are: a server that uses a saved connection looks it up there."""
    return str(next((d for pattern in ("src/*/defs", "*/defs") for d in sorted(folder.glob(pattern)) if d.is_dir()), folder))


async def tools_of(project: Any, component: Any, python: Path, folder: Path, fresh: bool = False) -> dict[str, Any]:
    """{name, tools} or {error}. Kept for a while, because starting a server takes seconds."""
    request = {"type": component.component_type, "attributes": dict(component.attributes or {}), "key": key_of(component), "defs": defs_of(folder)}
    saved = read_env_file(folder)
    now = json.dumps([request, hash(tuple(sorted(saved.items())))], sort_keys=True, default=str)
    had = _known.get((project.id, component.id))
    if had and not fresh and had[1] == now and time.monotonic() - had[0] < _KEEP_SECONDS:
        return had[2]
    answer = await asyncio.to_thread(_ask, python, folder, request)
    if "tools" in answer:
        _known[(project.id, component.id)] = (time.monotonic(), now, answer)
    return answer


