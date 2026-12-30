"""Scheduled tasks from Claude that can become agents here. They come from three places: the signed-in Claude Code, which can
list the cloud tasks; the tasks Claude's desktop app runs on this computer, for Code and for Cowork; and a Claude Code conversation that hands them over with the
`bring_claude_tasks` tool. Those from an account wait in Designer's data folder until the person brings it over or takes it off the list."""

import asyncio
import hashlib
import json
import os
import re
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import yaml

from ..core.config import settings
from .claude_accounts import environment
from .dagster_ai_service import find_claude_cli
from .local_time import time_zone

LONGEST_PROMPT = 200_000


def _file() -> Path:
    return settings.data_dir / "claude_tasks.json"


def _waiting() -> list[dict[str, Any]]:
    try:
        found = json.loads(_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return [t for t in found if isinstance(t, dict) and t.get("id") and t.get("prompt")] if isinstance(found, list) else []


def _keep(tasks: list[dict[str, Any]]) -> None:
    target, new = _file(), _file().with_suffix(".tmp")
    new.write_text(json.dumps(tasks, indent=1, ensure_ascii=False), encoding="utf-8")
    new.replace(target)


def _id(name: str) -> str:
    return hashlib.sha256(name.strip().lower().encode("utf-8")).hexdigest()[:12]


def local_schedule(cron: str | None, zone: str | None) -> tuple[str | None, str | None]:
    """The schedule on the clock of this computer: Claude's cloud tasks are kept in UTC. As it was when that can't be told."""
    cron, here = " ".join((cron or "").split()), time_zone()
    if len(cron.split()) != 5:
        return None, None
    zone = zone or "UTC"
    minute, hour, day, month, weekday = cron.split()
    if not here or here == zone or not (minute.isdigit() and hour.isdigit()):
        return cron, zone
    try:
        there = datetime.now(ZoneInfo(zone)).replace(hour=int(hour), minute=int(minute), second=0, microsecond=0)
        local = there.astimezone(ZoneInfo(here))
    except (KeyError, ValueError, OSError):
        return cron, zone
    if local.date() != there.date() and (day, month, weekday) != ("*", "*", "*"):
        return cron, zone  # it would be on another day of the week here
    return f"{local.minute} {local.hour} {day} {month} {weekday}", here


def _model(told: Any) -> str | None:
    """The model it runs on in Claude. Claude doesn't say it for every task."""
    return told if isinstance(told, str) and re.fullmatch(r"[a-z][\w.-]{2,60}", told) else None


def receive(tasks: list[dict[str, Any]], account: str | None = None) -> list[dict[str, Any]]:
    """Put tasks on the list, in place of an earlier copy with the same name. Raises ValueError in words for the AI."""
    new = []
    for t in tasks:
        name, prompt = str(t.get("name") or "").strip(), str(t.get("prompt") or "").strip()
        if not name or not prompt:
            raise ValueError("Every task needs its name and its whole prompt.")
        if len(prompt) > LONGEST_PROMPT:
            raise ValueError(f"The prompt of '{name}' is too long.")
        given = " ".join(str(t.get("schedule") or "").split())
        if given and len(given.split()) != 5:
            raise ValueError(f"The schedule of '{name}' has to be a cron expression with five fields, like 0 11 * * *, or left out.")
        cron, zone = local_schedule(given, t.get("time_zone"))
        # Two tasks may have the same name. The first keeps the id it always had, so it still replaces its earlier copy.
        same = sum(t["name"].strip().lower() == name[:120].strip().lower() for t in new)
        new.append({"id": _id((f"{account}/{name}" if account else name) + (f"/{same + 1}" if same else "")), "account": account, "name": name[:120], "prompt": prompt, "description": str(t.get("description") or "")[:300],
                    "schedule": cron, "time_zone": zone, "connectors": [str(c)[:80] for c in t.get("connectors") or []][:50], "from": "claude_code", "model": _model(t.get("model")),
                    # What starts it from outside, when it lives in Claude's cloud, and whether it has a token for that already.
                    "cloud_id": t.get("cloud_id"), "has_token": bool(t.get("has_token")), "repository": t.get("repository")})
    ids = {t["id"] for t in new}
    _keep([t for t in _waiting() if t["id"] not in ids] + new)
    return new


# Only looking: Claude Code can also start, change and delete scheduled tasks with the same tool, and doesn't ask first.
_ONLY_LIST = """import json, sys
asked = json.load(sys.stdin)
ok = asked.get("tool_name") == "RemoteTrigger" and (asked.get("tool_input") or {}).get("action") == "list"
print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow" if ok else "deny", "permissionDecisionReason": "Only listing"}}))
"""
READ_SECONDS = 90


async def read_from_claude(account: str | None = None) -> list[dict[str, Any]]:
    """The cloud tasks of the account Claude Code is signed in to, put on the list. Raises ValueError in words for the person."""
    path = find_claude_cli()
    if not path:
        raise ValueError("Claude Code isn't installed on this computer.")
    env = await asyncio.to_thread(environment, account)
    guard = settings.data_dir / "claude_only_list.py"
    guard.write_text(_ONLY_LIST, encoding="utf-8")
    command = f'"{Path(sys.executable).as_posix()}" "{guard.resolve().as_posix()}"'
    rules = json.dumps({"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": command}]}]}})
    proc = await asyncio.create_subprocess_exec(
        path, "-p", "Call the RemoteTrigger tool once with action list. Then answer only: done.", "--model", "haiku", "--tools", "RemoteTrigger", "--settings", rules,
        "--strict-mcp-config", "--no-session-persistence", "--max-turns", "2", "--output-format", "stream-json", "--verbose",
        cwd=tempfile.gettempdir(), env=env, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, limit=64 * 1024 * 1024,
    )
    try:
        async with asyncio.timeout(READ_SECONDS):
            async for line in proc.stdout:
                found = _listed_in(line)
                if found is not None:
                    # Stopped here: what the tasks say is never read by the model.
                    return await asyncio.to_thread(receive, found, account)
    except TimeoutError:
        raise ValueError("Claude took too long to answer. Try again.")
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.wait()
    raise ValueError("Claude Code couldn't read your scheduled tasks. Check that it's up to date and signed in with your Claude account.")


