"""Designer-managed code location — a laptop-hosted Dagster subprocess.

For a Dagster+ project, Designer scaffolds a small Dagster project on the
user's laptop and boots `dg dev` on it. The subprocess exposes its own
GraphQL, which Designer proxies. The Dagster+ deployment's own code
locations are unchanged — this is a *peer* data source, not a mode.

Storage: `~/.dagster-designer/designer-locs/<project_id>/`. Scaffold
persists across Designer restarts; the subprocess itself does not — we
just re-boot fast on next request because deps are already installed.

Ports: 4100–4199, distinct from the 3000-range that `dagster dev` uses
for local Designer projects.
"""

import asyncio
import atexit
import shutil
import socket
import subprocess
from ..core.console_isolation import isolated_console_kwargs
import time
from pathlib import Path
from typing import Literal

import httpx
import psutil

from ..core.uv_binary import find_uv_binary, venv_bin_path, project_subprocess_env, env_with_bundled_uv_on_path
from .dagster_plus_token import project_token as project_dagster_plus_token

DESIGNER_LOCS_ROOT = Path.home() / ".dagster-designer" / "designer-locs"
DESIGNER_LOCS_ROOT.mkdir(parents=True, exist_ok=True)


def _sanitize_dir_name(project_id: str) -> str:
    """create-dagster derives a Python module name from the target
    directory's basename. It must be a valid Python identifier — start
    with a letter, no hyphens. Prefix with `ds_` and swap `-` for `_`."""
    return "ds_" + project_id.replace("-", "_")


def _cleanup_orphans() -> None:
    """Remove leftover directories in DESIGNER_LOCS_ROOT that don't
    match the current `ds_*` naming — typically broken partial scaffolds
    from earlier code paths. Runs once on module import."""
    try:
        for entry in DESIGNER_LOCS_ROOT.iterdir():
            if not entry.is_dir():
                continue
            if not entry.name.startswith("ds_"):
                print(f"[designer-loc] removing orphan dir: {entry}")
                shutil.rmtree(entry, ignore_errors=True)
    except FileNotFoundError:
        pass


_cleanup_orphans()

PORT_START = 4100
PORT_END = 4199

Status = Literal["missing", "scaffolding", "installing", "starting", "ready", "error"]


class DesignerLocState:
    """In-memory lifecycle state for one project's Designer-managed loc."""

    def __init__(self, project_id: str):
        self.project_id = project_id
        self.status: Status = "missing"
        self.error: str | None = None
        self.pid: int | None = None
        self.port: int | None = None
        self.proc: subprocess.Popen | None = None
        # Bounded ring buffer of the most recent stdout/status lines so the
        # frontend can surface progress + failure detail without ballooning.
        self.log: list[str] = []

    def dir(self) -> Path:
        return DESIGNER_LOCS_ROOT / _sanitize_dir_name(self.project_id)

    def is_scaffolded(self) -> bool:
        return (self.dir() / "pyproject.toml").exists()

    def is_installed(self) -> bool:
        return venv_bin_path(self.dir() / ".venv", "dg").exists()

    def is_proc_alive(self) -> bool:
        if not self.pid:
            return False
        try:
            proc = psutil.Process(self.pid)
            if not proc.is_running():
                return False
            # Guard against PID recycling — verify cmdline still looks like dg dev.
            cmdline = " ".join(proc.cmdline())
            return "dg" in cmdline and "dev" in cmdline
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            return False

    def to_dict(self) -> dict:
        alive = self.is_proc_alive()
        effective_status: Status = self.status
        if self.status == "ready" and not alive:
            # Process died since we last saw it — surface as error.
            effective_status = "error"
        return {
            "status": effective_status,
            "pid": self.pid if alive else None,
            "port": self.port if alive else None,
            "error": self.error,
            "graphql_url": (
                f"http://127.0.0.1:{self.port}/graphql"
                if alive and self.port
                else None
            ),
            "scaffolded": self.is_scaffolded(),
            "installed": self.is_installed(),
            "log_tail": self.log[-30:],
        }


# In-memory registry (survives per Designer backend process)
_states: dict[str, DesignerLocState] = {}
_locks: dict[str, asyncio.Lock] = {}


def get_state(project_id: str) -> DesignerLocState:
    state = _states.get(project_id)
    if state is None:
        state = DesignerLocState(project_id)
        _states[project_id] = state
    return state


