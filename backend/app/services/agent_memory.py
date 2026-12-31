"""What agents remember about the people they talk to, with the library's `agent_memory_tools`: one for the whole project, which any
agent can use as a tool. The facts are read and deleted with that component's own command line, wherever it keeps them."""
import json
import re
import subprocess
from pathlib import Path
from typing import Any

from ..core.uv_binary import project_subprocess_env
from .agent_asking import _kind, _put
from .plus_ready import ROOT, _on_disk
from .warehouse_recipe_service import read_env_file

COMPONENT, SERVER = "agent_memory_tools", "agent_memory"
HERE = "{{ project_root }}/agent_memory"
_MODULE = "dagster_community_components.assets.ai.agent_memory_tools.component"
# Who somebody is that no Slack or Teams message names: whoever runs the agent by hand.
_ME = "me"
# Which saved keys the store needs to sign in with, by how its address starts.
_KEYS = {"s3": "AWS_", "gs": "GOOGLE_", "gcs": "GOOGLE_", "az": "AZURE_", "abfs": "AZURE_", "abfss": "AZURE_"}


def can(folder: Path) -> bool:
    """This project's component library has what it takes."""
    from ..api.templates_registry import installed_component_schema_props
    return installed_component_schema_props(folder, COMPONENT, None) is not None


def memory_of(components: list[Any]) -> Any:
    return next((c for c in components if _kind(c) == "AgentMemoryTools" and (c.attributes or {}).get("mcp_server_resource_key")), None)


def _run(python: Path, folder: Path, attributes: dict[str, Any], *args: str) -> Any:
    """Asks the component. Raises ValueError with what went wrong."""
    settings = {"storage_uri": ROOT.sub(lambda _: str(folder), str(attributes.get("storage_uri") or "agent_memory")), "keep_days": attributes.get("keep_days")}
    try:
        done = subprocess.run([str(python), "-m", _MODULE, *args], cwd=str(folder), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
                              env={**project_subprocess_env(folder), **read_env_file(folder), "AGENT_MEMORY_SETTINGS": json.dumps(settings), "PYTHONIOENCODING": "utf-8"},
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        raise ValueError("The place where it is kept didn't answer in time.")
    if done.returncode:
        raise ValueError(f"What is remembered couldn't be read. {(done.stderr.strip().splitlines() or [''])[-1][:300]}")
    return json.loads(done.stdout.strip().splitlines()[-1])


def state(components: list[Any], python: Path, folder: Path) -> dict[str, Any]:
    has = memory_of(components)
    if has is None:
        return {"can": can(folder), "server": SERVER, "where": None, "here": False, "people": [], "problem": None}
    a = has.attributes or {}
    where, people, problem = str(a.get("storage_uri") or "agent_memory"), [], None
    try:
        people = _run(python, folder, a, "people")
    except ValueError as e:
        problem = str(e)
    return {"can": can(folder), "server": a["mcp_server_resource_key"], "where": where, "here": _on_disk(where), "people": people, "problem": problem}


async def save(project: Any, folder: Path, where: str | None = None) -> None:
    """Sets it up when the project has none, and says where to keep it. Raises ValueError in words for the person."""
    from ..core.project_files import find_defs_dir
    if not can(folder):
        raise ValueError("This project's component library can't do this yet. Update it first.")
    has = memory_of(project.components)
    if has is not None and where is None:
        return
    where = (where or "").strip() or HERE
    kind = where.split("://")[0].lower() if "://" in where else None
    if kind and kind not in _KEYS:
        raise ValueError("Use an address that starts with s3://, gs:// or az://, or leave it empty to keep it in the project's folder.")
    if kind is None and where != HERE and not Path(where).is_absolute():
        where = "{{ project_root }}/" + re.sub(r"^(\{\{\s*project_root\s*\}\}|\.)?[\\/]*", "", where)
    signs_in = sorted(k for k in read_env_file(folder) if kind and k.startswith(_KEYS[kind]))
    now = {k: v for k, v in (has.attributes or {}).items() if k != "mcp_extra_env_vars"} if has else {"resource_key": f"{SERVER}_tools", "mcp_server_resource_key": SERVER, "person": _ME}
    there = {c.id for c in project.components}
    name = has.id if has else next(n for n in (SERVER, *(f"{SERVER}_{i}" for i in range(2, 100))) if n not in there and find_defs_dir(folder, n) is None)
    await _put(project, COMPONENT, name, {**now, "storage_uri": where, **({"mcp_extra_env_vars": signs_in} if signs_in else {})})


def forget(components: list[Any], python: Path, folder: Path, person: str, fact: str | None = None) -> int:
    """Deletes one fact, or everything about this person."""
    has = memory_of(components)
    if has is None or not re.fullmatch(r"[0-9a-f]{32}", person) or (fact is not None and not re.fullmatch(r"\w{1,40}", fact)):
        raise ValueError("That isn't remembered any more.")
    return int(_run(python, folder, has.attributes or {}, "forget", person, *([fact] if fact else []))["deleted"])
