"""Trying an agent out before it's added: one run with the settings on screen, followed step by step (scripts/try_agent.py does the run)."""
import json
import os
import subprocess
import threading
import time
import uuid
from pathlib import Path
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from ..core.uv_binary import project_subprocess_env
from . import component_dependencies
from .warehouse_recipe_service import read_env_file

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "try_agent.py"
LONGEST = 900.0
ROWS = 5
_tries: dict[str, dict[str, Any]] = {}


def source_for(settings: dict[str, Any], text: str, rows: Any) -> dict[str, Any]:
    """What goes in: the text typed for this try, else what the agent would read. `rows(asset)` gives a table's saved rows, or None."""
    if text.strip():
        return {"kind": "literal", "text": text}
    source = settings.get("source") or {}
    kind = source.get("kind") or "literal"
    if kind in ("file", "url"):
        return source
    if kind == "upstream_asset":
        found = rows(str(source.get("upstream_asset_key") or ""))
        if not found or not found.get("rows"):
            raise ValueError("That table has no saved rows to try with. Run it first, or type something to try with.")
        return {"kind": "literal", "text": json.dumps(found["rows"][:ROWS], default=str, ensure_ascii=False)}
    if kind == "literal" and str(source.get("text") or "").strip() and "{input}" not in str(source["text"]):
        text = str(source["text"])
        if settings.get("partition_type") == "daily":  # a try belongs to no day, so it is told today's
            zone = settings.get("partition_timezone") or "UTC"
            text = text.replace("{partition_key}", datetime.now(ZoneInfo(zone)).date().isoformat())
        return {"kind": "literal", "text": text}
    raise ValueError("Type something for it to work on.")


def start(project_id: str, python: Path, folder: Path, request: dict[str, Any], only: str | None = None, after: str | None = None) -> str:
    """One at a time for each project: a new one takes the place of the last. `only`: that step alone, with the answers of the try `after`."""
    steps, kept = {}, {}
    if only:
        last = _tries.get(after or "")
        if last is None or last["project"] != project_id:
            raise ValueError("The answers of the last try aren't there any more. Try the whole agent once.")
        ids = [s.get("id") for s in request["attributes"].get("steps") or [] if isinstance(s, dict)]
        before = ids[:ids.index(only)] if only in ids else ids
        if only not in ids or any(i not in last["kept"] for i in before):
            raise ValueError("The steps before this one have no answers yet. Try the whole agent once.")
        kept = {k: v for k, v in last["kept"].items() if k in ids and k != only}
        steps = {k: v for k, v in last["steps"].items() if k in kept}
        request = {**request, "only": only, "kept": kept}
    for other in [t for t in _tries.values() if t["project"] == project_id]:
        stop(other["id"])
        _tries.pop(other["id"], None)
    job = {"id": uuid.uuid4().hex, "project": project_id, "state": "preparing", "steps": steps, "kept": dict(kept), "error": None, "process": None, "began": time.time()}
    _tries[job["id"]] = job
    threading.Thread(target=_run, args=(job, python, folder, request), daemon=True).start()
    return job["id"]


def _run(job: dict[str, Any], python: Path, folder: Path, request: dict[str, Any]) -> None:
    try:
        failed = component_dependencies.ensure_dependencies(folder, ["agentic_pipeline"], [("agentic_pipeline", request["attributes"])])["failed"]
        if failed:
            job.update(state="failed", error=f"What it needs couldn't be installed. {failed}")
            return
        if job["state"] != "preparing":
            return
        saved = {k: v for k, v in read_env_file(folder).items() if v}
        process = subprocess.Popen([str(python), str(SCRIPT)], cwd=str(folder), env={**project_subprocess_env(folder), **saved}, text=True, encoding="utf-8",
                                   errors="replace", stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        job["process"] = process
        if job["state"] != "preparing":  # stopped while it was starting
            _kill(process)
            return
        job["state"] = "running"
        clock = threading.Timer(LONGEST, lambda: _end(job, f"It took more than {int(LONGEST // 60)} minutes, so it was stopped."))
        clock.daemon = True
        clock.start()
        said: list[str] = []
        listener = threading.Thread(target=lambda: said.extend(process.stderr), daemon=True)
        listener.start()
        process.stdin.write(json.dumps(request, default=str))
        process.stdin.close()
        for line in process.stdout:
            if line.startswith("@@TRY "):
                take(job, json.loads(line[6:]))
        process.wait()
        clock.cancel()
        listener.join(2)
        if job["state"] == "running":
            job.update(state="failed", error=(said or ["It stopped before the end."])[-1].strip()[:500])
    except Exception as e:  # noqa: BLE001 -- nobody waits for this thread: say it on screen
        if job["state"] in ("preparing", "running"):
            job.update(state="failed", error=str(e) or type(e).__name__)


def take(job: dict[str, Any], event: dict[str, Any]) -> None:
    if job["state"] != "running":
        return
    if event.get("finished"):
        job.update(state="done" if event["ok"] else "failed", error=event.get("error"))
    else:
        if "kept" in event:  # everything the step came to, for trying another one again: too much for the screen
            job["kept"][event["step"]] = event["kept"]
        job["steps"][event["step"]] = {k: v for k, v in event.items() if k not in ("step", "kept")}


def _kill(process: Any) -> None:
    """With the tool servers it started."""
    if process is None or process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(process.pid)], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        process.kill()


def _end(job: dict[str, Any], why: str | None) -> None:
    if job["state"] in ("preparing", "running"):
        job.update(state="failed" if why else "stopped", error=why)
        _kill(job["process"])


def stop(job_id: str) -> None:
    if job := _tries.get(job_id):
        _end(job, None)


def status(job_id: str) -> dict[str, Any] | None:
    job = _tries.get(job_id)
    return {k: job[k] for k in ("id", "state", "steps", "error")} if job else None