def _log(state: DesignerLocState, msg: str) -> None:
    print(f"[designer-loc:{state.project_id}] {msg}")
    state.log.append(msg)
    if len(state.log) > 200:
        state.log = state.log[-200:]


def _find_available_port() -> int:
    for port in range(PORT_START, PORT_END + 1):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                # The address dg dev binds. On Windows a wildcard bind succeeds even while 127.0.0.1:<port> is taken.
                s.bind(("127.0.0.1", port))
                return port
        except OSError:
            continue
    raise RuntimeError(f"No available port in {PORT_START}-{PORT_END}")


def _scaffold(state: DesignerLocState) -> None:
    """Run create-dagster to scaffold a new empty Dagster project."""
    state.status = "scaffolding"
    if state.is_scaffolded():
        _log(state, "already scaffolded, skipping create-dagster")
        return

    # If the directory exists but scaffold is incomplete (partial write
    # from a prior failed run), nuke it — create-dagster refuses to
    # write into a non-empty target.
    if state.dir().exists():
        _log(state, f"cleaning partial scaffold at {state.dir()}")
        shutil.rmtree(state.dir(), ignore_errors=True)

    state.dir().parent.mkdir(parents=True, exist_ok=True)
    _log(state, f"create-dagster -> {state.dir()}")
    # create-dagster is interactive; feed default "y" answers.
    result = subprocess.run(
        [find_uv_binary("uvx"), "create-dagster", "project", str(state.dir()), "--no-uv-sync"],
        input="y\ny\ny\ny\n",
        capture_output=True,
        text=True, encoding="utf-8", errors="replace",
        timeout=180,
    )
    if result.returncode != 0:
        # Clean up any partial write so retry starts fresh.
        if state.dir().exists():
            shutil.rmtree(state.dir(), ignore_errors=True)
        tail = (result.stderr or result.stdout or "").splitlines()[-20:]
        raise RuntimeError("create-dagster failed:\n" + "\n".join(tail))
    _log(state, "scaffold complete")


def _install(state: DesignerLocState) -> None:
    """Sync deps in the scaffolded project so `dg dev` can boot."""
    state.status = "installing"
    _log(state, "uv sync")
    result = subprocess.run(
        [find_uv_binary("uv"), "sync"],
        cwd=str(state.dir()),
        capture_output=True,
        text=True, encoding="utf-8", errors="replace",
        timeout=300,
    )
    if result.returncode != 0:
        tail = (result.stderr or result.stdout or "").splitlines()[-20:]
        raise RuntimeError("uv sync failed:\n" + "\n".join(tail))
    _log(state, "install complete")


# How long a cold `dg dev` boot may take before the sandbox is reported as failed.
READY_TIMEOUT_S = 240


def _start_process(state: DesignerLocState) -> None:
    """Boot `dg dev` and wait for it to report ready."""
    state.status = "starting"
    port = _find_available_port()
    dg = venv_bin_path(state.dir() / ".venv", "dg")
    if not dg.exists():
        raise RuntimeError(f"dg not found at {dg}")

    _log(state, f"dg dev --port {port}")
    proc = subprocess.Popen(
        [str(dg), "dev", "--port", str(port), "--host", "127.0.0.1"],
        cwd=str(state.dir()),
        # The sandbox's own venv (not this backend's) and UTF-8 output, like every other project tool.
        env=project_subprocess_env(state.dir()),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace",
        bufsize=1,
        **isolated_console_kwargs(new_process_group=True),
    )
    state.proc = proc
    state.pid = proc.pid
    state.port = port

    # Read the log in the background and wait for THIS process to say it is serving -- an open port alone could be a
    # leftover sandbox. A cold first boot on Windows spends close to a minute just starting the daemons, so the wait is
    # long; a port clash fails straight away.
    start_marker = f"dg dev --port {port}"  # logged just above; the log is trimmed, so find lines after it, not by index
    _drain_stdout_in_background(state)
    started = time.time()
    while time.time() - started < READY_TIMEOUT_S:
        if proc.poll() is not None:
            raise RuntimeError(f"dg dev exited early (code {proc.returncode})")
        marks = [i for i, line in enumerate(state.log) if line == start_marker]
        new_lines = state.log[marks[-1] + 1:] if marks else state.log
        if any("error while attempting to bind" in line for line in new_lines):
            raise RuntimeError(f"Port {port} is already in use by another process")
        if any("Serving dagster-webserver" in line for line in new_lines):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=2):
                    state.status = "ready"
                    return
            except OSError:
                pass
        time.sleep(0.5)
    raise RuntimeError(f"dg dev did not start serving within {READY_TIMEOUT_S}s")


