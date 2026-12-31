"""Keeps every version of an agent by itself: when Designer changes one, how it was and how it is now go in the project's own
git repository on this computer (see agent_versions). Nothing is sent anywhere.
"""
import asyncio
import re
from collections.abc import Iterable
from pathlib import Path

from . import agent_versions

# Requests that can go on for minutes and change no agent. If one did, the next change still keeps how the agent was before it.
_LONG = re.compile(r"(materialize|(?<!ai-fix)/run|/try|launch|preview|backfill|reexecute|terminate|explain|/draft|/plan|/query|started-since|chat-\w+)$")
_folders: dict[str, Path] = {}
_open: dict[str, int] = {}
_before: dict[str, dict[Path, agent_versions.Text]] = {}
_read: dict[Path, tuple[tuple[int, int], agent_versions.Text | None]] = {}
_keeping: dict[Path, asyncio.Task] = {}


def can_change(path: str) -> bool:
    return not _LONG.search(path.rstrip("/"))


def _folder(project_id: str) -> Path | None:
    if (known := _folders.get(project_id)) and known.is_dir():
        return known
    from .project_service import project_service
    project = project_service.get_project(project_id)
    folder = project_service._get_project_dir(project) if project else None
    if folder is None or not folder.is_dir():
        return None
    _folders[project_id] = folder
    return folder


def _agents(folder: Path) -> dict[Path, agent_versions.Text]:
    out = {}
    for file in agent_versions.files(folder):
        try:
            stat = file.stat()
            sign = (stat.st_mtime_ns, stat.st_size)
            if _read.get(file, (None,))[0] != sign:
                text = file.read_text(encoding="utf-8")
                _read[file] = sign, agent_versions.Text(text, stat.st_mtime) if agent_versions.is_agent(text) else None
        except (OSError, UnicodeDecodeError):
            continue
        if found := _read[file][1]:
            out[file] = found
    return out


def begin(project_ids: Iterable[str]) -> None:
    """Something may change these projects now. Follow with `finish`."""
    for pid in project_ids:
        _open[pid] = _open.get(pid, 0) + 1
        if _open[pid] == 1:
            try:
                if folder := _folder(pid):
                    _before[pid] = _agents(folder)
            except Exception as e:  # keeping versions never stands in the way of a change
                print(f"[Agent versions] Couldn't read {pid}: {e}")


def finish(project_ids: Iterable[str]) -> None:
    """Keeps the agents that changed. While something else is still at it, one can be half way: then the last one to finish does it."""
    for pid in project_ids:
        _open[pid] = _open.get(pid, 1) - 1
        if _open[pid] > 0:
            continue
        del _open[pid]
        before = _before.pop(pid, None)
        if before is None or (folder := _folders.get(pid)) is None:
            continue
        now = _agents(folder)
        changed = [(file, before.get(file), text) for file, text in now.items() if before.get(file) is None or before[file].text != text.text]
        if changed:
            _keeping[folder] = asyncio.get_running_loop().create_task(_keep(_keeping.get(folder), changed))


async def _keep(earlier: asyncio.Task | None, changed: list[tuple[Path, agent_versions.Text | None, agent_versions.Text]]) -> None:
    if earlier:
        await asyncio.wait([earlier])
    for file, was, now in changed:
        try:
            await asyncio.to_thread(agent_versions.keep_by_itself, file, [x for x in (was, now) if x])
        except Exception as e:
            print(f"[Agent versions] Couldn't keep {file.parent.name}: {e}")


async def settled(folder: Path) -> None:
    """Waits for what is being kept right now."""
    if (task := _keeping.get(folder)) and not task.done():
        await asyncio.wait([task], timeout=20)
