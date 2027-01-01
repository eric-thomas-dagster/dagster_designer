"""Service for introspecting Dagster assets using dg CLI."""

import asyncio
import os
import json
import re
import shlex
import subprocess
from ..core.console_isolation import isolated_console_kwargs
import sys
import time
from pathlib import Path
from typing import Any, Dict, Tuple

from ..models.graph import GraphNode, GraphEdge
from ..models.project import Project
from ..core.config import settings
from ..core.uv_binary import venv_bin_path
from .codegen_service import CodegenService



def _vprint(*args, **kwargs):
    """Per-asset/per-component discovery chatter. It scaled with the catalog (~10 lines per asset: a 30k-asset
    project wrote 300k+ log lines per load), so it is opt-in: set DESIGNER_VERBOSE=1. Failures still print."""
    if os.environ.get("DESIGNER_VERBOSE"):
        print(*args, **kwargs)


def _normalize_tags(raw_tags: Any) -> list[str]:
    """Coerces `dg list defs --json`'s tag representation to plain strings.

    Every frontend consumer of node.data.tags (the tag filter dropdown, the
    search box, the asset detail page) assumes a string[] -- true for tags
    that come through as plain strings, but `dg list defs --json` can emit
    them as {"key": ..., "value": ...} objects instead (confirmed against a
    real project with tags like {"key": "compute_platform", "value":
    "databricks"}). Rendering one of those directly as a React child
    crashes the whole graph view with "Objects are not valid as a React
    child" and no error boundary catches it -- reproduced live importing
    eric-thomas-dagster/Yellow_Taxi_Orchestration_PoC. Normalizing once
    here, at the boundary where this data enters our own model, means every
    downstream consumer keeps the string[] contract it already assumes
    instead of needing its own defensive handling.
    """
    normalized: list[str] = []
    for t in raw_tags or []:
        if isinstance(t, str):
            normalized.append(t)
        elif isinstance(t, dict):
            key = t.get("key", "")
            value = t.get("value", "")
            normalized.append(f"{key}:{value}" if value else key)
        elif t is not None:
            normalized.append(str(t))
    return normalized


def _normalize_owners(raw_owners: Any) -> list[str]:
    """Coerces `dg list defs --json`'s owner representation to plain strings.

    Same bug class as _normalize_tags: every frontend consumer of
    node.data.owners assumes a string[] (AssetNode's tooltip does
    data.owners.join(', ')), but `dg list defs --json` can emit owners as
    {"email": ...} objects instead of plain "user@example.com" strings
    (confirmed against a real project, eric-thomas-dagster/
    chicago_bulls_analytics, whose defs.yaml declares owners this way).
    PillList and other components render each owner directly as a React
    child, so an un-normalized object crashes the whole view the same way
    un-normalized tags did -- assets were generated correctly on the
    backend (confirmed via the saved project JSON) but nothing rendered.
    """
    normalized: list[str] = []
    for o in raw_owners or []:
        if isinstance(o, str):
            normalized.append(o)
        elif isinstance(o, dict):
            if o.get("email"):
                normalized.append(o["email"])
            elif o.get("team"):
                normalized.append(f"team:{o['team']}")
            else:
                value = next(iter(o.values()), "")
                if value:
                    normalized.append(str(value))
        elif o is not None:
            normalized.append(str(o))
    return normalized


def _load_yaml_document_at_line(yaml_path: "Path", target_line: int | None) -> tuple[dict | None, int, int]:
    """Loads the specific YAML document containing `target_line` from a file
    that may hold several `---`-separated documents.

    `dg` supports multiple component instances in one defs.yaml separated by
    `---` (confirmed live: a real project's defs/ingestion/sftp/defs.yaml
    holds 3 -- dg's own error output showed "defs.yaml[0]" / "[1]" / "[2]").
    Every caller here only had a plain `yaml.safe_load()`, which raises
    "expected a single document in the stream" on any such file --
    confirmed live, this silently killed component_id/component_type/
    component_attributes for every asset from a multi-instance file (sftp,
    fivetran, tableau, hightouch), while a project's single-instance files
    (nba_stats) worked fine and masked the bug for those assets only.

    `target_line` is the line number carried on the asset's own `source`
    field (e.g. "defs.yaml:48") -- since dg's own `[N]` indexing implies
    each asset's source line falls within its own component's document,
    picking whichever document's start line is the closest one at or before
    `target_line` recovers the right instance without needing dg's own
    internal indexing.

    Returns (document, doc_index, doc_count) -- callers use doc_index to
    build a per-instance-unique id (e.g. "ingestion/sftp[1]", matching dg's
    own convention) instead of one shared id per FILE, which would wrongly
    merge multiple distinct component instances in the same file into one.
    """
    import yaml

    with open(yaml_path, "r") as f:
        content = f.read()

    docs = list(yaml.safe_load_all(content))
    if not docs:
        return None, 0, 0
    if target_line is None or len(docs) == 1:
        return docs[0], 0, len(docs)

    doc_start_lines = [node.start_mark.line + 1 for node in yaml.compose_all(content)]
    chosen_idx = 0
    for i, start_line in enumerate(doc_start_lines):
        if start_line <= target_line:
            chosen_idx = i
        else:
            break
    return docs[chosen_idx], chosen_idx, len(docs)


from . import definitions_disk_cache, warm_defs



def decode_tool_output(data: bytes) -> str:
    """Text from a project tool's stdout/stderr: UTF-8, or the Windows ANSI code page an older tool may still write in
    (a stray cp1252 byte must not turn a good `dg list defs` into a failure)."""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")

# Simple in-memory cache for asset introspection to avoid re-running slow dg list defs
# Cache structure: {project_id: (timestamp, assets_data)}
_assets_cache: Dict[str, Tuple[float, dict]] = {}
CACHE_TTL_SECONDS = 60  # Cache results for 60 seconds (increased from 10s for better performance)
# The fingerprint of the files each of them was read from (see definitions_disk_cache).
_read_from: Dict[str, str] = {}
# A refresh this soon after the project was read, with the same files, uses that. Later it reads again: what a project makes
# can also depend on things outside it (a database, an API).
JUST_READ_SECONDS = 20


def _still_true(project_id: str, found: str) -> "dict | None":
    entry = _assets_cache.get(project_id)
    if entry and _read_from.get(project_id) == found and time.time() - entry[0] < CACHE_TTL_SECONDS:
        print(f"[Asset Introspection] Project {project_id} has not changed since it was read", flush=True)
        return entry[1]
    return None


def remember_read(project_id: str, project_dir: Path, data: dict, found: str, load_seconds: "float | None" = None) -> None:
    """`found`: the project's files as they were when the load began. A change made since then doesn't match it."""
    _assets_cache[project_id] = (time.time(), data)
    _read_from[project_id] = found
    definitions_disk_cache.store(project_id, project_dir, data, load_seconds, fingerprint=found)

# Lock to prevent multiple simultaneous dg list defs calls for the same project
# This prevents the race condition where lineage and automations both try to run dg list defs
_introspection_locks: Dict[str, asyncio.Lock] = {}

