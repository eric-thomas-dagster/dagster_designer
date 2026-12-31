"""Lets AI apps outside Dagster ask a knowledge base: Claude, VS Code, Cursor, Codex, on this computer or a teammate's.

An app starts the library's own search server, the one agents in the project use, with the project's own Python. It works
without Designer. No key is written into an app's settings: the server gets them from the project's `.env` when it starts.
"""
import json
import os
import re
import shutil
import tomllib
from pathlib import Path
from typing import Any

from . import agent_tools, ai_apps, component_dependencies, library_versions
from .connections import LookupProblem
from .warehouse_recipe_service import read_env_file

TOOLS = {"knowledge_search_server", "knowledge_graph_search_server"}
_PASSWORD = re.compile(r"://[^/@\s:]*:[^/@\s]+@")
# Stores other computers can reach too, as long as their address isn't this one's.
_REACHABLE = {"qdrant", "pinecone", "pgvector", "s3vectors", "postgres", "neo4j", "memgraph", "falkordb", "arcadedb"}
_NEED_ADDRESS = {"qdrant"}  # without one it is this computer
# About one run and one person of the project, or a file of it. An app outside has none of these.
_INSIDE = ("_RUN_ID", "_SCOPE_USER")
_RECEIPTS = "_RECEIPTS_DB_PATH"


def name_for(project_name: str, asset: str) -> str:
    """What an app calls it. The project is in it, because two projects can both have a `docs`."""
    plain = [re.sub(r"[^a-z0-9]+", "-", x.lower()).strip("-") for x in (project_name, asset)]
    return "-".join(x for x in (plain[0][:24].strip("-"), plain[1][:36].strip("-")) if x) or "knowledge"


def _settings(server: dict[str, Any], saved: dict[str, str]) -> tuple[dict[str, str], dict[str, str]]:
    """(plain settings, settings that hold a secret: the name of the saved key each one is)"""
    plain, secret = {}, {}
    for k, v in (server.get("env") or {}).items():
        if not k.startswith("KNOWLEDGE_") or k.endswith(_INSIDE):
            continue
        same = next((n for n, s in saved.items() if s and s == v and ("://" in s or len(s) > 15) and not Path(s).is_absolute()), None)
        if same:
            secret[k] = same
        elif _PASSWORD.search(str(v)):
            raise LookupProblem("The address of its store has a password in it. Save that address as a key first, under Connections, so it isn't copied into other apps.")
        else:
            plain[k] = str(v)
    return plain, secret


def _start(module: str, secret: dict[str, str]) -> list[str]:
    if not secret:
        return ["-m", module]
    given = ", ".join(f"{k}=os.environ[{n!r}]" for k, n in secret.items())
    return ["-c", f"import os, runpy; os.environ.update({given}); runpy.run_module({module!r}, run_name='__main__', alter_sys=True)"]


def here(server: dict[str, Any], folder: Path, python: Path) -> dict[str, Any]:
    """What an app on this computer runs."""
    plain, secret = _settings(server, read_env_file(folder))
    args = _start(server["command"][2], secret)
    if (folder / ".env").is_file():
        args = ["-m", "dotenv", "-f", str(folder / ".env"), "run", "--", str(python), *args]
    return {"command": str(python), "args": args, "env": plain}


def why_only_here(server: dict[str, Any]) -> str | None:
    env = {k: str(v) for k, v in (server.get("env") or {}).items() if not k.endswith(_RECEIPTS)}
    provider = next((v for k, v in env.items() if k.endswith("_PROVIDER") and not k.endswith("_EMBED_PROVIDER")), "")
    at = next((v for k, v in env.items() if k.endswith(("_CONNECTION_STRING", "_URI", "_HOST"))), "")
    if provider not in _REACHABLE or env.get("KNOWLEDGE_SEARCH_DEMO_MODE") == "1":
        return "It is kept in a folder on this computer, so nobody else can reach it. Keep it in Postgres, Pinecone or Qdrant to share it."
    if re.search(r"localhost|127\.0\.0\.1|\[::1\]", at) or (provider in _NEED_ADDRESS and not at):
        return "Its store runs on this computer, so nobody else can reach it."
    return None


