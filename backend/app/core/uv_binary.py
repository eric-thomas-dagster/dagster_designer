"""Resolves the `uv` / `uvx` executables.

Not just `shutil.which` because GUI-launched processes (double-clicking the
app, or Dagster Designer's own Tauri shell) don't always inherit the same
PATH a login shell does, so we also check uv's own well-known per-user
install location before giving up.
"""

import os
import shutil
import sys
from pathlib import Path


def _bundled_uv_dir() -> Path | None:
    """The bin/ dir tauri.conf.json's bundle.resources copies vendor/uv/uv
    into (see src-tauri/scripts/fetch-uv.sh), if this is a packaged app.
    This is the one source we can be certain actually exists in a real
    install -- the whole reason it's bundled is that plain `uv`/`uvx` on
    PATH is not guaranteed at all, so callers that skip this and shell out
    to bare "uv" (relying on PATH alone) will break on any machine that
    doesn't happen to have uv installed system-wide.
    <this file>.parents: [0]=core, [1]=app, [2]=backend, [3]=Resources
    """
    resources_dir = Path(__file__).resolve().parents[3]
    bin_dir = resources_dir / "bin"
    return bin_dir if bin_dir.is_dir() else None


def find_uv_binary(name: str = "uv") -> str:
    # Whoever asks is about to run uv, which may replace packages. Windows refuses that while a process has them open.
    from ..services import warm_defs
    warm_defs.stop()
    bundled_dir = _bundled_uv_dir()
    if bundled_dir:
        bundled = bundled_dir / name
        if bundled.exists():
            return str(bundled)
    found = shutil.which(name)
    if found:
        return found
    fallback = Path.home() / ".local" / "bin" / name
    if fallback.exists():
        return str(fallback)
    return name  # last resort -- let the OS raise if it's truly not on PATH


def venv_bin_path(venv_dir: Path, name: str) -> Path:
    """Path to an executable inside a project's own .venv, cross-platform.

    A venv puts its binaries in bin/ with no extension on macOS/Linux, but
    in Scripts/ with a .exe extension on Windows -- and that .exe applies
    to console-script entry points too (dg.exe, dagster.exe), not just
    python.exe itself. Every hardcoded `venv_dir / "bin" / name` in this
    codebase (there were ~25 of them, scattered across a dozen files) only
    ever worked on macOS/Linux; confirmed live on a real Windows box that
    they fail with a literal "not found at .../.venv/bin/dg" error, since
    that path never exists there at all.
    """
    if sys.platform == "win32":
        return venv_dir / "Scripts" / f"{name}.exe"
    return venv_dir / "bin" / name


def project_subprocess_env(project_dir: Path, fast_load: bool = False) -> dict[str, str]:
    """A subprocess env for running a PROJECT's own dg/uv/dbt tooling.

    Points VIRTUAL_ENV/PATH at the PROJECT's own .venv -- not just drops
    them -- and clears PYTHONHOME. This backend process runs from its own
    venv (backend/.venv), which sets VIRTUAL_ENV in ITS environment;
    naively inheriting that (or popping it without replacing it) breaks
    any dbt-backed component's nested `dbt parse`/`dbt build` subprocess,
    which resolves its adapter plugin (dbt-duckdb, dbt-snowflake, ...) off
    PATH/VIRTUAL_ENV, not off dg's own resolved binary path -- surfacing
    as "Could not find adapter type duckdb!" even though the project's own
    venv has the adapter installed. Also silences a spurious "the active
    virtual environment does not match the project virtual environment"
    warning `dg` prints on every invocation otherwise, which was noise
    except when it buried a real error underneath it.

    Confirmed live as the root cause of independent incidents in three
    different call sites this session (validate_project, asset
    introspection's dg list defs, a component-schema inspect-component
    call), each of which had partially or fully skipped this -- one
    tested helper instead of re-deriving it per call site.

    `fast_load=True` is for calls that BUILD definitions (`dg list defs`,
    `dg launch`, ...) and don't need the component library advertised: when
    the "Fast local loading" app setting is on, it tells
    dagster-community-components to skip generating a schema for every one of
    its ~1,400 component types (~5-6s per load). Only ever set in Designer's
    own subprocess environment -- never written to project files -- so
    deployed code locations keep advertising the full library. Needs
    dagster-community-components >= 0.10.110; older versions ignore it.
    """
    venv_dir = project_dir / ".venv"
    bin_dir = venv_bin_path(venv_dir, "dg").parent
    env = os.environ.copy()
    if fast_load:
        from . import app_settings
        if app_settings.get("fast_local_loading"):
            env["DAGSTER_COMMUNITY_COMPONENTS_SKIP_LIBRARY_JSON"] = "1"
    env["VIRTUAL_ENV"] = str(venv_dir.resolve())
    from ..services import system_tools
    env["PATH"] = f"{bin_dir}{os.pathsep}{system_tools.with_folders(env.get('PATH', ''))}"
    env.pop("PYTHONHOME", None)
    # Windows pipes default to the ANSI code page (cp1252), so a description with an em dash came back as byte 0x97,
    # failed the UTF-8 decode of `dg list defs --json` and showed as "Project validation failed". Make the project's
    # Python write UTF-8 everywhere.
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    # Lets a dbt profiles.yml reference the project's real data/ dir via
    # `{{ env_var('DESIGNER_PROJECT_DATA_DIR') }}` instead of a relative
    # path -- confirmed live as the root cause of a real materialize
    # failure: a state-backed dbt component's `.local_defs_state` staging
    # copies the dbt project (profiles.yml included) into a nested cache
    # directory at a DIFFERENT depth than its canonical location, so a
    # relative duckdb path that resolves correctly from one breaks from
    # the other ("Cannot open file .../local_defs_state/data/foo.duckdb:
    # No such file or directory" -- two directory levels short of the
    # real project data dir). An absolute path sidesteps the staging
    # depth entirely, regardless of which copy of profiles.yml dbt
    # actually reads from for a given invocation.
    env["DESIGNER_PROJECT_DATA_DIR"] = str((project_dir / "data").resolve())
    # Where the tools agents look things up with write down what they gave (services/receipt_store.py). They name it as
    # {{ env.DESIGNER_RECEIPTS }}: a deployed project hasn't got it, so there they write nothing instead of failing on a file they can't make.
    env["DESIGNER_RECEIPTS"] = str((project_dir / ".designer_dagster_home" / "context-receipts.sqlite3").absolute())
    return env


