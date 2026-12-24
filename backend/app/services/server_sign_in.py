"""Signing in to MCP servers that take a login in the browser instead of a key (Notion, Linear and many others).

The login is kept in the user's home folder, outside the project, so it is never published or committed with it.
"""
import json
import socket
import subprocess
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..core.uv_binary import project_subprocess_env

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "sign_in_to_server.py"
KEPT = "~/.dagster-designer/sign-ins"
_LONGEST = 330.0  # the library itself waits five minutes for the browser
_jobs: dict[str, dict[str, Any]] = {}


def folder_of(job: str) -> str:
    return f"{KEPT}/{job}"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("localhost", 0))
        return s.getsockname()[1]


def start(python: Path, project_folder: Path, url: str, prepare: Callable[[], str | None]) -> str:
    """`prepare` installs what the sign-in needs, and says what went wrong if it couldn't."""
    for other in [j for j in _jobs.values() if j["state"] in ("preparing", "waiting")]:  # one page at a time: the earlier one was given up on
        _stop(other, "Another sign-in was started.")
    job = uuid.uuid4().hex
    _jobs[job] = {"id": job, "url": url, "state": "preparing", "link": None, "error": None, "tools": [], "process": None, "began": time.monotonic()}
    threading.Thread(target=_run, args=(_jobs[job], python, project_folder, prepare), daemon=True).start()
    return job


def _run(job: dict[str, Any], python: Path, project_folder: Path, prepare: Callable[[], str | None]) -> None:
    try:
        why = prepare()
        if why or job["state"] != "preparing":
            job.update(state="error", error=job["error"] or why)
            return
        _sign_in(job, python, project_folder)
    except Exception as e:  # noqa: BLE001 -- nobody waits for this thread: say it on the form
        job.update(state="error", error=str(e) or type(e).__name__)


def _sign_in(job: dict[str, Any], python: Path, project_folder: Path) -> None:
    process = subprocess.Popen([str(python), str(SCRIPT)], cwd=str(project_folder), env=project_subprocess_env(project_folder), text=True,
                               encoding="utf-8", errors="replace", stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    job.update(process=process, state="waiting", began=time.monotonic())
    process.stdin.write(json.dumps({"url": job["url"], "folder": str(Path(folder_of(job["id"])).expanduser()), "port": _free_port()}))
    process.stdin.close()
    for line in job["process"].stdout:
        if line.startswith("@@LINK "):
            job["link"] = json.loads(line[7:])
        elif line.startswith("@@DONE ") and job["state"] == "waiting":
            answer = json.loads(line[7:])
            job.update(error=answer.get("error"), tools=answer.get("tools") or [], state="error" if answer.get("error") else "done")
    job["process"].wait()
    if job["state"] == "waiting":
        job.update(state="error", error="The sign-in stopped before it was finished.")


def _stop(job: dict[str, Any], why: str) -> None:
    job.update(state="error", error=why)
    if job["process"]:
        job["process"].kill()


def status(job_id: str) -> dict[str, Any] | None:
    job = _jobs.get(job_id)
    if job is None:
        return None
    if job["state"] == "waiting" and time.monotonic() - job["began"] > _LONGEST:
        _stop(job, "Nobody signed in for five minutes.")
    return {k: job[k] for k in ("state", "link", "error", "tools")}


def cancel(job_id: str) -> None:
    job = _jobs.get(job_id)
    if job and job["state"] in ("preparing", "waiting"):
        _stop(job, "Cancelled.")


def finished(job_id: str, url: str) -> dict[str, Any] | None:
    """The sign-in, when it worked and was for this address."""
    job = _jobs.get(job_id)
    return job if job and job["state"] == "done" and job["url"] == url else None

