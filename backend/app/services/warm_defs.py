"""Keeps one `dg list defs` started and waiting, so checking a project after a save takes about a second, not ten.

See scripts/warm_list_defs.py for what the process does. `prepare` starts one, `take` hands it over for a single load, and
callers run dg the ordinary way whenever `take` gives None or the load fails. Only the most recent project has one, for at
most IDLE_SECONDS.
"""
import hashlib
import os
import subprocess
import threading
from pathlib import Path

from ..core.console_isolation import isolated_console_kwargs
from .component_schema_store import _site_packages

IDLE_SECONDS = 600.0
NOT_USABLE = 75  # the script's exit code when it can't stand in for dg
SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "warm_list_defs.py"


def _key(project_dir: Path, work_dir: Path, env: dict[str, str]) -> str | None:
    """Everything the process has already read by the time it is used; a change to any of it means start over."""
    site = _site_packages(project_dir)
    if site is None:
        return None
    h = hashlib.sha256(f"{project_dir}\0{work_dir}\0{sorted(env.items())}".encode("utf-8", "replace"))
    try:
        for entry in sorted(os.scandir(site), key=lambda e: e.name):
            if entry.name.endswith((".dist-info", ".pth")):
                h.update(f"{entry.name}\0{entry.stat().st_mtime_ns}\n".encode("utf-8", "replace"))
        for name in (".env", "dagster.yaml"):
            f = work_dir / name
            h.update(f.read_bytes() if f.is_file() else b"-")
    except OSError:
        return None
    return h.hexdigest()


class WarmDefs:
    def __init__(self, project_dir: Path, work_dir: Path, env: dict[str, str], key: str, proc: subprocess.Popen):
        self.project_dir, self.work_dir, self.env, self.key, self.proc = project_dir, work_dir, env, key, proc
        self.timer = threading.Timer(IDLE_SECONDS, _expire, args=(self,))
        self.timer.daemon = True
        self.timer.start()

    def run(self, timeout: float) -> subprocess.CompletedProcess:
        """Load the project now. Blocking. Output is bytes, as dg wrote it."""
        try:
            out, err = self.proc.communicate(b"go\n", timeout=timeout)
        except subprocess.TimeoutExpired:
            self.stop()
            raise
        finally:
            prepare(self.project_dir, self.work_dir, self.env)  # someone who saved once is likely to save again
        return subprocess.CompletedProcess("warm dg list defs", self.proc.returncode, out, err)

    def stop(self) -> None:
        self.timer.cancel()
        try:
            self.proc.kill()
            self.proc.wait(timeout=5)  # Windows can't replace or delete package files while it has them open
        except (OSError, subprocess.TimeoutExpired):
            pass
        for f in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            try:
                if f:
                    f.close()
            except OSError:
                pass


_current: WarmDefs | None = None
_lock = threading.Lock()


def prepare(project_dir: Path, work_dir: Path, env: dict[str, str]) -> bool:
    """Have a process ready for this project. Quick and safe to call often; never raises."""
    global _current
    from ..core.uv_binary import venv_bin_path
    project_dir, work_dir = project_dir.resolve(), work_dir.resolve()
    python = venv_bin_path(project_dir / ".venv", "python")
    key = _key(project_dir, work_dir, env) if python.exists() else None
    if key is None:
        return False
    with _lock:
        if _current and _current.key == key and _current.proc.poll() is None:
            return True
        if _current:
            _current.stop()
            _current = None
        try:
            proc = subprocess.Popen(
                [str(python), str(SCRIPT), str(work_dir)], cwd=str(SCRIPT.parent.parent), env=env,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **isolated_console_kwargs(),
            )
        except OSError:
            return False
        _current = WarmDefs(project_dir, work_dir, env, key, proc)
        return True


def take(project_dir: Path, work_dir: Path, env: dict[str, str]) -> WarmDefs | None:
    """The waiting process if it still matches the project's packages and environment. The caller must `run` it."""
    global _current
    with _lock:
        warm = _current
        if warm is None or warm.project_dir != project_dir.resolve():
            return None
        _current = None
        if warm.proc.poll() is None and warm.key == _key(project_dir.resolve(), work_dir.resolve(), env):
            warm.timer.cancel()
            return warm
        warm.stop()
        return None


def _expire(warm: WarmDefs) -> None:
    global _current
    with _lock:
        if _current is warm:
            _current = None
            warm.stop()


def stop(project_dir: Path | None = None) -> None:
    """Before packages are installed or a folder is deleted. Waits until the process has let go of its files."""
    global _current
    with _lock:
        if _current and (project_dir is None or _current.project_dir == project_dir.resolve()):
            _current.stop()
            _current = None