def _drain_stdout_in_background(state: DesignerLocState) -> None:
    """Keep reading dg dev's stdout so its pipe doesn't fill and block."""
    import threading

    def _pump():
        if not state.proc or not state.proc.stdout:
            return
        for line in state.proc.stdout:
            _log(state, line.rstrip())

    t = threading.Thread(target=_pump, daemon=True)
    t.start()


def _lock_for(project_id: str) -> asyncio.Lock:
    return _locks.setdefault(project_id, asyncio.Lock())


async def ensure_running(project_id: str) -> DesignerLocState:
    """Idempotent: scaffold + install + start if needed."""
    state = get_state(project_id)
    if state.status == "ready" and state.is_proc_alive():
        return state

    async with _lock_for(project_id):
        return await _ensure_running_locked(state)


async def _ensure_running_locked(state: DesignerLocState) -> DesignerLocState:
    """The actual scaffold+install+start sequence, assuming the caller
    already holds this project's lock. Split out so install_community_component/
    scaffold_component/write_raw_file -- which mutate sandbox files AND
    need to restart afterward -- can hold the SAME lock across their
    whole write+restart sequence instead of releasing it just before
    calling ensure_running(), which would re-acquire it (fine, not a
    deadlock, asyncio.Lock isn't reentrant so a naive re-acquire from the
    same coroutine WOULD deadlock) and, worse, leave a gap where a second
    concurrent request's write could interleave with the first's restart.
    """
    # Re-check under lock -- another waiter may have already finished this.
    if state.status == "ready" and state.is_proc_alive():
        return state

    state.error = None
    loop = asyncio.get_event_loop()
    try:
        if not state.is_scaffolded():
            await loop.run_in_executor(None, _scaffold, state)
        if not state.is_installed():
            await loop.run_in_executor(None, _install, state)
        await loop.run_in_executor(None, _start_process, state)
    except Exception as e:
        state.status = "error"
        state.error = str(e)
        _log(state, f"ERROR: {e}")

    return state


def _kill_process_tree(proc: subprocess.Popen) -> None:
    """Stop `dg dev` and everything it started. Terminating only the top process left its dagster-webserver child
    running on Windows, still holding the port: the next start then failed to bind while the old server answered."""
    try:
        import psutil
        try:
            children = psutil.Process(proc.pid).children(recursive=True)
        except psutil.NoSuchProcess:
            children = []
        for p in [*children]:
            try:
                p.terminate()
            except psutil.NoSuchProcess:
                pass
        try:
            proc.terminate()
        except Exception:
            pass
        _, alive = psutil.wait_procs(children, timeout=5)
        for p in alive:
            try:
                p.kill()
            except psutil.NoSuchProcess:
                pass
        proc.wait(timeout=5)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def stop(project_id: str) -> None:
    """Terminate the subprocess for this project, if running."""
    state = _states.get(project_id)
    if not state or not state.proc:
        return
    _kill_process_tree(state.proc)
    state.status = "missing"
    state.pid = None
    state.port = None
    state.proc = None


def _package_for(component_type: str) -> str | None:
    """Derive the PyPI package name from a component type.

    `dagster_slack.SlackNotifier` -> `dagster-slack`. Returns None when
    no install is needed — either because the type lives in Dagster
    core or because it was already installed via the community-templates
    CLI (which drops files into `src/<sandbox_module>/components/<id>/`,
    meaning the type's module IS the sandbox's own module, not a PyPI
    package).
    """
    module = component_type.split(".", 1)[0]
    if module == "dagster":
        return None
    # Sandbox-hosted community components — type's root module IS the
    # sandbox project (e.g. `ds_15d41a02_...`), files already on disk,
    # no PyPI install applicable.
    if module.startswith("ds_"):
        return None
    return module.replace("_", "-")


def _package_installed(state: DesignerLocState, package_name: str) -> bool:
    """Fast presence check via pyproject.toml text scan."""
    pyproject = state.dir() / "pyproject.toml"
    if not pyproject.exists():
        return False
    return package_name in pyproject.read_text()