def env_with_bundled_uv_on_path(base_env: dict[str, str] | None = None) -> dict[str, str]:
    """A copy of `base_env` (or the current environment, if omitted) with
    the bundled uv/uvx's own directory prepended to PATH.

    Needed when shelling out to a THIRD-PARTY tool (e.g. the
    dagster-community-components-cli, launched via our resolved uvx) that
    itself internally invokes bare "uv" -- we can't fix that tool's own
    source, but since we control the environment it runs in, putting our
    bundled uv on PATH lets its own subprocess calls find it exactly the
    way find_uv_binary() lets our own calls find it.

    Pass `project_subprocess_env(project_dir)` as `base_env` when the
    third-party tool is ALSO operating on a specific project's own venv
    (e.g. a nested `uv add` run against that project) -- this function's
    old no-argument form only ever copied the ambient environment, so
    VIRTUAL_ENV still leaked from wherever this backend process itself
    runs from, same class of bug as the dbt-adapter-resolution issue this
    module's other helper (project_subprocess_env) exists to fix.
    """
    env = dict(base_env) if base_env is not None else os.environ.copy()
    bundled_dir = _bundled_uv_dir()
    if bundled_dir:
        path_dir = _windows_exe_dir(bundled_dir) if sys.platform == "win32" else bundled_dir
        env["PATH"] = f"{path_dir}{os.pathsep}{env.get('PATH', '')}"
    return env


def _windows_exe_dir(bundled_dir: Path, cache_root: Path | None = None) -> Path:
    """A directory holding the bundled uv/uvx as uv.exe/uvx.exe.

    The installer ships them as bin/uv and bin/uvx with no extension, which is
    fine when we run them by full path but invisible to a third-party tool that
    runs a bare "uv": Windows resolves that only to uv.exe. So copy them, once
    per change, to a per-user folder under their .exe names. Falls back to the
    bundled dir itself if they already have the extension or the copy fails.
    """
    if (bundled_dir / "uv.exe").exists() or not (bundled_dir / "uv").exists():
        return bundled_dir
    root = cache_root or Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    target = root / "dagster-designer" / "uv-bin"
    try:
        target.mkdir(parents=True, exist_ok=True)
        for name in ("uv", "uvx"):
            src = bundled_dir / name
            if not src.exists():
                continue
            dst = target / f"{name}.exe"
            st = src.stat()
            if dst.exists() and dst.stat().st_size == st.st_size and dst.stat().st_mtime >= st.st_mtime:
                continue
            tmp = target / f"{name}.exe.tmp{os.getpid()}"
            shutil.copy2(src, tmp)
            os.replace(tmp, dst)
        return target
    except OSError:
        return bundled_dir