CONNECTORS_SECONDS = 45


async def connectors(account: str | None = None) -> list[dict[str, Any]]:
    """What is connected to the signed-in Claude account. Now and then one isn't ready in time, so then it is asked once more."""
    found = await _connected(account)
    if any(c["state"] == "late" for c in found):
        again = {c["id"]: c for c in await _connected(account)}
        found = [again.get(c["id"], c) if c["state"] == "late" else c for c in found]
    return found


async def _connected(account: str | None = None) -> list[dict[str, Any]]:
    """Claude Code says it when it starts; it is stopped before it does anything."""
    path = find_claude_cli()
    if not path:
        raise ValueError("Claude Code isn't installed on this computer.")
    env = {**await asyncio.to_thread(environment, account), "MCP_CONNECTION_NONBLOCKING": "0"}
    proc = await asyncio.create_subprocess_exec(
        path, "-p", "Answer only: ok", "--model", "haiku", "--tools", "ToolSearch", "--setting-sources", "", "--no-session-persistence", "--max-turns", "1",
        "--output-format", "stream-json", "--verbose", cwd=tempfile.gettempdir(), env=env, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=64 * 1024 * 1024,
    )
    try:
        async with asyncio.timeout(CONNECTORS_SECONDS):
            async for line in proc.stdout:
                found = _connected_in(line)
                if found is not None:
                    return found
    except TimeoutError:
        raise ValueError("Claude took too long to answer. Try again.")
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.wait()
    raise ValueError("Claude Code couldn't say what is connected to it. Check that it's up to date and signed in with your Claude account.")


def _connected_in(line: bytes) -> list[dict[str, Any]] | None:
    try:
        event = json.loads(line)
    except ValueError:
        return None
    if not isinstance(event, dict) or event.get("subtype") != "init":
        return None
    found = []
    for server in event.get("mcp_servers") or []:
        name = str(server.get("name") or "")
        if not name.startswith("claude.ai "):  # tool servers of this computer aren't the account's
            continue
        key = "mcp__" + re.sub(r"[^A-Za-z0-9_-]", "_", name)
        tools = [t[len(key) + 2:] for t in event.get("tools") or [] if t.startswith(key + "__")]
        found.append({"id": key, "name": name[len("claude.ai "):], "tools": sorted(tools),
                      "state": "ready" if server.get("status") == "connected" and tools else "signed_out" if server.get("status") == "needs-auth" else "late"})
    return sorted(found, key=lambda c: c["name"].lower())


def _repository_in(task: Any) -> str | None:
    """The first GitHub repository a task works in, as owner/name, wherever its settings keep it."""
    if isinstance(task, dict):
        found = task.get("git_repository")
        address = re.fullmatch(r"(?:https://)?github\.com/([\w.-]+/[\w.-]+?)(?:\.git)?/?", str(found.get("url") or "")) if isinstance(found, dict) else None
        if address:
            return address[1]
    inside = task.values() if isinstance(task, dict) else task if isinstance(task, list) else ()
    return next((r for r in map(_repository_in, inside) if r), None)