def _sanitize_folder(component_id: str) -> str:
    """`ScheduledJobComponent[2]` -> `scheduledjobcomponent_2`."""
    out = []
    for ch in component_id.lower():
        if ch.isalnum():
            out.append(ch)
        elif ch in ("_", "-"):
            out.append(ch)
        elif ch in ("[", "]", " "):
            out.append("_")
    return "".join(out).strip("_")


def _run_dagster_component_add(state: DesignerLocState, component_id: str) -> tuple[str | None, Path | None, list[str]]:
    """Blocking half of `install_community_component`: shells out to
    `dagster-community-components-cli` (via `uvx`), then discovers the
    canonical component type + any template-declared requirements.txt.
    Must run off the event loop — `uvx` fetches from GitHub and can take
    tens of seconds.
    """
    cmd = [
        find_uv_binary("uvx"),
        "--from", "dagster-community-components-cli",
        "dagster-component",
        "add", component_id,
        "--auto-install",
        "--manager", "uv",
        "--force",
    ]
    module_name = state.dir().name
    defs_dir_candidates = [
        state.dir() / "src" / module_name / "defs" / component_id,
        state.dir() / module_name / "defs" / component_id,
    ]
    # The CLI also writes the template's example as a live instance (defs/<id>/defs.yaml). Its example points at
    # assets the sandbox doesn't have -- cron_schedule's "nightly_etl" schedules orders_clean etc. -- so it stopped the
    # whole sandbox loading. The instance the user actually wants is written later by scaffold_component. Note which
    # instance dirs already existed so only the CLI's fresh example is removed below, never something the user made.
    preexisting_instances = {cd for cd in defs_dir_candidates if cd.exists()}

    _log(state, f"dagster-component add {component_id}")
    result = subprocess.run(
        cmd,
        cwd=str(state.dir()),
        # This sandbox dir has its own .venv (see venv_bin_path(state.dir()
        # / ".venv", ...) elsewhere in this file) -- point VIRTUAL_ENV at
        # it rather than leaking this backend process's own, same as every
        # other project-scoped subprocess call. The CLI also shells out to a
        # bare `uv` for the component's pip deps, which a Finder-launched app
        # can't find on its minimal PATH -- put the bundled uv on PATH too
        # (this was the 400 "No such file or directory: 'uv'" on Add data).
        env=env_with_bundled_uv_on_path(project_subprocess_env(state.dir())),
        capture_output=True,
        text=True, encoding="utf-8", errors="replace",
        timeout=300,
    )
    if result.returncode != 0:
        tail = (result.stderr or result.stdout or "").splitlines()[-20:]
        raise RuntimeError("dagster-component add failed:\n" + "\n".join(tail))

    # Discover the canonical component type by reading the freshly-written
    # defs.yaml. The CLI's layout splits the two: the component's Python
    # implementation + schema.json land under src/<module>/components/<id>/,
    # but the *instance* defs.yaml (with the `type:` line we need) lands
    # under the sibling src/<module>/defs/<id>/ instead.
    comp_dir_candidates = [
        state.dir() / "src" / module_name / "components" / component_id,
        state.dir() / module_name / "components" / component_id,
    ]
    canonical_type: str | None = None
    req_path: Path | None = None
    for cd in defs_dir_candidates:
        defs = cd / "defs.yaml"
        if defs.exists():
            for line in defs.read_text(encoding="utf-8", errors="replace").splitlines():
                line = line.strip()
                if line.startswith("type:"):
                    canonical_type = line.split(":", 1)[1].strip().strip('"').strip("'")
                    break
            if canonical_type:
                break
    for cd in defs_dir_candidates:
        if cd not in preexisting_instances and cd.exists():
            shutil.rmtree(cd, ignore_errors=True)
            _log(state, f"removed the template's example instance ({cd.name})")
    for cd in comp_dir_candidates:
        req = cd / "requirements.txt"
        if req.exists():
            req_path = req
            break

    return canonical_type, req_path, (result.stdout or "").splitlines()[-15:]