# Shared "did the last real `dg list defs` invocation for this project
# succeed" outcome, populated by _run_dg_list_defs[_async] on EVERY call
# (success or failure) -- independent of _assets_cache, which only stores
# parsed JSON and is deliberately CLEARED by callers (regenerate-assets,
# validate_project_defs_async) that want a guaranteed-fresh result rather
# than stale pre-write data. POST /projects/{id}/validate consults this
# short-TTL cache so a validate() called right after a regenerate-assets
# (or another validate) a moment earlier -- the common case for every
# validate-then-rollback write path in the app -- doesn't pay for a
# second, fully redundant `dg list defs` subprocess: it's the exact same
# all-or-nothing definitions load either way (see
# validate_project_defs_async's own docstring). Short TTL so a genuinely
# separate, later validation (e.g. the user clicking "Validate Project"
# on its own) still gets a real, fresh check.
_last_run_result: Dict[str, Tuple[float, bool, str | None, str | None]] = {}
LAST_RUN_RESULT_TTL_SECONDS = 8


# Paths whose changes can't affect whether the project's definitions load.
_NON_DEFINITION_PREFIXES = ("data/", ".venv/", "venv/", ".designer_dagster_home/", "logs/", "node_modules/", ".git/")


def is_definition_affecting_path(rel_path: str) -> bool:
    """True if editing this project-relative file could change what `dg list defs`
    sees (source, YAML, pyproject, dbt files...), as opposed to data/venv/cache files."""
    p = rel_path.replace("\\", "/")
    if p.startswith("./"):
        p = p[2:]
    return not (p.startswith(_NON_DEFINITION_PREFIXES) or "/__pycache__/" in f"/{p}" or p.endswith(".pyc"))


def invalidate_project_caches(project_id: str) -> None:
    """Drop every cached view of a project's definitions/validation so the next
    read re-runs `dg list defs`. Call after anything on disk changes -- a file
    saved in the code editor, an AI fix being kept or undone, etc. Without this a
    just-edited project kept reporting its OLD validation result for up to a minute."""
    _assets_cache.pop(project_id, None)
    _last_run_result.pop(project_id, None)
    definitions_disk_cache.clear(project_id)
    try:
        from ..api.primitives import _definitions_cache
        _definitions_cache.pop(project_id, None)
    except Exception:
        pass


# Delays before re-running `dg list defs` after a TRANSIENT failure (see below).
TRANSIENT_RETRY_DELAYS = (2.0, 4.0, 6.0)


def is_transient_state_race(output: str | None) -> bool:
    """True if a failed `dg list defs` hit a known, self-healing race rather than a real
    error in the project. Dagster's dbt component stages a copy of the dbt project under
    defs/.local_defs_state and refreshes it (delete + re-copy) whenever a process loads the
    code location. The auto-started `dg dev` does that on every file save, so a `dg list defs`
    that runs at the same moment can find files missing mid-refresh (FileNotFoundError on
    .local_defs_state, or DagsterDbtProjectYmlFileNotFoundError). Moments later it works,
    but the user was shown 'Project validation failed' in between. Real errors never match."""
    s = output or ""
    if "DagsterDbtProjectYmlFileNotFoundError" in s:
        return True
    return ".local_defs_state" in s and ("FileNotFoundError" in s or "No such file or directory" in s)


# When the user last saved a change to each project. A check that began before that says nothing about the change.
_changed_at: Dict[str, float] = {}


def note_project_changed(project_id: str) -> None:
    _changed_at[project_id] = time.time()
    _last_run_result.pop(project_id, None)


def record_last_run_result(project_id: str, valid: bool, error: str | None, started: float | None = None,
                           found: str | None = None) -> None:
    if started is not None and started < _changed_at.get(project_id, 0):
        return
    _last_run_result[project_id] = (time.time(), valid, error, found)
    if valid:
        from . import dagster_reload
        dagster_reload.project_checked(project_id)


def get_recent_run_result(project_id: str, max_age: float = LAST_RUN_RESULT_TTL_SECONDS,
                          found: str | None = None) -> "Tuple[bool, str | None] | None":
    """Returns (valid, error) from the last `dg list defs` invocation for
    this project if it finished within `max_age` seconds, else None. `found`: the project's files now;
    a result from other files doesn't count, whoever changed them."""
    entry = _last_run_result.get(project_id)
    if not entry:
        return None
    timestamp, valid, error, read_from = entry
    if found and read_from and found != read_from:
        return None
    if time.time() - timestamp > max_age:
        return None
    return valid, error


def get_project_defs_lock(project_id: str) -> asyncio.Lock:
    """The same per-project lock _run_dg_list_defs_async uses, exposed for
    other subprocess-spawning endpoints (asset preview, partition info,
    config schema, ...) that load a project's defs the same way.

    A state-backed component (e.g. dagster-dbt's manifest-refresh
    mechanism) writes to a shared on-disk cache the first time -- or
    whenever the target changes -- defs get built for a given project. Two
    of these subprocess calls landing concurrently (introspection refreshing
    defs while a user clicks into an asset's preview, say) can race on that
    same cache with no coordination between them at all, since each is an
    independent subprocess Designer doesn't otherwise synchronize. Sharing
    this one lock across every such call site serializes them the same way
    introspection already serializes against itself.
    """
    if project_id not in _introspection_locks:
        _introspection_locks[project_id] = asyncio.Lock()
    return _introspection_locks[project_id]



_INSTALLED_SCHEMA_INDEX: dict[str, dict[str, Path]] = {}


def find_installed_component_schema(project_dir: Path, component_type: str) -> Path | None:
    """schema.json of a community component that is installed as a package in the project's venv.

    The package's own class registry answers for nearly all of them. Otherwise the class name is looked up in an index
    of every schema.json under the package, built once per package location."""
    if not component_type or "." not in component_type:
        return None
    package, class_name = component_type.split(".")[0], component_type.rsplit(".", 1)[1]
    if package == "dagster_community_components":
        from .component_type_resolver import package_schema_path
        found = package_schema_path(project_dir, component_type)
        if found:
            return found
    venv = project_dir / ".venv"
    # Windows venvs use Lib/site-packages, with no python version folder.
    for site in [*sorted((venv / "lib").glob("python*/site-packages")), venv / "Lib" / "site-packages"]:
        pkg_dir = site / package
        if not pkg_dir.is_dir():
            continue
        key = str(pkg_dir)
        index = _INSTALLED_SCHEMA_INDEX.get(key)
        if index is None:
            index = {}
            for schema in pkg_dir.rglob("schema.json"):
                try:
                    declared = json.loads(schema.read_text(encoding="utf-8")).get("component_type", "")
                except Exception:
                    continue
                if declared:
                    index.setdefault(declared.rsplit(".", 1)[-1], schema)
            _INSTALLED_SCHEMA_INDEX[key] = index
        return index.get(class_name)
    return None

def dbt_project_made(source: str, project: Any) -> bool:
    """Whether a dbt model, by where dagster says its SQL is, comes from this dbt project (a component's `project`). The SQL is either in
    the project itself or in the copy Dagster keeps, whose folder has the project's name, or its repository's address, in it."""
    where = (project.get("project_dir") or project.get("repo_url")) if isinstance(project, dict) else project
    folder = str(where or "").replace("\\", "/").rstrip("/")
    if not folder or not source:
        return False
    name = folder.rsplit("/", 1)[-1]
    plain = lambda text: re.sub(r"[\W_]+", "_", text)  # noqa: E731  (Dagster writes two _ for every sign)
    copy = re.search(r"/\.local_defs_state/[^/]*?DbtProjectComponent__(.+?)__/", source)
    if not copy:
        return f"/{name}/" in f"/{source}"
    inside = str(project.get("repo_relative_path") or "").strip("./") if isinstance(project, dict) and project.get("repo_url") else ""
    if inside and f"/project/{inside}/" not in source:  # one repository can hold several dbt projects
        return False
    return plain(copy[1]) in {plain(folder), plain(name), plain(Path(name).stem)}


