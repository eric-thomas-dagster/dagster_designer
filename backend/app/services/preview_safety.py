"""Which steps a preview may run. Looking at a step must never send a message, publish, save a file or load a table.

Each asset gets one word:
  here   reads files in the project, or only reshapes rows it is handed: it runs, and shows what a run would give now
  read   reads from somewhere else: it runs too
  code   the user's own code, which could do anything: it runs with the network, other programs and file writing blocked
  hold   sends, saves, loads, asks an AI or isn't known: only what its last run saved is shown
"""
import re
from typing import Any

from .test_run import _LOCAL, _LOCAL_CATEGORIES, _reaches_out

_CODE = {"python_asset", "python_callable_asset"}
_READER_CATEGORIES = {"source", "ingestion"}
# Filed under reading, but they also write somewhere, start something, or take messages off a queue.
_NOT_JUST_READING = re.compile(r"_to_(database|file)|copy|_load_|replication|consumer|mcp_tool|ssh|orchestration|^seed_|^synthetic_(audio|image|pdf|video|prompt)")
_WRITES = re.compile(r"^(sinks?|destination(_\w+)?|target_(table|path|uri)|output_(dir|directory|path|table|file|uri)|(mark|move|delete|archive|acknowledge)_\w+)$")
_WRITING_SQL = re.compile(r"^\s*(insert|update|delete|merge|create|drop|alter|truncate|copy|call|exec|execute|grant)\b", re.I)


def _writes(value: Any, name: str = "") -> bool:
    if value in (None, "", False, [], {}):
        return False
    if _WRITES.match(name) or (name in ("method", "http_method") and str(value).upper() not in ("GET", "HEAD")):
        return True
    if isinstance(value, dict):
        return any(_writes(v, str(k)) for k, v in value.items())
    if isinstance(value, list):
        return any(_writes(v) for v in value)
    return isinstance(value, str) and ("sql" in name or "query" in name) and bool(_WRITING_SQL.match(value))


def how(entry: dict[str, Any] | None, settings: dict[str, Any]) -> str:
    """`entry` is the step's line in the library's catalog, None for the user's own code."""
    if entry is None or entry.get("id") in _CODE:
        return "code"
    if settings.get("demo_mode") is True or settings.get("dry_run") is True:
        return "read"  # it practises already
    if _writes(settings):
        return "hold"
    cid, category = entry.get("id") or "", entry.get("category")
    if cid in _LOCAL or category in _LOCAL_CATEGORIES:
        return "here" if not _reaches_out(settings) else "read" if cid in _LOCAL else "hold"
    if category in _READER_CATEGORIES or (category == "security" and cid.endswith("_ingestion")):
        return "hold" if _NOT_JUST_READING.search(cid) else "read"
    return "hold"


async def modes(project) -> dict[str, str]:
    """The word for every asset a component makes. An asset that isn't here is the user's own code."""
    from .genie_service import fetch_manifest
    try:
        catalog = {(c.get("component_type") or "").split(".")[-1]: c for c in (await fetch_manifest()).get("components", [])}
    except Exception as e:  # noqa: BLE001 -- offline with nothing cached
        print(f"[preview] the catalog can't be read, so steps show their last run: {e}", flush=True)
        catalog = None
    steps = {c.id: c for c in project.components}
    out = {}
    for n in project.graph.nodes:
        step = steps.get((n.data or {}).get("component_id"))
        if step is None:
            continue
        kind = step.component_type or ""
        entry = (catalog or {}).get(kind.split(".")[-1])
        unknown = entry is None and (catalog is None or kind.startswith("dagster_community_components."))
        out[(n.data or {}).get("asset_key") or n.id] = "hold" if unknown else how(entry, step.attributes or {})
    return out
