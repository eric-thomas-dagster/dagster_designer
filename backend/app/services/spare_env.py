"""One ready-made Python environment, kept for the next new project.

Each project has its own environment, so changing one never breaks another. Nothing is downloaded twice, but filling an
environment still means putting some 20,000 files in place, which takes Windows 25 seconds or more. Every new project
starts from the same packages, so once one is set up Designer fills a spare in the background. The next project gets it by
a rename, and its own `uv sync` then only installs the project itself (and any version that has changed since).

`uv venv --relocatable` is what makes the move safe: launchers find Python next to themselves rather than by full path.
"""

import os
import shutil
import subprocess
import threading
from pathlib import Path

from ..core import offline_bundle
from ..core.uv_binary import find_uv_binary

# Beside the projects, so moving it into one is a rename and not a copy.
FOLDER = ".designer_spare_env"
WAIT_BEFORE_FILLING = 120  # seconds after a project's own install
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


def prepare(projects_dir: Path, project_dir: Path) -> bool:
    """Fill a spare with the packages the project just installed. Slow; call it off the event loop, once nobody waits."""
    if offline_bundle.offline_mode_active() or (_ready(projects_dir) / "pyvenv.cfg").is_file():
        return False
    if not _building.acquire(blocking=False):
        return False
    build = Path(projects_dir) / FOLDER / "building"
    try:
        shutil.rmtree(build, ignore_errors=True)  # left by a Designer that was closed half way
        build.mkdir(parents=True)
        for name in ("pyproject.toml", "uv.lock"):
            shutil.copy2(Path(project_dir) / name, build / name)
        env = {**os.environ, "UV_NO_WORKSPACE": "1"}
        env.pop("VIRTUAL_ENV", None)
        python = Path(project_dir) / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        for args in (["venv", "--relocatable", "--python", str(python), ".venv"], ["sync", "--no-install-project", "--frozen"]):
            done = subprocess.run([find_uv_binary("uv"), *args], cwd=str(build), env=env, capture_output=True, text=True,
                                  encoding="utf-8", errors="replace", timeout=900, creationflags=_quiet())
            if done.returncode != 0:
                print(f"[Spare environment] Not made: {done.stderr[-500:]}", flush=True)
                return False
        os.rename(build / ".venv", _ready(projects_dir))
        print("[Spare environment] Ready for the next new project", flush=True)
        return True
    except (OSError, subprocess.SubprocessError) as e:
        print(f"[Spare environment] Not made: {e}", flush=True)
        return False
    finally:
        shutil.rmtree(build, ignore_errors=True)
        _building.release()
