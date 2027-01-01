"""Trying an agent out before it's added: one run with the settings on screen, followed step by step (scripts/try_agent.py does the run)."""
import atexit
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from ..core.uv_binary import project_subprocess_env
from . import component_dependencies, made_files
from .warehouse_recipe_service import read_env_file

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "try_agent.py"
LONGEST = 900.0
# How long a step waits for a program such as Claude Code, unless it says so itself.
PROGRAM = 1800.0
PROGRAMS = ("claude_code", "claude_cloud_task", "codex", "opencode", "vibe", "hermes")
ROWS = 5
_tries: dict[str, dict[str, Any]] = {}
# The charts and files that tries made, by the id of the try. They outlive it: earlier answers in a conversation still show theirs.
_files: dict[str, dict[str, Any]] = {}
MOST_FOLDERS = 100


# What a run for this moment would be called. Dagster's weeks start on Sunday.
_SPLIT = {"hourly": lambda now: now.strftime("%Y-%m-%d-%H:00"), "daily": lambda now: now.date().isoformat(),
          "weekly": lambda now: (now.date() - timedelta(days=now.isoweekday() % 7)).isoformat(), "monthly": lambda now: now.date().replace(day=1).isoformat()}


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
        if "{partition_key}" in text and settings.get("partition_type") in _SPLIT:  # a try belongs to no date, so it is told the one of now
            zone = str(settings.get("partition_timezone") or "UTC")
            try:
                now = datetime.now(ZoneInfo(zone))
            except (KeyError, ValueError) as e:
                raise ValueError(f"There is no time zone '{zone}'. Use one such as Europe/Amsterdam.") from e
            text = text.replace("{partition_key}", _SPLIT[settings["partition_type"]](now))
        return {"kind": "literal", "text": text}
    raise ValueError("Type something for it to work on.")


def runs_tool(project: Any, attributes: dict[str, Any], there: set[str]) -> list[dict[str, Any]]:
    """The tool that looks at this project's runs, for an agent that uses it before it's added: saving the agent is what puts it in the project (runsOf in agentLookups.ts)."""
    name = next((n for n in re.findall(r'"server_resource_key": "([^"]+)"', json.dumps(attributes, default=str)) if n.startswith("runs_lookup") and n not in there), None)
    if not name:
        return []
    module = getattr(project, "root_module", None)
    more = {"definitions_module": f"{module}.definitions", "max_result_chars": 24000} if module and not getattr(project, "is_imported", False) else {}
    return [{"key": name, "type": "dagster_community_components.DagsterInstanceToolsComponent", "attributes": {"mcp_server_resource_key": name, **more}}]


def longest(attributes: dict[str, Any]) -> float:
    """Seconds a try may take: a program that does research can need far more than a few questions to a model."""
    def allowed(step: dict[str, Any]) -> float:
        try:
            return float(step.get("timeout_seconds") or PROGRAM)
        except (TypeError, ValueError):  # {{ env.X }}: only known when it runs
            return PROGRAM

    steps = [s for s in attributes.get("steps") or [] if isinstance(s, dict)]
    return max(LONGEST, sum(allowed(s) + 60 for s in steps if s.get("op") in PROGRAMS))


