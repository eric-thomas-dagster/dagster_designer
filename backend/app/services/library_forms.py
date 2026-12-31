"""The settings of every component in the library, worked out in one go.

Asking for one takes 2 seconds, nearly all of it starting Python and importing dagster; all ~1,800 together take about 20. So
the first form of a library version is answered on its own, and then one quiet process does the rest: from then on every form
opens at once, in every project with that version. Nothing is downloaded or installed for it.
"""
import hashlib
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

from ..core.config import settings
from .component_schema_store import installed_names

PACKAGE = "dagster_community_components"
_SCRIPT_DIR = Path(__file__).resolve().parent.parent.parent
_KEEP_SECONDS = 30 * 86400
_running: dict[Path, tuple[str, subprocess.Popen]] = {}


def folder(project_dir: Path) -> Path | None:
    names = installed_names(project_dir, PACKAGE)
    if names is None:
        return None
    code = (_SCRIPT_DIR / "scripts" / "inspect_component.py").read_bytes()
    key = hashlib.sha256("\n".join(names).encode("utf-8") + code).hexdigest()[:24]
    return settings.data_dir / "cache" / "library_forms" / key


def load(project_dir: Path, component_type: str) -> dict | None:
    package, _, name = component_type.rpartition(".")
    at = folder(project_dir) if package == PACKAGE and name.isidentifier() else None
    if at is None:
        return None
    try:
        return json.loads((at / f"{name}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _forget_old(root: Path) -> None:
    for old in root.iterdir() if root.is_dir() else ():
        try:
            if time.time() - old.stat().st_mtime > _KEEP_SECONDS:
                shutil.rmtree(old, ignore_errors=True)
        except OSError:
            pass


def start(project_dir: Path, python: Path, env: dict) -> None:
    """Does the rest of the library, unless that has been done or is going on."""
    at = folder(project_dir)
    if at is None or (at / ".done").exists():
        return
    if any(p.poll() is None for _, p in _running.values()):
        return
    try:
        _forget_old(at.parent)
        at.mkdir(parents=True, exist_ok=True)
        quiet = {"creationflags": subprocess.BELOW_NORMAL_PRIORITY_CLASS | subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
        _running[project_dir.absolute()] = (at.name, subprocess.Popen(
            [str(python), "-m", "scripts.inspect_component", "--all", PACKAGE, str(at.resolve())],
            cwd=str(_SCRIPT_DIR), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **quiet))
    except OSError as e:
        print(f"[library forms] could not start: {e}", flush=True)


def being_made(project_dir: Path) -> bool:
    """Whether a process is working them out right now, for this project or another with the same library version."""
    at = folder(project_dir)
    return at is not None and any(name == at.name and p.poll() is None for name, p in list(_running.values()))


def start_for(project_dir: Path) -> None:
    """After an install: whoever opens a form next shouldn't be the one who waits. Never fails what it follows."""
    from ..core.uv_binary import project_subprocess_env, venv_bin_path
    try:
        python = venv_bin_path(project_dir / ".venv", "python")
        if python.exists():
            start(project_dir, python, project_subprocess_env(project_dir))
    except Exception as e:  # noqa: BLE001
        print(f"[library forms] could not start: {e}", flush=True)


def stop(project_dir: Path) -> None:
    """Before packages are changed or the project is deleted: Windows can't replace files that are in use. It goes on from
    where it was after the next form."""
    _, process = _running.pop(project_dir.absolute(), ("", None))
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(5)
        except subprocess.TimeoutExpired:
            process.kill()