def there(server: dict[str, Any], component_id: str, attributes: dict[str, Any], folder: Path) -> dict[str, Any]:
    """What a teammate's app runs: the same server, fetched by uv, with their own keys."""
    plain, secret = _settings({**server, "env": {k: v for k, v in (server.get("env") or {}).items() if not k.endswith(_RECEIPTS)}}, read_env_file(folder))
    version = library_versions.installed_version(folder)
    needs = [f"dagster-community-components=={version}" if version else "dagster-community-components",
             *component_dependencies.requirements_for_config(component_id, {**attributes, "provider": server["env"].get("KNOWLEDGE_SEARCH_PROVIDER") or attributes.get("provider")}), "mcp"]
    keys = {*secret.values(), *(v for k, v in plain.items() if k.endswith("_ENV_VAR") and v)}
    return {"command": "uv", "args": ["run", "--no-project", "--python", "3.12", *(x for n in dict.fromkeys(needs) for x in ("--with", n)), "python", *_start(server["command"][2], secret)],
            "env": {**plain, **{k: f"YOUR {k}" for k in sorted(keys)}}}


# --- The apps -------------------------------------------------------------------------------------------------------------

def _json_servers(file: Path, key: str) -> dict[str, Any]:
    return ai_apps._relaxed(file.read_text(encoding="utf-8-sig")).get(key) or {}


def _claude_file() -> Path:
    place = os.environ.get("CLAUDE_CONFIG_DIR")
    return (Path(place) if place else Path.home()) / ".claude.json"


def _desktop_files() -> list[Path]:
    from ..api.mcp_server import claude_desktop_folders
    return [f / "claude_desktop_config.json" for f in claude_desktop_folders()]


def _change_desktop(name: str, entry: dict[str, Any] | None) -> None:
    for file in _desktop_files():
        if file.exists():
            shutil.copy2(file, file.with_name(file.name + ".before-designer"))
        if entry:
            ai_apps._put_in(file, "mcpServers", entry, name)
        else:
            ai_apps._take_out([file], lambda s: s["mcpServers"], name)


def _codex_servers() -> dict[str, Any]:
    return tomllib.loads((ai_apps._home("CODEX_HOME", ".codex") / "config.toml").read_text(encoding="utf-8-sig")).get("mcp_servers", {})


def _run(app: str, args: list[str]) -> None:
    done = ai_apps._run(ai_apps.find(app) or app, args)
    if done.returncode != 0:
        raise ValueError((done.stderr or done.stdout).strip()[-300:] or f"{APPS[app]['name']} didn't say why.")