def _forget(talk: dict[str, Any]) -> None:
    """Takes away what Claude Code kept of a conversation. Only files named after it, and the folder that was made for it."""
    if talk.get("session"):
        config = Path(talk.get("account") or os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude").expanduser()
        for found in config.glob(f"projects/*/{uuid.UUID(talk['session'])}*"):
            shutil.rmtree(found, ignore_errors=True) if found.is_dir() else found.unlink(missing_ok=True)
            if talk.get("made"):
                for empty in (found.parent / "memory", found.parent):
                    try:
                        empty.rmdir()
                    except OSError:
                        pass  # not there, or something else is in it


def _tidy(gone: list[dict[str, Any]]) -> None:
    """After these tries: the conversations and folders that no other try still needs."""
    needed = [t for job in _tries.values() for t in job["talks"].values()]
    for talk in [t for job in gone for t in job["talks"].values()]:
        if not any(t["session"] == talk["session"] for t in needed):
            _forget(talk)
    for made in {m for job in gone for m in [job.get("made"), *(t.get("made") for t in job["talks"].values())] if m}:
        if not any(t.get("made") == made for t in needed):
            shutil.rmtree(made, ignore_errors=True)


def _folder_for_files(job: dict[str, Any]) -> str:
    while len(_files) >= MOST_FOLDERS:
        shutil.rmtree(_files.pop(next(iter(_files)))["folder"], ignore_errors=True)
    _files[job["id"]] = {"folder": tempfile.mkdtemp(prefix="designer_try_files_"), "made": []}
    return _files[job["id"]]["folder"]


def _made(job: dict[str, Any]) -> list[dict[str, Any]]:
    """The files its tools wrote, from the list that the library keeps next to them. Nothing outside their folder."""
    kept = _files[job["id"]]
    for manifest in sorted(Path(kept["folder"]).glob("*/manifest.json")):
        kept["made"] += made_files.in_folder(manifest.parent)
    return made_files.shown(kept["made"])


def files_of(job_id: str) -> list[dict[str, Any]]:
    return list((_files.get(job_id) or {}).get("made", []))


def file_of(job_id: str, file_id: str) -> dict[str, Any] | None:
    return next((m for m in (_files.get(job_id) or {}).get("made", []) if m["id"] == file_id and m["path"].is_file()), None)


def _forget_all() -> None:
    gone = list(_tries.values())
    for job in gone:  # nobody would hear what it says any more
        _end(job, None)
    _tries.clear()
    _tidy(gone)
    for kept in _files.values():
        shutil.rmtree(kept["folder"], ignore_errors=True)
    _files.clear()


atexit.register(_forget_all)


def as_kept(answer: dict[str, Any]) -> dict[str, Any]:
    """An answer from a real run the way the steps after it read it. `picked` goes under each name a choice can have."""
    picked = answer.get("picked")
    return {"text": str(answer.get("text") or ""), **({"outcome": picked, "label": picked, "selected_specialist": picked} if picked else {})}


def start(project_id: str, python: Path, folder: Path, request: dict[str, Any], only: str | None = None, after: str | None = None, reply: str | None = None,
          given: dict[str, dict[str, Any]] | None = None) -> str:
    """One at a time for each project: a new one takes the place of the last. `only`: that step alone, with the answers of the try `after`.
    `reply`: what to say to that step, which carries on from what it did instead of starting over.
    `given`: what the steps before it answered in a real run, in place of a try."""
    steps, kept, talks, said = {}, {}, {}, None
    if only and given is not None:
        if only not in [s.get("id") for s in request["attributes"].get("steps") or [] if isinstance(s, dict)]:
            raise ValueError("That step isn't in this agent any more.")
        request = {**request, "only": only, "kept": {k: as_kept(v) for k, v in given.items() if k != only}}
    elif only:
        last = _tries.get(after or "")
        if last is None or last["project"] != project_id:
            raise ValueError("The answers of the last try aren't there any more. Try the whole agent once.")
        ids = [s.get("id") for s in request["attributes"].get("steps") or [] if isinstance(s, dict)]
        before = ids[:ids.index(only)] if only in ids else ids
        if only not in ids or any(i not in last["kept"] for i in before):
            raise ValueError("The steps before this one have no answers yet. Try the whole agent once.")
        kept = {k: v for k, v in last["kept"].items() if k in ids and k != only}
        steps = {k: v for k, v in last["steps"].items() if k in kept}
        talks = {k: v for k, v in last["talks"].items() if k in ids}
        request = {**request, "only": only, "kept": kept}
        if reply:
            if only not in talks:
                raise ValueError("What it did isn't kept any more, so it can't carry on from there. Try it once more first.")
            request = {**request, "reply": reply, "talk": talks[only]}
            said = last["steps"].get(only)
    gone: list[dict[str, Any]] = []
    for other in [t for t in _tries.values() if t["project"] == project_id]:
        stop(other["id"])
        gone.append(_tries.pop(other["id"], other))
    job = {"id": uuid.uuid4().hex, "project": project_id, "state": "preparing", "steps": steps, "kept": dict(kept), "error": None, "process": None, "began": time.time(),
           # What each program step can carry on from, and what the one that is being answered said before.
           "talks": talks, "replying": only if said else None, "said": said, "longest": longest(request["attributes"])}
    _tries[job["id"]] = job
    _tidy(gone)
    threading.Thread(target=_run, args=(job, python, folder, request), daemon=True).start()
    return job["id"]


def env_of(folder: Path, saved: dict[str, str]) -> dict[str, str]:
    env = {**project_subprocess_env(folder), **saved, "DESIGNER_RECEIPTS": ""}
    home = folder.absolute() / ".designer_dagster_home"
    if "DAGSTER_HOME" not in saved and home.is_dir():  # where the tool that looks at the runs finds them; the try itself saves nothing there
        env["DAGSTER_HOME"] = str(home)
    return env


def at_home(attributes: dict[str, Any], folder: Path) -> dict[str, Any]:
    """The step with `{{ project_root }}` filled in: Dagster does that when it loads a step, and a try doesn't go through there."""
    return json.loads(re.sub(r"\{\{\s*project_root\s*\}\}", lambda _: json.dumps(folder.absolute().as_posix())[1:-1], json.dumps(attributes, default=str)))


def _run(job: dict[str, Any], python: Path, folder: Path, request: dict[str, Any]) -> None:
    try:
        failed = component_dependencies.ensure_dependencies(folder, ["agentic_pipeline"], [("agentic_pipeline", request["attributes"])])["failed"]
        if failed:
            job.update(state="failed", error=f"What it needs couldn't be installed. {failed}")
            return
        if job["state"] != "preparing":
            return
        saved = {k: v for k, v in read_env_file(folder).items() if v}
        # What a try looks up says nothing about how much the knowledge is used.
        process = subprocess.Popen([str(python), str(SCRIPT)], cwd=str(folder), env=env_of(folder, saved), text=True, encoding="utf-8",
                                   errors="replace", stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), start_new_session=True)  # so all of it can be ended at once
        job["process"] = process
        if job["state"] != "preparing":  # stopped while it was starting
            _kill(process)
            return
        job["state"] = "running"
        request = {**request, "attributes": at_home(request["attributes"], folder)}
        clock = threading.Timer(job["longest"], lambda: _end(job, f"It took more than {int(job['longest'] // 60)} minutes, so it was stopped."))
        clock.daemon = True
        clock.start()
        said: list[str] = []
        listener = threading.Thread(target=lambda: said.extend(process.stderr), daemon=True)
        listener.start()
        if any(isinstance(s, dict) and s.get("op") == "claude_code" and not s.get("working_directory") and not s.get("repository") for s in request["attributes"].get("steps") or []) and not request.get("reply"):
            job["made"] = tempfile.mkdtemp(prefix="designer_try_")  # Claude Code finds a conversation back by the folder it was in
            request = {**request, "talk_folder": job["made"]}
        process.stdin.write(json.dumps({**request, "files_folder": _folder_for_files(job)}, default=str))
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
        if job.get("id") in _files:
            job["files"] = _made(job)
        job.update(state="done" if event["ok"] else "failed", error=event.get("error"))
    else:
        if "kept" in event:  # everything the step came to, for trying another one again: too much for the screen
            job["kept"][event["step"]] = event["kept"]
        if event.get("talk"):
            old = job["talks"].get(event["step"])
            job["talks"][event["step"]] = event["talk"]
            if old and old["session"] != event["talk"]["session"]:
                _tidy([{"talks": {event["step"]: old}}])
        job["steps"][event["step"]] = {**{k: v for k, v in event.items() if k not in ("step", "kept", "talk")}, **({"can_reply": True} if event["step"] in job["talks"] and event.get("state") == "done" else {})}


def _kill(process: Any) -> None:
    """With the tool servers it started."""
    if process is None or process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(process.pid)], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            process.kill()


def _end(job: dict[str, Any], why: str | None) -> None:
    if job["state"] in ("preparing", "running"):
        job.update(state="failed" if why else "stopped", error=why)
        if job.get("said"):  # it was only being answered: what it said before still stands
            job["steps"][job["replying"]] = job["said"]
        _kill(job["process"])


def stop(job_id: str) -> None:
    if job := _tries.get(job_id):
        _end(job, None)


def status(job_id: str) -> dict[str, Any] | None:
    job = _tries.get(job_id)
    return {**{k: job[k] for k in ("id", "state", "steps", "error")}, "files": job.get("files") or []} if job else None
