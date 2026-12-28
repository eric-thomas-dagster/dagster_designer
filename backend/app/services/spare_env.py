"""One ready-made Python environment, kept for the next new project.

Each project has its own environment, so changing one never breaks another. Nothing is downloaded twice, but filling an
environment still means putting some 20,000 files in place, which takes Windows 25 seconds or more. Every new project
starts from the same packages, so Designer keeps a spare with the newest versions in the background. The next project gets
it by a rename, and its own `uv sync` then only installs the project itself.

`uv venv --relocatable` is what makes the move safe: launchers find Python next to themselves rather than by full path.
"""

import asyncio
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

from ..core import offline_bundle
from ..core.uv_binary import find_uv_binary

# Beside the projects, so moving it into one is a rename and not a copy.
FOLDER = ".designer_spare_env"
WAIT_BEFORE_FILLING = 120  # seconds after a project's own install
CHECK_EVERY = 6 * 3600
_building = threading.Lock()


def _ready(projects_dir: Path) -> Path:
    return Path(projects_dir) / FOLDER / "ready"


def take(projects_dir: Path, project_dir: Path) -> bool:
    """Give the project the spare, if there is one and it has no environment yet. Never raises: without it the project
    installs the ordinary way."""
    venv, spare = Path(project_dir) / ".venv", _ready(projects_dir)
    if venv.exists() or not (spare / "pyvenv.cfg").is_file():
        return False
    try:
        os.rename(spare, venv)
        return True
    except OSError as e:
        print(f"[Spare environment] Couldn't use it ({e}); installing normally", flush=True)
        return False


def _quiet() -> int:
    return subprocess.BELOW_NORMAL_PRIORITY_CLASS | subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0


def precompile(project_dir: Path) -> None:
    """Compile the project's packages ahead of its first load, which is about twice as fast for it. Nobody waits for this,
    and it takes no uv lock, so adding a step meanwhile isn't held up."""
    venv = Path(project_dir) / ".venv"
    site = next((p for p in (venv / "Lib" / "site-packages", *venv.glob("lib/python*/site-packages")) if p.is_dir()), None)
    if site is None or any(site.glob("dagster/__pycache__/*.pyc")):
        return
    python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    try:
        subprocess.run([str(python), "-m", "compileall", "-q", "-j", "2", str(site)], capture_output=True, timeout=600,
                       creationflags=_quiet())
    except (OSError, subprocess.SubprocessError) as e:
        print(f"[Spare environment] Precompiling skipped: {e}", flush=True)


def _packages() -> str:
    from .starter_templates_service import PACKAGES
    listed = lambda names: ", ".join(f'"{n}"' for n in names)
    return (f'[project]\nname = "designer-spare"\nversion = "0"\nrequires-python = ">=3.11,<3.15"\ndependencies = [{listed(["dagster", *PACKAGES])}]\n\n'
            f'[dependency-groups]\ndev = [{listed(["dagster-dg-cli", "dagster-webserver"])}]\n')


def _move(a: Path, b: Path) -> None:
    """Rename, waiting a little when Windows refuses: a virus scanner keeps new files open for a moment."""
    for wait in (1, 2, 4, 8, 15, 0):
        try:
            os.rename(a, b)
            return
        except PermissionError:
            if not wait:
                raise
            time.sleep(wait)


def _clear(folder: Path) -> None:
    """What a Designer that was closed half way left behind. Another one may be at work right now, so only what is old."""
    for left in [*folder.glob("building*"), *folder.glob("old*")]:
        try:
            if time.time() - left.stat().st_mtime > 3600:
                shutil.rmtree(left, ignore_errors=True)
        except OSError:
            pass


def freshen(projects_dir: Path) -> bool:
    """Have a spare with today's versions. An old one is slow to use: swapping only the component library for its next
    version takes Windows 20 seconds. Takes a while, so call it off the event loop. True when a new one was made."""
    if offline_bundle.offline_mode_active() or not Path(projects_dir).is_dir() or not _building.acquire(blocking=False):
        return False
    folder, ready = Path(projects_dir) / FOLDER, _ready(projects_dir)
    build, old, versions = folder / f"building-{os.getpid()}", folder / f"old-{os.getpid()}", folder / "uv.lock"
    env = {**os.environ, "UV_NO_WORKSPACE": "1", "UV_COMPILE_BYTECODE": "0"}
    env.pop("VIRTUAL_ENV", None)

    def uv(*args: str) -> bool:
        done = subprocess.run([find_uv_binary("uv"), *args], cwd=str(build), env=env, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=900, creationflags=_quiet())
        if done.returncode != 0:
            print(f"[Spare environment] Not made: {done.stderr[-500:]}", flush=True)
        return done.returncode == 0

    try:
        _clear(folder)
        build.mkdir(parents=True)
        (build / "pyproject.toml").write_text(_packages(), encoding="utf-8")
        if not uv("lock"):
            return False
        if (ready / "pyvenv.cfg").is_file() and versions.is_file() and versions.read_bytes() == (build / "uv.lock").read_bytes():
            return False
        if not (uv("venv", "--relocatable", ".venv") and uv("sync", "--no-install-project", "--frozen")):
            return False
        precompile(build)
        if ready.exists():
            _move(ready, old)
        _move(build / ".venv", ready)
        shutil.copy2(build / "uv.lock", versions)
        print("[Spare environment] Ready for the next new project", flush=True)
        return True
    except (OSError, subprocess.SubprocessError) as e:
        print(f"[Spare environment] Not made: {e}", flush=True)
        return False
    finally:
        for left in (build, old):
            shutil.rmtree(left, ignore_errors=True)
        _building.release()


async def keep_fresh(projects_dir: Path) -> None:
    """From a while after Designer starts: the first new project should be quick too, and new versions come out while it's open."""
    while not os.environ.get("DESIGNER_NO_SPARE_ENV"):
        await asyncio.sleep(WAIT_BEFORE_FILLING)
        await asyncio.to_thread(freshen, projects_dir)
        await asyncio.sleep(CHECK_EVERY)
