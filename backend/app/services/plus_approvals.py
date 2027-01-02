"""What agents on Dagster+ wait for a person to approve. An approval kept in cloud storage can be read and answered from here, with the keys
on this computer. The agents are read from their repository, because what they say on Dagster+ leaves out where approvals are kept."""
import asyncio
import time
from types import SimpleNamespace
from typing import Any, Awaitable, Callable

from .agent_change import _attributes, _class, _parts

_KEEP_SECONDS, _AGAIN = 600.0, 60.0  # the page asks every 15 seconds; after a problem it looks again sooner
_seen: dict[tuple[str, str], tuple[float, list[Any]]] = {}


def agents_in(files: dict[str, str], location: str) -> list[Any]:
    """Its agents that ask a person, in the shape of a project's own components."""
    out = []
    for text in files.values():
        for _, doc in _parts(text):
            a = _attributes(doc) if doc else {}
            if doc and _class(doc.get("type")) == "AgenticPipelineComponent" and any(isinstance(s, dict) and s.get("op") == "approve" for s in a.get("steps") or []):
                name = str(a.get("asset_name_prefix") or "")
                out.append(SimpleNamespace(id=f"{location}::{name}", label=name, component_type="AgenticPipelineComponent", attributes=a))
    return out


async def stand_in(project: Any, live: Callable[[], Awaitable[list[dict[str, Any]]]]) -> Any:
    """The project with its live agents that ask a person. One whose repository can't be read is left out."""
    from .plus_receipts import files_of
    key = (project.id, project.dagster_plus_deployment or "")
    until, agents = _seen.get(key, (0.0, []))
    if time.monotonic() >= until:
        places = sorted({a["code_location"] for a in await live() if any(s.get("op") == "approve" for s in a["steps"])})
        found = await asyncio.gather(*(files_of(project, p) for p in places), return_exceptions=True)
        agents = [a for p, files in zip(places, found) if isinstance(files, dict) for a in agents_in(files, p)]
        _seen[key] = (time.monotonic() + (_KEEP_SECONDS if all(isinstance(f, dict) for f in found) else _AGAIN), agents)
    return SimpleNamespace(id=project.id, components=agents)