def _install_template_requirements(state: DesignerLocState, req_path: Path) -> None:
    """Safety-net dep install: `dagster-component add --auto-install` is
    known to skip templates' `requirements.txt` sometimes (hit this on
    airtable_ingestion, synthetic_data_generator, and others). If the
    template ships one, `uv add` its contents explicitly so the sandbox
    can actually load the component on restart. Blocking — run off the
    event loop.
    """
    reqs: list[str] = []
    for line in req_path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        reqs.append(line)
    if not reqs:
        return
    _log(state, f"uv add (from requirements.txt): {' '.join(reqs)}")
    add_result = subprocess.run(
        [find_uv_binary("uv"), "add", *reqs],
        cwd=str(state.dir()),
        env=project_subprocess_env(state.dir()),
        capture_output=True,
        text=True, encoding="utf-8", errors="replace",
        timeout=300,
    )
    if add_result.returncode != 0:
        tail = (add_result.stderr or add_result.stdout or "").splitlines()[-10:]
        _log(state, "WARNING: template requirements install failed:\n" + "\n".join(tail))
        # Don't hard-fail — the user might still be able to remove the
        # broken component. But warn loudly.
    else:
        _log(state, "template requirements installed")


async def install_community_component(project_id: str, component_id: str) -> dict:
    """Install a community component template into the sandbox.

    Shells out to `dagster-community-components-cli` (via `uvx`) with
    the sandbox as the working directory. The CLI knows how to fetch
    the template from GitHub, drop files into the right subdirectory,
    and add any pinned deps. We then bounce `dg dev` so the newly
    registered component type shows up in `componentTypesForLocationOrError`.

    Returns the invoked command's stdout tail + a rough parse of the
    written `defs.yaml` (so the caller learns the canonical `type:` string).

    Every blocking step runs via `run_in_executor` — this used to shell
    out directly on the event loop, which froze the *entire* backend
    (every endpoint, every project) for the whole install + restart
    duration and surfaced to the frontend as a bare "Network Error" on
    whatever request happened to land during the freeze.
    """
    state = get_state(project_id)
    if not state.is_scaffolded():
        raise RuntimeError("Sandbox is not scaffolded yet")

    # Holds the lock across the whole write-then-restart sequence (not
    # just the restart) -- two concurrent installs (a double-click, or
    # batch-adding several components) would otherwise run their `uvx`
    # file writes in parallel against the same sandbox directory, and
    # whichever's `stop()` lands first could kill the dg dev process out
    # from under the other's in-flight restart.
    async with _lock_for(project_id):
        loop = asyncio.get_event_loop()
        canonical_type, req_path, stdout_tail = await loop.run_in_executor(
            None, _run_dagster_component_add, state, component_id
        )

        if req_path is not None:
            await loop.run_in_executor(None, _install_template_requirements, state, req_path)

        # New Python deps => restart to pick up the venv changes.
        _log(state, "restarting sandbox to load newly-installed component")
        stop(project_id)
        await _ensure_running_locked(state)

    return {
        "component_id": component_id,
        "component_type": canonical_type,
        "install_stdout_tail": stdout_tail,
    }