APPS: dict[str, dict[str, Any]] = {
    "claude_desktop": {"name": "Claude", "again": "Quit Claude completely and open it again to use it.", "found": lambda: bool(_desktop_files()),
                       "servers": lambda: _json_servers(_desktop_files()[0], "mcpServers"),
                       "put": _change_desktop, "remove": lambda name: _change_desktop(name, None)},
    "claude": {"name": "Claude Code", "servers": lambda: _json_servers(_claude_file(), "mcpServers"),
               "put": lambda name, e: _run("claude", ["mcp", "add-json", "--scope", "user", name, json.dumps({"type": "stdio", **e})]),
               "remove": lambda name: _run("claude", ["mcp", "remove", "--scope", "user", name])},
    "vscode": {"name": "VS Code with GitHub Copilot", "servers": lambda: _json_servers(ai_apps._vscode_file(), "servers"),
               "put": lambda name, e: ai_apps._put_in(ai_apps._vscode_file(), "servers", {"type": "stdio", **e}, name),
               "remove": lambda name: ai_apps._take_out([ai_apps._vscode_file()], lambda s: s["servers"], name)},
    "cursor": {"name": "Grok Build (Cursor)", "servers": lambda: _json_servers(ai_apps._cursor_file(), "mcpServers"),
               "put": lambda name, e: ai_apps._put_in(ai_apps._cursor_file(), "mcpServers", e, name),
               "remove": lambda name: ai_apps._take_out([ai_apps._cursor_file()], lambda s: s["mcpServers"], name)},
    "codex": {"name": "Codex", "servers": _codex_servers,
              "put": lambda name, e: _run("codex", ["mcp", "add", name, *(x for k, v in e["env"].items() for x in ("--env", f"{k}={v}")), "--", e["command"], *e["args"]]),
              "remove": lambda name: _run("codex", ["mcp", "remove", name])},
    "hermes": {"name": "Hermes Agent", "servers": ai_apps._hermes_servers,
               "put": lambda name, e: ai_apps.hermes_put(name, [*(["--env", *(f"{k}={v}" for k, v in e["env"].items())] if e["env"] else []), "--", e["command"], *e["args"]], "y\n"),  # its --args loses everything after a -- of the command
               "remove": lambda name: _run("hermes", ["mcp", "remove", name])},
}


def _has(app: str, name: str) -> dict[str, Any] | None:
    try:
        return APPS[app]["servers"]().get(name)
    except (OSError, ValueError, AttributeError, IndexError, TypeError):
        return None  # no settings yet, or not ones we can read


def _same(had: dict[str, Any] | None, entry: dict[str, Any]) -> bool:
    return bool(had) and all((had.get(k) or type(entry[k])()) == entry[k] for k in ("command", "args", "env"))


def listed(name: str, entry: dict[str, Any]) -> list[dict[str, Any]]:
    """`old`: it is there with other settings, from before something about the knowledge base changed."""
    out = []
    for app, about in APPS.items():
        had = _has(app, name)
        out.append({"id": app, "name": about["name"], "found": about["found"]() if "found" in about else bool(ai_apps.find(app)),
                    "connected": _same(had, entry), "old": bool(had) and not _same(had, entry)})
    return out


def change(app: str, name: str, entry: dict[str, Any], connect: bool) -> str:
    """Adds it to an app, or takes it out, and says what to do next. ValueError says why that didn't work."""
    about = APPS[app]
    if not (about["found"]() if "found" in about else ai_apps.find(app)):
        raise ValueError(f"{about['name']} wasn't found on this computer.")
    if _has(app, name) is not None:
        about["remove"](name)
    if not connect:
        return f"Taken out of {about['name']}."
    about["put"](name, entry)
    if not _same(_has(app, name), entry):
        raise ValueError(f"{about['name']} didn't save it. Update {about['name']} and try again.")
    return f"Added to {about['name']}. " + about.get("again", "Start a new chat there to use it.")


def server_of(project: Any, tool: str, python: Path, folder: Path) -> tuple[dict[str, Any], str, dict[str, Any]]:
    """(the search server as agents get it, its component, its settings)"""
    c = next((c for c in project.components if (c.attributes or {}).get(agent_tools.SELF) == tool), None)
    component_id = {"KnowledgeSearchServerComponent": "knowledge_search_server", "KnowledgeGraphSearchServerComponent": "knowledge_graph_search_server"}.get(str(c.component_type).split(".")[-1]) if c else None
    if not component_id:
        raise LookupProblem("That knowledge base has no search tool yet.")
    defs = next(iter(sorted(folder.glob("src/*/defs"))), folder)
    answer = agent_tools._ask(python, folder, {"type": c.component_type, "attributes": dict(c.attributes), "key": tool, "only": "server", "defs": str(defs)})
    if "server" not in answer:
        raise LookupProblem(f"Its search tool couldn't be read: {answer.get('error')}")
    return answer["server"], component_id, dict(c.attributes)
