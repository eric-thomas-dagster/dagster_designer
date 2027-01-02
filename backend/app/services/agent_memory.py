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


# What each kind of address needs to be read, on Dagster+.
_PACKAGES = {"s3": "s3fs", "gs": "gcsfs", "gcs": "gcsfs", "az": "adlfs", "abfs": "adlfs", "abfss": "adlfs"}


def _there(files: dict[str, str]) -> dict[str, Any] | None:
    from .agent_change import _parts
    from .plus_receipts import _a, _kind as kind
    return next((_a(d) for text in files.values() for _, d in _parts(text) if isinstance(d, dict) and kind(d) == "AgentMemoryToolsComponent" and _a(d).get("mcp_server_resource_key")), None)


async def deployed(project: Any, location: str) -> dict[str, Any]:
    """The memory of a project on Dagster+, as its repository has it. What is in it can't be read from here."""
    from .plus_receipts import files_of
    has = _there(await files_of(project, location))
    return {"server": has["mcp_server_resource_key"] if has else SERVER, "where": str(has.get("storage_uri") or "") if has else None}


def together(files: dict[str, str], agent: str, steps: list[Any], where: str, keys: list[str]) -> tuple[dict[str, str], dict[str, tuple[str, dict[str, Any]]], list[str]]:
    """(files that change, steps to add, what it does in words): the agent with these steps, and the memory itself when there is none yet."""
    from .agent_change import in_file
    from .plus_change import ChangeError
    after: dict[str, str] = {}
    for path, text in files.items():
        if new := in_file(text, agent, [], lambda a: {**a, "steps": steps}):
            if new[0] != text:
                after[path] = new[0].replace("\n", "\r\n") if "\r\n" in text else new[0]
            break
    else:
        raise ChangeError(f"No file in this repository sets up '{agent}' on its own, so it can't be changed from here.")
    if _there(files) or not where:
        return after, {}, [f"Changes what {agent} remembers about the people it talks to."] if after else []
    return after, {SERVER: (COMPONENT, {"resource_key": f"{SERVER}_tools", "mcp_server_resource_key": SERVER, "person": _ME, "storage_uri": where, **({"mcp_extra_env_vars": keys} if keys else {})})}, [
        f"Lets {agent} remember the people it talks to. Each person has their own memory, kept in {where}."]


async def draft(project: Any, location: str, agent: str, steps: list[Any], where: str = "") -> dict[str, Any]:
    from .dagster_plus_client import SECRETS_QUERY, DagsterPlusError, query
    from .dagster_plus_token import project_token
    from .plus_change import ChangeError
    from .plus_receipts import drafted
    where = where.strip()
    kind = where.split("://")[0].lower() if "://" in where else None
    if where and kind not in _KEYS:
        raise ChangeError("Use an address that starts with s3://, gs:// or az://. A folder on Dagster+ is gone after each run.")
    keys: list[str] = []
    if kind:
        try:
            said = await query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project), SECRETS_QUERY, region=project.dagster_plus_region)
            keys = sorted({s["secretName"] for s in (said.get("secretsOrError") or {}).get("secrets") or []
                           if s["secretName"].startswith(_KEYS[kind]) and (not s.get("locationNames") or location in s["locationNames"])})
        except DagsterPlusError:
            pass  # without their names it can still sign in the way the deployment itself does
    return await drafted(project, location, lambda files: together(files, agent, steps, where, keys), packages=[_PACKAGES[kind]] if kind else None)