def _listed_in(line: bytes) -> list[dict[str, Any]] | None:
    """The tasks in this line of Claude Code's output, if it is the tool's answer."""
    try:
        event = json.loads(line)
        answer = event.get("tool_use_result") if isinstance(event, dict) and event.get("type") == "user" else None
        if not isinstance(answer, dict) or "json" not in answer:
            return None
        body = json.loads(answer["json"]) if isinstance(answer["json"], str) else answer["json"]
        rows = body["data"]
    except (ValueError, KeyError, TypeError):
        return None
    tasks = []
    for row in rows if isinstance(rows, list) else []:
        prompt = ((row.get("derived_state") or {}).get("prompt") or "").strip()
        if prompt and len(prompt) <= LONGEST_PROMPT:
            cloud = str(row.get("id") or "")
            cron = " ".join(str(row.get("cron_expression") or "").split())
            tasks.append({"name": row.get("name") or "Claude task", "prompt": prompt, "schedule": cron if len(cron.split()) == 5 else None,
                          "description": "" if row.get("enabled", True) else "Switched off in Claude",
                          "cloud_id": cloud if re.fullmatch(r"trig_\w+", cloud) else None, "has_token": bool(row.get("api_token_hint")), "repository": _repository_in(row), "model": _model(row["derived_state"].get("model")),
                          "connectors": [c.get("name") for c in row.get("mcp_connections") or [] if c.get("name")]})
    return tasks


def forget(task_id: str) -> None:
    _keep([t for t in _waiting() if t["id"] != task_id])


def _app_folders() -> list[Path]:
    """Where Claude's desktop app may keep its own files."""
    home = Path.home()
    if sys.platform == "darwin":
        return [home / "Library" / "Application Support" / "Claude"]
    if os.name != "nt":
        return [Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "Claude"]
    local, roaming = Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local"), Path(os.environ.get("APPDATA") or home / "AppData" / "Roaming")
    return [*local.glob("Claude-Data/*"), *local.glob("Packages/Claude_*/LocalCache/Roaming/Claude"), roaming / "Claude"]


def _in_the_app() -> list[tuple[Path, str, dict[str, Any]]]:
    """The tasks the desktop app runs on this computer, from its Code and its Cowork side: the file with what to do, and when."""
    found = []
    for folder in _app_folders():
        for side, app in (("claude-code-sessions", "Code"), ("local-agent-mode-sessions", "Cowork")):
            for file in sorted(folder.glob(f"{side}/*/*/scheduled-tasks.json")):
                try:
                    kept = json.loads(file.read_text(encoding="utf-8-sig"))
                except (OSError, ValueError):
                    continue
                tasks = kept.get("scheduledTasks") if isinstance(kept, dict) else None
                for t in tasks if isinstance(tasks, list) else []:
                    where = t.get("filePath") if isinstance(t, dict) else None
                    if isinstance(where, str) and Path(where).name.lower() == "skill.md":
                        found.append((Path(where), app, t))
    return found


def _on_this_computer() -> list[dict[str, Any]]:
    home = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    # A file the app doesn't list has no known time, so that is asked.
    alone = [(file, None, {}) for file in sorted(home.glob("scheduled-tasks/*/SKILL.md"))]
    found, seen = [], set()
    for file, app, task in [*_in_the_app(), *alone]:
        key = os.path.normcase(os.path.abspath(file))
        if key in seen:
            continue
        try:
            text = file.read_text(encoding="utf-8-sig")
        except (OSError, UnicodeDecodeError):
            continue
        seen.add(key)
        head = re.match(r"---\r?\n(.*?)\r?\n---\r?\n?(.*)", text, re.S)
        try:
            about = yaml.safe_load(head[1]) if head else {}
        except yaml.YAMLError:
            about = {}
        about, prompt = about if isinstance(about, dict) else {}, (head[2] if head else text).strip()
        if not prompt or len(prompt) > LONGEST_PROMPT:
            continue
        cron = " ".join(str(task.get("cronExpression") or "").split())
        timed = len(cron.split()) == 5
        folders = task.get("userSelectedFolders")
        folder = task.get("cwd") or (folders[0] if isinstance(folders, list) and folders else None)
        off = task.get("enabled") is False
        found.append({
            "id": f"file-{_id(key if app else file.parent.name)}", "name": str(task.get("displayName") or about.get("name") or file.parent.name)[:120], "prompt": prompt,
            "description": "Switched off in Claude" if off else str(about.get("description") or "")[:300],
            # The app goes by the clock of this computer.
            "schedule": cron if timed else None, "time_zone": time_zone() if timed else None, "connectors": [], "from": "this_computer",
            "app": app, "folder": folder if isinstance(folder, str) else None, "model": _model(task.get("model")),
        })
    return found


def listed() -> list[dict[str, Any]]:
    return _waiting() + _on_this_computer()
