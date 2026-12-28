"""Scheduled tasks from Claude that can become agents here. They come from three places: the signed-in Claude Code, which can
list the cloud tasks; the task files Claude keeps on this computer; and a Claude Code conversation that hands them over with the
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
from .dagster_ai_service import find_claude_cli, sign_in_env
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


def receive(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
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
        new.append({"id": _id(name), "name": name[:120], "prompt": prompt, "description": str(t.get("description") or "")[:300],
                    "schedule": cron, "time_zone": zone, "connectors": [str(c)[:80] for c in t.get("connectors") or []][:50], "from": "claude_code"})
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


async def read_from_claude() -> list[dict[str, Any]]:
    """The cloud tasks of the account Claude Code is signed in to, put on the list. Raises ValueError in words for the person."""
    path = find_claude_cli()
    if not path:
        raise ValueError("Claude Code isn't installed on this computer.")
    guard = settings.data_dir / "claude_only_list.py"
    guard.write_text(_ONLY_LIST, encoding="utf-8")
    command = f'"{Path(sys.executable).as_posix()}" "{guard.resolve().as_posix()}"'
    rules = json.dumps({"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": command}]}]}})
    proc = await asyncio.create_subprocess_exec(
        path, "-p", "Call the RemoteTrigger tool once with action list. Then answer only: done.", "--model", "haiku", "--tools", "RemoteTrigger", "--settings", rules,
        "--strict-mcp-config", "--no-session-persistence", "--max-turns", "2", "--output-format", "stream-json", "--verbose",
        cwd=tempfile.gettempdir(), env=await asyncio.to_thread(sign_in_env), stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, limit=64 * 1024 * 1024,
    )
    try:
        async with asyncio.timeout(READ_SECONDS):
            async for line in proc.stdout:
                found = _listed_in(line)
                if found is not None:
                    # Stopped here: what the tasks say is never read by the model.
                    return await asyncio.to_thread(receive, found)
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
            cron = " ".join(str(row.get("cron_expression") or "").split())
            tasks.append({"name": row.get("name") or "Claude task", "prompt": prompt, "schedule": cron if len(cron.split()) == 5 else None,
                          "description": "" if row.get("enabled", True) else "Switched off in Claude",
                          "connectors": [c.get("name") for c in row.get("mcp_connections") or [] if c.get("name")]})
    return tasks


def forget(task_id: str) -> None:
    _keep([t for t in _waiting() if t["id"] != task_id])


def _on_this_computer() -> list[dict[str, Any]]:
    home = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    found = []
    for file in sorted(home.glob("scheduled-tasks/*/SKILL.md")):
        try:
            text = file.read_text(encoding="utf-8-sig")
        except (OSError, UnicodeDecodeError):
            continue
        head = re.match(r"---\r?\n(.*?)\r?\n---\r?\n?(.*)", text, re.S)
        try:
            about = yaml.safe_load(head[1]) if head else {}
        except yaml.YAMLError:
            about = {}
        about, prompt = about if isinstance(about, dict) else {}, (head[2] if head else text).strip()
        if prompt and len(prompt) <= LONGEST_PROMPT:
            name = str(about.get("name") or file.parent.name)
            # The app keeps when it runs somewhere else, so that is asked.
            found.append({"id": f"file-{_id(file.parent.name)}", "name": name, "prompt": prompt, "description": str(about.get("description") or "")[:300],
                          "schedule": None, "time_zone": None, "connectors": [], "from": "this_computer"})
    return found


def listed() -> list[dict[str, Any]]:
    return _waiting() + _on_this_computer()