async def scaffold_component(
    project_id: str,
    component_type: str,
    attributes_yaml: str,
    component_id: str | None,
) -> dict:
    """Author a new component instance directly into the sandbox.

    Writes `src/<module>/defs/<slug>/defs.yaml` and installs the
    component's package if not already present. Since Dagster picks up
    package changes on process restart, we bounce the subprocess when
    an install happened; YAML-only changes are hot-reloaded by dg dev.
    """
    import uuid as _uuid

    state = get_state(project_id)
    if not state.is_scaffolded():
        raise RuntimeError("Sandbox is not scaffolded yet")

    # Locked for the whole write-then-restart sequence -- same race this
    # function's neighbors (install_community_component, write_raw_file)
    # guard against: two concurrent authors (a double-click, or
    # batch-adding several components) writing into the same sandbox dir
    # and racing each other's stop()/restart.
    async with _lock_for(project_id):
        module_name = state.dir().name  # matches `ds_<sanitized_project_id>`
        src_module_dir = state.dir() / "src" / module_name
        defs_dir = src_module_dir / "defs"
        defs_dir.mkdir(parents=True, exist_ok=True)

        short = component_type.rsplit(".", 1)[-1]
        if not component_id:
            component_id = f"{short}[{_uuid.uuid4().hex[:6]}]"

        comp_dir = defs_dir / _sanitize_folder(component_id)
        comp_dir.mkdir(exist_ok=True)

        loop = asyncio.get_event_loop()

        # Designer's own built-ins (EnhancedAssetCheckComponent,
        # SqlTransformerComponent, ...) live at `<module>.dagster_designer_components.*`
        # -- same convention as every regular (non-sandbox) project, which get
        # the package copied in by project_service._copy_component_classes_to_project.
        # A freshly create-dagster-scaffolded sandbox has no equivalent copy
        # step, so a monitor/transform authored here would reference a module
        # that was never actually placed on disk -- confirmed live: `_package_for`
        # correctly skips `uv add` for this prefix (it's not a PyPI package),
        # but nothing else put the files there either, so `dg` would fail to
        # import the type at component-load time. Always refresh (not just
        # install-if-missing) so a fix to dagster_designer_components reaches
        # already-scaffolded sandboxes too, same as the regular-project path.
        if component_type.startswith(f"{module_name}.dagster_designer_components."):
            components_source = Path(__file__).parent.parent.parent / "dagster_designer_components"
            components_dest = src_module_dir / "dagster_designer_components"

            def _copy_components_sync():
                if components_dest.exists():
                    shutil.rmtree(components_dest)
                shutil.copytree(components_source, components_dest)

            await loop.run_in_executor(None, _copy_components_sync)
            _log(state, f"copied dagster_designer_components -> {components_dest}")

        # Install package on-demand for community components. Off the
        # event loop -- this is a real `uv add` network+resolve call that
        # can take seconds, and running it inline here (unlike every
        # other subprocess call in this module) used to freeze the whole
        # backend -- every endpoint, every project -- for the duration.
        package_name = _package_for(component_type)
        needs_restart = False
        if package_name and not _package_installed(state, package_name):
            _log(state, f"uv add {package_name}")

            def _uv_add_sync():
                return subprocess.run(
                    [find_uv_binary("uv"), "add", package_name],
                    cwd=str(state.dir()),
                    env=project_subprocess_env(state.dir()),
                    capture_output=True,
                    text=True, encoding="utf-8", errors="replace",
                    timeout=300,
                )

            result = await loop.run_in_executor(None, _uv_add_sync)
            if result.returncode != 0:
                tail = (result.stderr or result.stdout or "").splitlines()[-20:]
                raise RuntimeError(f"uv add {package_name} failed:\n" + "\n".join(tail))
            needs_restart = True

        # Write the defs.yaml verbatim — user-supplied YAML already contains
        # `type: <FQN>` + `attributes:` (seeded from the type's `example`).
        (comp_dir / "defs.yaml").write_text(attributes_yaml)
        _log(state, f"wrote {comp_dir / 'defs.yaml'}")

        if needs_restart:
            _log(state, "package changed; restarting subprocess")
            stop(project_id)
            await _ensure_running_locked(state)

    return {
        "component_id": component_id,
        "path": str(comp_dir / "defs.yaml"),
        "restarted": needs_restart,
        "package": package_name,
    }


async def write_raw_file(
    project_id: str,
    relative_path: str,
    content: str,
    *,
    mode: str = "write",
    header: str | None = None,
    skip_if_contains: str | None = None,
    ensure_init: bool = False,
) -> dict:
    """Write or append a plain Python file directly into the sandbox's
    `defs/` tree -- the raw-code counterpart to scaffold_component's
    component-YAML instances.

    Needed for primitives that are hand-written Python rather than a
    `type:`+`attributes:` component -- resources, IO managers, freshness
    policies, and Python/SQL assets (see templates.py's /templates/save,
    which uses scaffold_component for schedule/job/sensor/asset_check but
    has no equivalent for these until now). dg's defs-folder convention
    loads plain `.py` files under `defs/` the same way it loads
    `defs.yaml`, so this is a peer mechanism, not a workaround.

    Always restarts the subprocess afterward: a new or changed top-level
    `.py` file under `defs/` needs a fresh `dg dev` boot to be
    discovered, unlike an edit to an already-known component's
    `defs.yaml`, which hot-reloads. Correctness over speed -- a restart
    on an already-installed sandbox is a few seconds, not a full
    scaffold+install.
    """
    state = get_state(project_id)
    if not state.is_scaffolded():
        raise RuntimeError("Sandbox is not scaffolded yet")

    # Locked for the whole read-modify-write-then-restart sequence.
    # `mode="append"` in particular is a real read-then-write race without
    # this: two near-simultaneous resource/freshness-policy adds (common --
    # that's the one shared-file path every such add goes through) would
    # both read the same `existing` content, and whichever writes last
    # would silently discard the other's addition.
    async with _lock_for(project_id):
        module_name = state.dir().name
        defs_dir = state.dir() / "src" / module_name / "defs"
        target = defs_dir / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)

        if ensure_init:
            init_file = target.parent / "__init__.py"
            if not init_file.exists():
                init_file.write_text("")

        if mode == "append":
            existing = target.read_text() if target.exists() else (header or "")
            if skip_if_contains and skip_if_contains in existing:
                return {"path": str(target), "restarted": False, "skipped": True}
            target.write_text(existing + ("\n\n" if existing else "") + content)
        else:
            target.write_text(content)

        _log(state, f"wrote {target}")
        stop(project_id)
        await _ensure_running_locked(state)

    return {"path": str(target), "restarted": True, "skipped": False}