class AssetIntrospectionService:
    """Service for discovering assets from Dagster components."""

    def __init__(self):
        self.codegen_service = CodegenService()

    def clear_cache(self, project_id: str) -> None:
        """Clear the asset introspection cache for a specific project."""
        definitions_disk_cache.clear(project_id)
        if project_id in _assets_cache:
            del _assets_cache[project_id]
            print(f"[Asset Introspection] Cleared cache for project {project_id}", flush=True)

    async def validate_project_defs_async(self, project: Project, tail_lines: "int | None" = 30) -> "tuple[bool, str | None]":
        """Confirm the project's definitions still load cleanly, by
        running the exact same `dg list defs` that normal introspection
        uses -- it has to fully LOAD the defs tree to list it, so a
        failure here means the SAME thing a failure would mean to a real
        `dg check defs`/the Dagster webserver: Dagster's definitions
        loading is all-or-nothing, so even one small, unrelated mistake
        (a bad selector, a typo'd asset key, invalid YAML) breaks loading
        of the ENTIRE project, not just the thing being edited -- this
        was confirmed directly, more than once, this session (one project
        crashed entirely from a single stale post_processing target left
        over from much-earlier data).

        Call this as a pre-flight check right before a mutating save is
        considered final (e.g. before a config dialog closes), so a
        mistake is caught and can be reported back immediately instead of
        silently corrupting the project until the next time someone tries
        to open it.

        Clears the cache first -- `_run_dg_list_defs_async` otherwise may
        return a result cached from BEFORE whatever change is being
        validated, defeating the whole point of calling this right after
        a write. Returns (True, None) on success, (False, <error tail>)
        on failure. If the project has no .venv yet (e.g. still
        installing dependencies), there's nothing to validate against --
        returns (True, None) rather than blocking on an unrelated state.
        """
        project_dir = self._get_project_dir(project)
        if not (project_dir / ".venv").exists():
            return True, None

        self.clear_cache(project.id)
        try:
            await self._run_dg_list_defs_async(project, project_dir)
            return True, None
        except RuntimeError as e:
            # The last ~30 lines tend to have the actual exception message
            # -- dg's own tree-build trace before it can run long (see
            # e.g. the ComponentTreeException examples surfaced this
            # session), so keep the TAIL, not the head.
            lines = str(e).strip().splitlines()
            error_tail = "\n".join(lines if tail_lines is None else lines[-tail_lines:])
            self.clear_cache(project.id)
            return False, error_tail
        # What this read is kept: it only counts while the project's files are the ones it was read from, and the page
        # that asks next would otherwise load the whole project once more.

    def _is_running(self, project_id: str) -> bool:
        """Check if asset introspection is currently running for a project."""
        if project_id not in _introspection_locks:
            return False
        lock = _introspection_locks[project_id]
        return lock.locked()

    def _get_project_dir(self, project: Project) -> Path:
        """Get the directory path for a project.

        Uses the sanitized directory_name if available, otherwise falls back to project.id
        for backwards compatibility with old projects.
        """
        if project.directory_name:
            return settings.projects_dir / project.directory_name
        return settings.projects_dir / project.id

    def get_assets_for_project(self, project: Project, recalculate_layout: bool = False) -> tuple[list[GraphNode], list[GraphEdge]]:
        """Get assets and dependencies for a project by running dg list defs.

        Args:
            project: Project to introspect
            recalculate_layout: If True, recalculates all node positions instead of preserving existing ones

        Returns:
            Tuple of (asset_nodes, asset_edges)
        """
        # First, generate the Dagster code
        project_dir = self._get_project_dir(project)

        try:
            # Components are already scaffolded during project creation
            # Just run dg list defs to get assets
            assets_data = self._run_dg_list_defs(project, project_dir)

            # Build a map of existing node positions (unless we're recalculating)
            existing_positions = {}
            if not recalculate_layout and project.graph and project.graph.nodes:
                for node in project.graph.nodes:
                    existing_positions[node.id] = node.position

            # Parse assets and create nodes/edges
            nodes, edges = self._parse_assets_data(assets_data, project, existing_positions)

            # Mark which edges are custom (from custom_lineage)
            custom_edge_keys = set()
            for custom_edge in project.custom_lineage:
                # Convert asset keys to node IDs
                source_id = custom_edge.source.replace("/", "_")
                target_id = custom_edge.target.replace("/", "_")
                custom_edge_keys.add((source_id, target_id))

            # Mark edges as custom
            custom_count = 0
            for edge in edges:
                if (edge.source, edge.target) in custom_edge_keys:
                    edge.is_custom = True
                    custom_count += 1

            if custom_count > 0:
                print(f"[Custom Lineage] Marked {custom_count} edge(s) as custom", flush=True)

            return nodes, edges

        except Exception as e:
            print(f"❌ Error introspecting assets: {e}", flush=True)
            import traceback
            traceback.print_exc()
            # Re-raise the exception so the API can report it properly
            raise

    def _run_dg_list_defs(self, project: Project, project_dir: Path) -> dict[str, Any]:
        """Run dg list defs command and return parsed JSON output.

        Args:
            project: The project to introspect
            project_dir: Directory containing the Dagster project

        Returns:
            Parsed JSON data from dg list defs
        """
        found = definitions_disk_cache.project_fingerprint(project_dir)
        if (kept := _still_true(project.id, found)) is not None:
            return kept

        stored = definitions_disk_cache.load(project.id, project_dir, None, found)
        if stored is not None:
            print(f"[Asset Introspection] Using the saved definitions for project {project.id} (project files unchanged)", flush=True)
            _assets_cache[project.id] = (time.time(), stored)
            _read_from[project.id] = found
            return stored

        load_started = time.time()
        # Get the path to dg in the project's virtualenv
        venv_dir = project_dir / ".venv"
        dg_path = venv_bin_path(venv_dir, "dg")

        # Fall back to system dg if venv doesn't exist
        if not dg_path.exists():
            print(f"Project virtualenv dg not found at {dg_path}, falling back to system dg")
            dg_cmd = "dg"
        else:
            dg_cmd = str(dg_path)

        try:
            # If using project venv, we need to activate it first
            if dg_path.exists():
                # Call the venv's own dg binary directly rather than
                # `bash -c "source venv/bin/activate && dg ..."` -- bash
                # doesn't exist on Windows at all, and "activating" is
                # unnecessary anyway: a venv's own console scripts already
                # resolve their environment correctly when invoked by full
                # path. Passing args as a list also sidesteps the shell
                # quoting this used to need for paths containing spaces
                # (this app's own install path,
                # /Applications/Dagster Designer.app/..., and the default
                # projects folder, ~/Documents/Dagster Designer/...).
                # See core.uv_binary.project_subprocess_env's docstring for
                # why VIRTUAL_ENV/PATH must point at the PROJECT's own venv
                # rather than just being dropped.
                from ..core.uv_binary import project_subprocess_env
                run_env = project_subprocess_env(project_dir.absolute(), fast_load=True)
                print(f"[Asset Introspection] Running dg list defs for project {project.id}...", flush=True)
                result = subprocess.run(
                    [str(dg_path.resolve()), "list", "defs", "--json"],
                    cwd=str(project_dir.resolve()),
                    env=run_env,
                    capture_output=True,
                    text=True,
                    encoding="utf-8", errors="replace",  # dg prints UTF-8 (table borders, …); the Windows default cp1252 left stdout None
                    check=True,
                    timeout=180,  # 180 seconds for massive dbt projects
                    **isolated_console_kwargs(),
                )
                print(f"[Asset Introspection] Command completed successfully", flush=True)
            else:
                # Fallback to system dg (already in PATH)
                print(f"[Asset Introspection] Running dg list defs for project {project.id}...", flush=True)
                result = subprocess.run(
                    [dg_cmd, "list", "defs", "--json"],
                    cwd=project_dir,
                    capture_output=True,
                    text=True,
                    encoding="utf-8", errors="replace",  # dg prints UTF-8 (table borders, …); the Windows default cp1252 left stdout None
                    check=True,
                    timeout=180,  # 180 seconds for massive dbt projects
                    **isolated_console_kwargs(),
                )
                print(f"[Asset Introspection] Command completed successfully", flush=True)

            # Parse and cache the results
            assets_data = json.loads(result.stdout)
            load_seconds = time.time() - load_started
            print(f"[Asset Introspection] dg list defs took {load_seconds:.1f}s for project {project.id}", flush=True)
            remember_read(project.id, project_dir, assets_data, found, load_seconds)
            print(f"[Asset Introspection] Cached results for project {project.id}", flush=True)

            return assets_data

        except subprocess.CalledProcessError as e:
            error_msg = f"dg list defs failed with return code {e.returncode}"
            if e.stderr:
                error_msg += f"\nStderr: {e.stderr}"
            if e.stdout:
                error_msg += f"\nStdout: {e.stdout}"
            print(f"❌ {error_msg}", flush=True)
            raise RuntimeError(error_msg) from e
        except subprocess.TimeoutExpired:
            error_msg = "dg list defs timed out after 30 seconds"
            print(f"❌ {error_msg}", flush=True)
            raise RuntimeError(error_msg)
        except json.JSONDecodeError as e:
            error_msg = f"Failed to parse dg list defs output: {e}"
            print(f"❌ {error_msg}", flush=True)
            raise RuntimeError(error_msg) from e

    async def _run_dg_list_defs_async(self, project: Project, project_dir: Path) -> dict[str, Any]:
        """Run dg list defs command asynchronously (non-blocking).

        Uses a lock to prevent multiple simultaneous calls for the same project.

        Args:
            project: The project to introspect
            project_dir: Directory containing the Dagster project

        Returns:
            Parsed JSON data from dg list defs
        """
        # What was read counts while the project's files are still the ones it was read from.
        found = await asyncio.to_thread(definitions_disk_cache.project_fingerprint, project_dir)
        if (kept := _still_true(project.id, found)) is not None:
            return kept

        # Get or create a lock for this project
        if project.id not in _introspection_locks:
            _introspection_locks[project.id] = asyncio.Lock()

        lock = _introspection_locks[project.id]

        # Acquire the lock to prevent multiple simultaneous dg list defs calls
        async with lock:
            # Again: another call may have read it, or the files may have changed, while this one waited.
            found = await asyncio.to_thread(definitions_disk_cache.project_fingerprint, project_dir)
            if (kept := _still_true(project.id, found)) is not None:
                return kept

            stored = await asyncio.to_thread(definitions_disk_cache.load, project.id, project_dir, None, found)
            if stored is not None:
                print(f"[Asset Introspection] Using the saved definitions for project {project.id} (project files unchanged)", flush=True)
                _assets_cache[project.id] = (time.time(), stored)
                _read_from[project.id] = found
                record_last_run_result(project.id, True, None, found=found)
                return stored

            load_started = time.time()
            # Get the path to dg in the project's virtualenv
            venv_dir = project_dir / ".venv"
            dg_path = venv_bin_path(venv_dir, "dg")

            # Fall back to system dg if venv doesn't exist
            if not dg_path.exists():
                print(f"Project virtualenv dg not found at {dg_path}, falling back to system dg")
                dg_cmd = "dg"
            else:
                dg_cmd = str(dg_path.resolve())

            try:
                print(f"[Asset Introspection] Running dg list defs ASYNC for project {project.id}...", flush=True)

                # Determine working directory - use subdirectory if Dagster package is there
                work_dir = project_dir
                if project.dagster_package_subdir:
                    work_dir = project_dir / project.dagster_package_subdir
                    print(f"[Asset Introspection] Running from subdirectory: {project.dagster_package_subdir}/", flush=True)

                # Call dg's own resolved binary path directly rather than
                # activating the venv through a shell -- a venv console
                # script already resolves its own environment correctly
                # when invoked by full path, and `export`/`unset` are bash
                # builtins that don't exist under cmd.exe, which is what
                # create_subprocess_shell runs on Windows. That mismatch
                # made this async path fail near-instantly there (unlike a
                # genuine timeout), which is what made "Generating assets"
                # never succeed and the definitions endpoint fall back
                # immediately instead of actually introspecting anything.
                # See core.uv_binary.project_subprocess_env's docstring.
                from ..core.uv_binary import project_subprocess_env
                run_env = project_subprocess_env(project_dir.absolute(), fast_load=True)
                # A process that has already done the slow start-up, if there is one. Anything but a clean load is
                # done again the ordinary way below, so an error is always dg's own.
                stdout = proc = None
                warm = await asyncio.to_thread(warm_defs.take, project_dir, work_dir, run_env)
                if warm is not None:
                    try:
                        done = await asyncio.to_thread(warm.run, 180.0)
                        if done.returncode == 0:
                            stdout = done.stdout
                    except Exception as e:  # noqa: BLE001
                        print(f"[Asset Introspection] warm load failed, running dg instead: {e}", flush=True)
                for attempt in range(len(TRANSIENT_RETRY_DELAYS) + 1 if stdout is None else 0):
                    proc = await asyncio.create_subprocess_exec(
                        dg_cmd, "list", "defs", "--json",
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                        cwd=str(work_dir.resolve()),
                        env=run_env,
                        **isolated_console_kwargs(),
                    )

                    # Wait for completion with timeout
                    try:
                        stdout, stderr = await asyncio.wait_for(
                            proc.communicate(),
                            timeout=180.0  # 180 second timeout for massive dbt projects
                        )
                    except asyncio.TimeoutError:
                        proc.kill()
                        await proc.wait()
                        error_msg = "dg list defs timed out after 180 seconds"
                        print(f"❌ {error_msg}", flush=True)
                        record_last_run_result(project.id, False, error_msg, load_started, found)
                        raise RuntimeError(error_msg)
                    if (
                        proc.returncode != 0
                        and attempt < len(TRANSIENT_RETRY_DELAYS)
                        and is_transient_state_race(stderr.decode(errors="replace") + stdout.decode(errors="replace"))
                    ):
                        delay = TRANSIENT_RETRY_DELAYS[attempt]
                        print(f"[Asset Introspection] dg list defs hit a transient dbt-state race for project {project.id}; retrying in {delay:.0f}s", flush=True)
                        await asyncio.sleep(delay)
                        continue
                    break

                if proc is not None and proc.returncode != 0:
                    error_msg = f"dg list defs failed with return code {proc.returncode}"
                    if stderr:
                        error_msg += f"\nStderr: {decode_tool_output(stderr)}"
                    if stdout:
                        error_msg += f"\nStdout: {decode_tool_output(stdout)}"
                    print(f"❌ {error_msg}", flush=True)
                    record_last_run_result(project.id, False, error_msg, load_started, found)
                    raise RuntimeError(error_msg)

                print(f"[Asset Introspection] Command completed successfully", flush=True)

                # Parse and cache the results
                assets_data = json.loads(decode_tool_output(stdout))
                load_seconds = time.time() - load_started
                print(f"[Asset Introspection] dg list defs took {load_seconds:.1f}s for project {project.id}", flush=True)
                await asyncio.to_thread(remember_read, project.id, project_dir, assets_data, found, load_seconds)
                record_last_run_result(project.id, True, None, load_started, found)
                print(f"[Asset Introspection] Cached results for project {project.id}", flush=True)

                return assets_data

            except json.JSONDecodeError as e:
                error_msg = f"Failed to parse dg list defs output: {e}"
                print(f"❌ {error_msg}", flush=True)
                record_last_run_result(project.id, False, error_msg, load_started, found)
                raise RuntimeError(error_msg) from e

    async def get_assets_for_project_async(self, project: Project, recalculate_layout: bool = False) -> tuple[list[GraphNode], list[GraphEdge]]:
        """Async version of get_assets_for_project. Non-blocking!

        Args:
            project: Project to introspect (will be modified to store discovered primitives)
            recalculate_layout: If True, recalculates all node positions instead of preserving existing ones

        Returns:
            Tuple of (asset_nodes, asset_edges)
        """
        # First, generate the Dagster code
        project_dir = self._get_project_dir(project)

        try:
            # Run dg list defs asynchronously (non-blocking)
            assets_data = await self._run_dg_list_defs_async(project, project_dir)

            # Build a map of existing node positions (unless we're recalculating)
            existing_positions = {}
            if not recalculate_layout and project.graph and project.graph.nodes:
                for node in project.graph.nodes:
                    existing_positions[node.id] = node.position

            # Parse assets and create nodes/edges
            nodes, edges = self._parse_assets_data(assets_data, project, existing_positions)

            # Store discovered primitives (schedules/sensors/jobs) in project
            # These will be saved to the project JSON for instant loading
            project.discovered_primitives = {
                "schedules": assets_data.get("schedules", []),
                "sensors": assets_data.get("sensors", []),
                "jobs": assets_data.get("jobs", []),
            }
            print(f"[Asset Introspection] Stored {len(project.discovered_primitives.get('schedules', []))} schedules, "
                  f"{len(project.discovered_primitives.get('sensors', []))} sensors, "
                  f"{len(project.discovered_primitives.get('jobs', []))} jobs", flush=True)

            # Mark which edges are custom (from custom_lineage)
            custom_edge_keys = set()
            for custom_edge in project.custom_lineage:
                # Convert asset keys to node IDs
                source_id = custom_edge.source.replace("/", "_")
                target_id = custom_edge.target.replace("/", "_")
                custom_edge_keys.add((source_id, target_id))

            # Mark edges as custom
            custom_count = 0
            for edge in edges:
                if (edge.source, edge.target) in custom_edge_keys:
                    edge.is_custom = True
                    custom_count += 1

            if custom_count > 0:
                print(f"[Custom Lineage] Marked {custom_count} edge(s) as custom", flush=True)

            return nodes, edges

        except Exception as e:
            print(f"❌ Error introspecting assets: {e}", flush=True)
            import traceback
            traceback.print_exc()
            # Re-raise the exception so the API can report it properly
            raise

    def _parse_assets_data(
        self,
        assets_data: dict[str, Any],
        project: Project,
        existing_positions: dict[str, dict[str, float]] = None
    ) -> tuple[list[GraphNode], list[GraphEdge]]:
        """Parse dg list defs output into GraphNodes and GraphEdges.

        Args:
            assets_data: Output from dg list defs --json
            project: Project these assets belong to
            existing_positions: Map of node_id -> position dict to preserve positions

        Returns:
            Tuple of (nodes, edges)
        """
        if existing_positions is None:
            existing_positions = {}
        nodes = []
        edges = []

        # Get project directory for finding Python asset files
        project_dir = self._get_project_dir(project)

        # Extract assets and asset checks from the data structure
        assets = assets_data.get("assets", [])
        asset_checks = assets_data.get("asset_checks", [])

        # Normalize dg list defs field names — dg CLI renamed fields.
        # Older code expects: key, deps, group.
        # New dg emits: asset_key, dependency_keys, group_name.
        # Backfill the legacy names so downstream code doesn't need to change.
        for asset in assets:
            if "key" not in asset and "asset_key" in asset:
                asset["key"] = asset["asset_key"]
            if "deps" not in asset and "dependency_keys" in asset:
                asset["deps"] = asset["dependency_keys"]
            if "group" not in asset and "group_name" in asset:
                asset["group"] = asset["group_name"]

        # Create a mapping of asset key to checks
        checks_by_asset = {}
        for check in asset_checks:
            asset_key = check.get("asset_key")
            if asset_key:
                if asset_key not in checks_by_asset:
                    checks_by_asset[asset_key] = []
                checks_by_asset[asset_key].append({
                    "name": check.get("name"),
                    "key": check.get("key"),
                    "description": check.get("description"),
                    "source": check.get("source"),
                })

        # Cross-reference jobs → assets and schedules/sensors → job → assets.
        # Result: per-asset lists of primitive names so the UI can badge them.
        jobs_data = assets_data.get("jobs", []) or []
        schedules_data = assets_data.get("schedules", []) or []
        sensors_data = assets_data.get("sensors", []) or []

        jobs_by_asset: dict[str, list[str]] = {}
        for j in jobs_data:
            j_name = j.get("name")
            if not j_name:
                continue
            for asset_key in (j.get("asset_selection") or []):
                jobs_by_asset.setdefault(asset_key, []).append(j_name)

        # A schedule targets an asset if its job targets that asset,
        # or if the schedule has its own asset_selection.
        job_to_schedules: dict[str, list[str]] = {}
        schedule_direct_assets: dict[str, list[str]] = {}
        for s in schedules_data:
            s_name = s.get("name")
            if not s_name:
                continue
            j_name = s.get("job_name")
            if j_name:
                job_to_schedules.setdefault(j_name, []).append(s_name)
            for asset_key in (s.get("asset_selection") or []):
                schedule_direct_assets.setdefault(asset_key, []).append(s_name)

        # Same idea for sensors.
        job_to_sensors: dict[str, list[str]] = {}
        sensor_direct_assets: dict[str, list[str]] = {}
        for s in sensors_data:
            s_name = s.get("name")
            if not s_name:
                continue
            j_name = s.get("job_name") or s.get("monitored_job_name")
            if j_name:
                job_to_sensors.setdefault(j_name, []).append(s_name)
            for asset_key in (s.get("asset_selection") or []):
                sensor_direct_assets.setdefault(asset_key, []).append(s_name)

        def _schedules_for(asset_key: str) -> list[str]:
            names = list(schedule_direct_assets.get(asset_key, []))
            for j_name in jobs_by_asset.get(asset_key, []):
                names.extend(job_to_schedules.get(j_name, []))
            # Dedupe while preserving order.
            seen = set()
            out = []
            for n in names:
                if n not in seen:
                    seen.add(n)
                    out.append(n)
            return out

        def _sensors_for(asset_key: str) -> list[str]:
            names = list(sensor_direct_assets.get(asset_key, []))
            for j_name in jobs_by_asset.get(asset_key, []):
                names.extend(job_to_sensors.get(j_name, []))
            seen = set()
            out = []
            for n in names:
                if n not in seen:
                    seen.add(n)
                    out.append(n)
            return out

        # Create a mapping of component ID to component for source attribution
        component_map = {comp.id: comp for comp in project.components}

        # Create a mapping of component ID to icon
        component_icons = {}

        # Also scan defs/ folder for community component instances
        # Community components create defs.yaml files in defs/<component_id>/
        # Try both flat and src layouts
        directory_name = project.directory_name
        flat_defs_dir = project_dir / directory_name / "defs"
        src_defs_dir = project_dir / "src" / directory_name / "defs"

        # Determine which layout is being used
        defs_dir = None
        components_dir = None
        if flat_defs_dir.exists():
            defs_dir = flat_defs_dir
            components_dir = project_dir / directory_name / "components"
            print(f"[Asset Introspection] Using flat layout defs at: {flat_defs_dir}", flush=True)
        elif src_defs_dir.exists():
            defs_dir = src_defs_dir
            components_dir = project_dir / "src" / directory_name / "components"
            print(f"[Asset Introspection] Using src layout defs at: {src_defs_dir}", flush=True)

        # Create a mapping to track component_id (folder name) for each pseudo-component
        component_id_map = {}

        if defs_dir and defs_dir.exists():
            import yaml
            for component_folder in defs_dir.iterdir():
                if component_folder.is_dir():
                    defs_yaml = component_folder / "defs.yaml"
                    if defs_yaml.exists():
                        try:
                            with open(defs_yaml, 'r') as f:
                                defs_data = yaml.safe_load(f)

                            if defs_data and 'type' in defs_data:
                                # Create a pseudo-component object for matching
                                component_id = component_folder.name
                                from ..models.component import ComponentInstance
                                pseudo_comp = ComponentInstance(
                                    id=f"community_{component_id}",
                                    component_type=defs_data['type'],
                                    label=defs_data.get('attributes', {}).get('asset_name', component_id),
                                    attributes=defs_data.get('attributes', {}),
                                )
                                component_map[pseudo_comp.id] = pseudo_comp
                                component_id_map[pseudo_comp.id] = component_id

                                # Try to load icon from manifest
                                if components_dir:
                                    manifest_path = components_dir / component_id / "manifest.yaml"
                                    if manifest_path.exists():
                                        try:
                                            with open(manifest_path, 'r') as f:
                                                manifest_data = yaml.safe_load(f)
                                                icon = manifest_data.get('icon', 'package')
                                                component_icons[pseudo_comp.id] = icon
                                                _vprint(f"[Asset Introspection] Loaded icon '{icon}' for {component_id}", flush=True)
                                        except Exception as e:
                                            print(f"[Asset Introspection] Failed to load manifest for {component_id}: {e}", flush=True)
                                            component_icons[pseudo_comp.id] = 'package'
                                    else:
                                        component_icons[pseudo_comp.id] = 'package'

                                _vprint(f"[Asset Introspection] Loaded community component from defs: {component_id} -> {defs_data['type']}", flush=True)
                        except Exception as e:
                            print(f"[Asset Introspection] Failed to load defs.yaml from {component_folder}: {e}", flush=True)
        else:
            print(f"[Asset Introspection] No defs directory found at {flat_defs_dir} or {src_defs_dir}", flush=True)

        # Build dependency graph for layout calculation
        asset_map = {asset.get("key"): asset for asset in assets}

        # Calculate layers for left-to-right layout
        layers = self._calculate_dag_layers(assets)

        # Layout parameters
        x_spacing = 450  # Horizontal spacing between layers
        y_spacing = 180  # Vertical spacing within layers
        start_x = 100
        start_y = 100

        for layer_idx, layer_assets in enumerate(layers):
            # Center assets vertically within each layer
            layer_height = len(layer_assets) * y_spacing
            layer_start_y = start_y + (500 - layer_height) / 2  # Center around 500px

            for asset_idx, asset in enumerate(layer_assets):
                # The key field contains the asset key
                asset_key = asset.get("key", "")
                asset_id = asset_key.replace("/", "_")

                # Try to determine source component
                source_component = None
                kinds = asset.get("kinds", [])
                # On Windows dg reports "src\\proj\\defs\\x\\defs.yaml:1". Everything below (and the UI) matches "/defs/", so
                # with backslashes no step was ever linked to the component that made it.
                asset_source = (asset.get("source") or "").replace("\\", "/")

                import sys
                _vprint(f"[Asset Introspection] Processing asset: {asset_key}, kinds: {kinds}, source: {asset_source}", flush=True)
                sys.stdout.flush()

                # If source is null and this is NOT a dbt asset, try to find the Python file
                # Search for Python assets when source is missing (could be manually defined @asset)
                is_dbt_asset = "dbt" in kinds
                if not asset_source and not is_dbt_asset:
                    # Search for Python files in defs/ directory
                    python_file = self._find_python_asset_file(project_dir, asset_key)
                    if python_file:
                        asset_source = python_file.relative_to(project_dir).as_posix()
                        _vprint(f"[Asset Introspection] Found Python asset file: {asset_source}", flush=True)

                # With several dbt projects, each model belongs to the one its SQL is in.
                from_dbt = {cid: dbt_project_made(asset_source, c.attributes.get("project")) for cid, c in component_map.items() if "DbtProject" in c.component_type} if is_dbt_asset else {}
                known = any(from_dbt.values())

                for comp_id, comp in component_map.items():
                    if known and comp_id in from_dbt and not from_dbt[comp_id]:
                        continue
                    # Check for dbt assets (must have "dbt" in kinds)
                    # Matches both dagster_dbt.DbtProjectComponent and DbtProjectWithTranslatorComponent
                    is_dbt_component = (
                        comp.component_type.startswith("dagster_dbt") or
                        "DbtProject" in comp.component_type
                    )
                    if is_dbt_component:
                        # ONLY assign if "dbt" is explicitly in kinds
                        if "dbt" in kinds:
                            # Check if this asset is excluded from this component
                            exclude_str = comp.attributes.get("exclude", "")
                            exclude_list = [s.strip() for s in exclude_str.split(",")] if exclude_str else []

                            # Get the model name from asset key (last part)
                            model_name = asset_key.split("/")[-1]

                            # Skip if this model is excluded
                            if model_name in exclude_list:
                                continue

                            # Check if there's a select filter
                            select_str = comp.attributes.get("select", "")
                            if select_str:
                                # Handle dbt selector patterns
                                # "fqn:*" means select all models (treat as no filter)
                                if select_str == "fqn:*" or select_str == "*":
                                    source_component = comp_id
                                    # Don't break - another component with specific select might override
                                # Check if model name matches the selector
                                elif model_name == select_str or select_str in model_name:
                                    source_component = comp_id
                                    break  # Specific match, use this
                            else:
                                # No select filter, this component generates all non-excluded dbt assets
                                source_component = comp_id
                                # Don't break - another component with select might be more specific

                    # Check for other component types (fivetran, sling, etc.)
                    elif "fivetran" in comp.component_type.lower() and any("fivetran" in k.lower() for k in kinds):
                        source_component = comp_id
                        break
                    elif "sling" in comp.component_type.lower() and any("sling" in k.lower() for k in kinds):
                        source_component = comp_id
                        break
                    elif "dlt" in comp.component_type.lower() and any("dlt" in k.lower() for k in kinds):
                        source_component = comp_id
                        break

                # Check for community components by matching source path
                # Community components create assets in defs/<asset_name>/defs.yaml
                # Example: src/project_name/defs/my_asset/defs.yaml
                if not source_component and asset_source:
                    _vprint(f"[Asset Introspection] Checking community components for asset {asset_key}, source: {asset_source}", flush=True)

                    # First try matching against registered components
                    _vprint(f"[Asset Introspection] Available components: {list(component_map.keys())}", flush=True)
                    for comp_id, comp in component_map.items():
                        _vprint(f"[Asset Introspection] Checking component {comp_id}: {comp.component_type}", flush=True)
                        # Check if this is a community component (has .components. in the type)
                        if ".components." in comp.component_type:
                            # Extract component_id from type
                            # e.g., "project_name.components.synthetic_data_generator.SyntheticDataGenerator" -> "synthetic_data_generator"
                            parts = comp.component_type.split('.')
                            if 'components' in parts:
                                idx = parts.index('components')
                                if idx + 1 < len(parts):
                                    component_id = parts[idx + 1]
                                    # Check if asset source contains this component_id in the path
                                    # e.g., "src/project_name/defs/synthetic_data_generator/defs.yaml"
                                    if f"/defs/{component_id}/" in asset_source or f"\\defs\\{component_id}\\" in asset_source:
                                        source_component = comp_id
                                        _vprint(f"[Asset Introspection] Matched community component: {component_id} for asset: {asset_key}", flush=True)
                                        break

                    # If not matched yet, check if the asset source matches the pattern /defs/{folder}/defs.yaml
                    # and read the YAML to determine component type
                    if not source_component and "/defs/" in asset_source and "/defs.yaml" in asset_source:
                        import re
                        import yaml
                        from pathlib import Path

                        # Extract folder path from something like "src/project_name/defs/my_asset/defs.yaml"
                        # -- greedy so it also matches nested groupings like
                        # "defs/activation/tableau/defs.yaml" (one path segment used
                        # to be assumed, [^/]+; a project organizing its components
                        # into category subdirectories under defs/ -- confirmed live,
                        # chicago_bulls_analytics groups ingestion/activation/etc --
                        # silently failed to match at all, so component attributes/
                        # type never got attached to any of its assets).
                        match = re.search(r'/defs/(.+)/defs\.yaml', asset_source)
                        if match:
                            asset_folder = match.group(1)
                            _vprint(f"[Asset Introspection] Found unregistered component instance in folder: {asset_folder}", flush=True)

                            # Construct path to the YAML file
                            yaml_path = Path(project_dir) / asset_source.split(':')[0]
                            if yaml_path.exists():
                                try:
                                    target_line = int(asset_source.rsplit(':', 1)[-1]) if ':' in asset_source else None
                                    yaml_data, _doc_idx, _doc_count = _load_yaml_document_at_line(yaml_path, target_line)
                                    yaml_data = yaml_data or {}

                                    component_type = yaml_data.get('type')
                                    if component_type:
                                        _vprint(f"[Asset Introspection] Found component type in YAML: {component_type}", flush=True)
                                        # Check if we already created a pseudo-component for this folder
                                        pseudo_comp_id = f"community_{asset_folder}"
                                        if pseudo_comp_id in component_map:
                                            source_component = pseudo_comp_id
                                            _vprint(f"[Asset Introspection] Matched to pseudo-component: {pseudo_comp_id}", flush=True)
                                        else:
                                            # Use the component type as the source_component
                                            source_component = component_type
                                except Exception as e:
                                    print(f"[Asset Introspection] Error reading YAML for {asset_key}: {e}", flush=True)

                if source_component:
                    _vprint(f"[Asset Introspection] Assigned source_component: {source_component} for asset: {asset_key}", flush=True)
                else:
                    _vprint(f"[Asset Introspection] No source_component found for asset: {asset_key}", flush=True)

                # Use existing position if available, otherwise calculate new position
                if asset_id in existing_positions:
                    position = existing_positions[asset_id]
                else:
                    # Calculate position based on layer (left-to-right)
                    position = {
                        "x": start_x + (layer_idx * x_spacing),
                        "y": layer_start_y + (asset_idx * y_spacing)
                    }

                # Get checks for this asset
                asset_checks_list = checks_by_asset.get(asset_key, [])

                # Get component icon if available
                component_icon = component_icons.get(source_component) if source_component else None

                # Get component attributes and type if this asset has a source component
                component_attributes = None
                component_type = None
                actual_component_id = None
                if source_component and source_component in component_map:
                    source_comp = component_map[source_component]
                    component_attributes = source_comp.attributes
                    component_type = source_comp.component_type
                    # Get the actual folder name (component_id) for community components
                    actual_component_id = component_id_map.get(source_component)
                    _vprint(f"[Asset Introspection] Including component attributes for {asset_key}: {component_attributes}", flush=True)
                    if actual_component_id:
                        _vprint(f"[Asset Introspection] Component folder name: {actual_component_id}", flush=True)
                elif source_component and "/defs/" in asset_source and "/defs.yaml" in asset_source:
                    # For unregistered components discovered from YAML, read the attributes
                    import re
                    from pathlib import Path

                    match = re.search(r'/defs/(.+)/defs\.yaml', asset_source)
                    if match:
                        asset_folder = match.group(1)
                        yaml_path = Path(project_dir) / asset_source.split(':')[0]
                        if yaml_path.exists():
                            try:
                                target_line = int(asset_source.rsplit(':', 1)[-1]) if ':' in asset_source else None
                                yaml_data, doc_idx, doc_count = _load_yaml_document_at_line(yaml_path, target_line)
                                yaml_data = yaml_data or {}

                                component_type = yaml_data.get('type')
                                component_attributes = yaml_data.get('attributes', {})
                                # One id per component INSTANCE, not per file -- a file with
                                # several `---`-separated instances (confirmed live: sftp,
                                # fivetran, tableau, hightouch each hold 2-3) would otherwise
                                # merge distinct components into one, matching dg's own
                                # "defs.yaml[N]" convention for the multi-instance case only,
                                # so a single-instance file's id stays plain.
                                actual_component_id = f"{asset_folder}[{doc_idx}]" if doc_count > 1 else asset_folder
                                _vprint(f"[Asset Introspection] Read attributes from YAML for {asset_key}: {component_attributes}", flush=True)
                            except Exception as e:
                                print(f"[Asset Introspection] Error reading attributes for {asset_key}: {e}", flush=True)

                # Extract IO type information from component schema (x-dagster-io metadata)
                io_input_type = None
                io_output_type = None
                io_input_required = False
                io_expected_columns = None
                io_output_columns = None
                io_compatible_upstream = None

                if component_type and components_dir:
                    # Extract component folder name from component_type
                    # e.g., "project_name.components.synthetic_data_generator.SyntheticDataGeneratorComponent" -> "synthetic_data_generator"
                    component_folder = None
                    if '.components.' in component_type:
                        parts = component_type.split('.')
                        if 'components' in parts:
                            idx = parts.index('components')
                            if idx + 1 < len(parts):
                                component_folder = parts[idx + 1]

                    if component_folder:
                        schema_file = components_dir / component_folder / "schema.json"
                    elif actual_component_id:
                        # Fallback to using actual_component_id (for components in defs/)
                        schema_file = components_dir / actual_component_id / "schema.json"
                    else:
                        schema_file = None

                    if not (schema_file and schema_file.exists()):
                        # Community components installed as a package (`dagster_community_components.<Class>`) have no
                        # copy under the project's components/ folder -- read the schema shipped inside the package.
                        schema_file = find_installed_component_schema(project_dir, component_type) or schema_file

                    if schema_file and schema_file.exists():
                        try:
                            import json
                            with open(schema_file, 'r', encoding='utf-8') as f:
                                schema_data = json.load(f)

                            io_metadata = schema_data.get('x-dagster-io', {})
                            io_expected_columns = None
                            io_output_columns = None
                            io_compatible_upstream = None

                            if io_metadata:
                                # Extract input type and expected columns
                                if 'inputs' in io_metadata:
                                    io_input_type = io_metadata['inputs'].get('type')
                                    io_input_required = io_metadata['inputs'].get('required', False)
                                    io_expected_columns = io_metadata['inputs'].get('expected_columns')
                                    io_compatible_upstream = io_metadata['inputs'].get('compatible_upstream')

                                # Extract output type and columns
                                if 'outputs' in io_metadata:
                                    io_output_type = io_metadata['outputs'].get('type')
                                    io_output_columns = io_metadata['outputs'].get('columns')

                                if io_input_type or io_output_type:
                                    col_info = ""
                                    if io_expected_columns:
                                        col_info += f", expects {len(io_expected_columns)} columns"
                                    if io_output_columns:
                                        col_info += f", outputs {len(io_output_columns)} columns"
                                    _vprint(f"[Asset Introspection] Found IO metadata for {asset_key}: input={io_input_type} (required={io_input_required}), output={io_output_type}{col_info}", flush=True)
                        except Exception as e:
                            print(f"[Asset Introspection] Failed to read schema for {asset_key}: {e}", flush=True)

                # Create asset node with comprehensive data
                node = GraphNode(
                    id=asset_id,
                    type="asset",
                    node_kind="asset",
                    source_component=source_component,
                    position=position,
                    data={
                        "label": asset_key,
                        "asset_key": asset_key,
                        "name": asset_key,  # Add name field for side panel
                        "description": asset.get("description", ""),
                        "group_name": asset.get("group", "default"),
                        "owners": _normalize_owners(asset.get("owners", [])),
                        "kinds": asset.get("kinds", []),
                        "source": asset_source,  # Use the updated source with Python file path
                        "tags": _normalize_tags(asset.get("tags", [])),
                        "is_executable": asset.get("is_executable", True),
                        "automation_condition": asset.get("automation_condition"),
                        "deps": asset.get("deps", []),  # Include dependencies
                        "checks": asset_checks_list,  # Include asset checks
                        "jobs": jobs_by_asset.get(asset_key, []),  # Jobs that include this asset
                        "schedules": _schedules_for(asset_key),  # Schedules targeting this asset (direct or via job)
                        "sensors": _sensors_for(asset_key),  # Sensors targeting this asset
                        "component_icon": component_icon,  # Add component icon for visual identification
                        "component_attributes": component_attributes,  # Include component configuration
                        "component_type": component_type,  # Include component type for frontend
                        "component_id": actual_component_id,  # Actual folder name for fetching configuration
                        "io_input_type": io_input_type,  # Input type from schema x-dagster-io
                        "io_output_type": io_output_type,  # Output type from schema x-dagster-io
                        "io_input_required": io_input_required,  # Whether input is required
                        "io_expected_columns": io_expected_columns,  # Expected input columns with schema
                        "io_output_columns": io_output_columns,  # Output columns with schema
                        "io_compatible_upstream": io_compatible_upstream,  # List of compatible upstream component IDs
                    }
                )
                nodes.append(node)

                # Create edges for dependencies
                dependencies = asset.get("deps", [])
                for dep_key in dependencies:
                    dep_id = dep_key.replace("/", "_")
                    edge = GraphEdge(
                        id=f"{dep_id}_to_{asset_id}",
                        source=dep_id,
                        target=asset_id,
                        source_handle=None,
                        target_handle=None,
                    )
                    edges.append(edge)

        # `dg list defs` knows a check exists, not whether it ran -- fill last status/time
        # from the results Dagster recorded in this project's own instance.
        try:
            from .local_check_results import apply_to_asset_nodes
            apply_to_asset_nodes(self._get_project_dir(project), nodes)
        except Exception as e:
            print(f"[Asset Introspection] couldn't read check results: {e}", flush=True)

        return nodes, edges

    def _find_python_asset_file(self, project_dir: Path, asset_name: str) -> Path | None:
        """Search for a Python file that defines the given asset.

        Args:
            project_dir: Project directory
            asset_name: Name of the asset to find

        Returns:
            Path to the Python file relative to project root, or None if not found
        """
        # Search in defs/ directory for Python files
        # Try src/<module>/defs (created by tool) first
        defs_dir = project_dir / "src" / project_dir.name / "defs"

        # If not found, try <module>/defs (imported projects)
        if not defs_dir.exists():
            for item in project_dir.iterdir():
                if item.is_dir() and not item.name.startswith('.') and item.name not in ['src', 'tests', 'dbt_project']:
                    potential_defs_dir = item / "defs"
                    if potential_defs_dir.exists():
                        defs_dir = potential_defs_dir
                        break

        if not defs_dir or not defs_dir.exists():
            return None

        # Search for @asset decorator with this name
        for py_file in defs_dir.rglob("*.py"):
            if py_file.name.startswith("__"):
                continue

            try:
                content = py_file.read_text()
                # Look for @asset decorator followed by function definition
                # This matches patterns like:
                # @asset or @asset(...) or @dg.asset or @dagster.asset
                # followed by def asset_name
                import re
                pattern = rf"@(?:dg\.)?(?:dagster\.)?asset.*?\ndef\s+{re.escape(asset_name)}\s*\("
                if re.search(pattern, content, re.DOTALL | re.MULTILINE):
                    return py_file
            except Exception as e:
                print(f"[Asset Introspection] Error reading {py_file}: {e}")
                continue

        return None

    def _calculate_dag_layers(self, assets: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
        """Calculate layers for DAG layout (left-to-right).

        Layer 0: Assets with no dependencies
        Layer N: Assets whose dependencies are all in layers 0..N-1
        """
        asset_map = {asset.get("key"): asset for asset in assets}
        layers = []
        assigned = set()

        # Keep assigning assets to layers until all are assigned
        while len(assigned) < len(assets):
            current_layer = []
            # Only assets placed in EARLIER layers count as ready. Checking the live `assigned` set (which this loop
            # grows) put an asset in the same column as inputs placed moments earlier in the same pass -- e.g. a
            # join stacked under both of its sources instead of to their right.
            done_before = set(assigned)

            for asset in assets:
                asset_key = asset.get("key")
                if asset_key in assigned:
                    continue

                # Check if all dependencies are in earlier layers
                deps = asset.get("deps", [])
                if all(dep in done_before or dep not in asset_map for dep in deps):
                    current_layer.append(asset)
                    assigned.add(asset_key)

            if not current_layer:
                # Prevent infinite loop if there are cycles
                # Assign remaining assets to current layer
                for asset in assets:
                    if asset.get("key") not in assigned:
                        current_layer.append(asset)
                        assigned.add(asset.get("key"))

            if current_layer:
                layers.append(current_layer)

        return layers


# Global service instance
asset_introspection_service = AssetIntrospectionService()
