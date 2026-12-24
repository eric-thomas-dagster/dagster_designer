"""One warm `scripts.query_local_runs --serve` process per local project.

Every Runs-page / run-status call used to start a fresh Python process that imported dagster (~7s) and opened the
instance: 8-17s per call measured on Windows, more when several overlapped, enough to hit the 30s timeout. The worker
pays that once and then answers each request in milliseconds. Requests to one worker are serialized (one stdin/stdout
pair); a worker that dies, times out or answers garbage is killed and the next request starts a new one. Workers idle
for IDLE_SECONDS are stopped so a closed project doesn't hold a Python process.
"""
import json
import subprocess
import threading
import time
from pathlib import Path

SERVE_PREFIX = "@@QLR "
START_TIMEOUT = 90.0     # the first answer includes the dagster import
REQUEST_TIMEOUT = 45.0
IDLE_SECONDS = 600.0


class WorkerError(RuntimeError):
    pass


class _Worker:
    request_timeout: float | None = None  # None = REQUEST_TIMEOUT

    def __init__(self, python: Path, dagster_home: Path, cwd: Path):
        self.python, self.dagster_home, self.cwd = python, dagster_home, cwd
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()
        self.last_used = time.monotonic()

    def _start(self) -> None:
        log = open(self.dagster_home / "query-worker.log", "a", encoding="utf-8")
        try:
            self.proc = subprocess.Popen(
                [str(self.python), "-m", "scripts.query_local_runs", str(self.dagster_home), "--serve"],
                cwd=str(self.cwd), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        finally:
            log.close()  # the child keeps its own handle
        ready = self._read(START_TIMEOUT)
        if not ready.get("ready"):
            self.stop()
            raise WorkerError(ready.get("error") or "query worker did not start")

    def _read(self, timeout: float) -> dict:
        """Next SERVE_PREFIX line, or WorkerError on timeout / exit. Reads on a helper thread so a hung child
        can't block forever."""
        assert self.proc and self.proc.stdout
        box: dict = {}

        def pump():
            try:
                for line in self.proc.stdout:  # type: ignore[union-attr]
                    if line.startswith(SERVE_PREFIX):
                        box["line"] = line[len(SERVE_PREFIX):]
                        return
            except Exception as e:  # noqa: BLE001
                box["err"] = e

        t = threading.Thread(target=pump, daemon=True)
        t.start()
        t.join(timeout)
        if t.is_alive():
            self.stop()  # closes the pipe, which ends the pump thread
            raise WorkerError(f"query worker gave no answer within {int(timeout)}s")
        if "line" not in box:
            self.stop()
            raise WorkerError(f"query worker exited ({box.get('err') or 'no output'})")
        try:
            return json.loads(box["line"])
        except ValueError as e:
            self.stop()
            raise WorkerError(f"query worker sent invalid output: {e}")

    def request(self, mode: str, args: dict) -> dict:
        with self.lock:
            self.last_used = time.monotonic()
            if self.proc is None or self.proc.poll() is not None:
                self._start()
            assert self.proc and self.proc.stdin
            try:
                self.proc.stdin.write(json.dumps({"mode": mode, "args": args}) + "\n")
                self.proc.stdin.flush()
            except OSError as e:
                self.stop()
                raise WorkerError(f"query worker is gone: {e}")
            out = self._read(self.request_timeout or REQUEST_TIMEOUT)
            self.last_used = time.monotonic()
            return out

    def stop(self) -> None:
        p, self.proc = self.proc, None
        if p is None:
            return
        try:
            p.kill()
            p.wait(timeout=5)  # so its open runs.db handle is released before anyone deletes the folder
        except (OSError, subprocess.TimeoutExpired):
            pass
        for f in (p.stdin, p.stdout):
            try:
                if f:
                    f.close()
            except OSError:
                pass


_workers: dict[str, _Worker] = {}
_workers_lock = threading.Lock()


def query(python: Path, dagster_home: Path, cwd: Path, mode: str, args: dict) -> dict:
    """Blocking; call through asyncio.to_thread. Raises WorkerError when the worker can't answer."""
    key = str(dagster_home)
    with _workers_lock:
        _reap_idle_locked()
        w = _workers.get(key)
        if w is None or w.python != python:
            if w is not None:
                w.stop()
            w = _workers[key] = _Worker(python, dagster_home, cwd)
    return w.request(mode, args)


def _reap_idle_locked() -> None:
    now = time.monotonic()
    for key, w in list(_workers.items()):
        if now - w.last_used > IDLE_SECONDS and w.lock.acquire(blocking=False):
            try:
                w.stop()
                del _workers[key]
            finally:
                w.lock.release()


def stop_for(dagster_home: Path) -> None:
    """Stop one project's worker and wait for it to exit, e.g. before its folder is deleted."""
    with _workers_lock:
        w = _workers.pop(str(dagster_home), None)
    if w is not None:
        with w.lock:
            w.stop()


def stop_all() -> None:
    with _workers_lock:
        for w in _workers.values():
            w.stop()
        _workers.clear()