def list_components(project_id: str) -> list[dict]:
    """Every authored component instance in the sandbox -- one entry per
    `defs/<slug>/defs.yaml`. Powers the "Promote to PR" picker: unlike
    the canvas (which only sees ASSETS, via live GraphQL), this reads
    `type:`/`attributes:` straight off disk, which is what a promote
    actually needs to build a Draft.
    """
    import yaml as _yaml

    state = get_state(project_id)
    if not state.is_scaffolded():
        return []

    module_name = state.dir().name
    defs_dir = state.dir() / "src" / module_name / "defs"
    if not defs_dir.exists():
        return []

    out: list[dict] = []
    for comp_dir in sorted(defs_dir.iterdir()):
        defs_yaml = comp_dir / "defs.yaml"
        if not comp_dir.is_dir() or not defs_yaml.exists():
            continue
        raw = defs_yaml.read_text()
        try:
            doc = _yaml.safe_load(raw) or {}
        except Exception:
            doc = {}
        out.append({
            "component_id": comp_dir.name,
            "component_type": doc.get("type") or "",
            "attributes_yaml": raw,
        })
    return out


async def publish_serverless(project_id: str, location_name: str | None) -> dict:
    """Publish the sandbox's current code straight to a Dagster+
    Serverless deployment, skipping git entirely. For throwaway demos
    only, by design -- no commit, no PR, no review, no CI. If the
    location name collides with something real, this will happily
    overwrite it, so callers should default to a sandbox-namespaced
    name and let the user override deliberately rather than guess.
    """
    from .project_service import project_service
    from . import serverless_publish_service

    state = get_state(project_id)
    if not state.is_scaffolded():
        raise RuntimeError("Sandbox is not scaffolded yet")

    project = project_service.get_project(project_id)
    if project is None:
        raise RuntimeError("Project not found")
    if not project.is_dagster_plus:
        raise RuntimeError("Direct publish is only meaningful for Dagster+ projects.")
    org = project.dagster_plus_org or ""
    token = project_dagster_plus_token(project)
    deployment = project.dagster_plus_deployment or ""
    if not org or not token or not deployment:
        raise RuntimeError("Project is missing a Dagster+ org, token, or deployment.")

    loc_name = location_name or f"designer-sandbox-{project_id[:8]}"

    # Locked for the deploy's whole duration -- it reads whatever's
    # currently on disk under state.dir(). Without this, a component add
    # landing mid-deploy (scaffold_component/write_raw_file/
    # install_community_component all hold this same lock) could publish
    # a half-written file, or its restart could yank the venv out from
    # under the deploy subprocess. A publish being briefly blocked behind
    # another in-flight mutation is the right tradeoff -- a consistent
    # snapshot beats a faster but possibly-torn one.
    async with _lock_for(project_id):
        loop = asyncio.get_event_loop()
        tail = await loop.run_in_executor(
            None,
            serverless_publish_service.run_serverless_deploy,
            state.dir(), state.dir().name, org, token, deployment, loc_name,
            lambda line: _log(state, line),
        )
    return {"location_name": loc_name, "deployment": deployment, "log_tail": tail}


async def proxy_graphql(project_id: str, query: str, variables: dict | None) -> dict:
    """Forward a GraphQL request to this project's Designer-managed loc."""
    state = get_state(project_id)
    if not (state.port and state.is_proc_alive()):
        raise RuntimeError("Designer-managed location is not running")
    url = f"http://127.0.0.1:{state.port}/graphql"
    async with httpx.AsyncClient(timeout=30.0) as client:
        r = await client.post(url, json={"query": query, "variables": variables or {}})
        r.raise_for_status()
        return r.json()


@atexit.register
def _shutdown_all() -> None:
    """Kill all Designer-managed subprocesses when the backend exits."""
    for state in list(_states.values()):
        if state.proc:
            try:
                state.proc.terminate()
            except Exception:
                pass
