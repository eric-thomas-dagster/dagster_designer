"""How the knowledge bases of a deployment are used, and what people thought of the answers. The library's receipt store has a sensor that says so
on each knowledge base's own asset, whoever asked and wherever they rated. This reads those events, so nothing has to reach the store itself."""
import json
import time
from typing import Any

from . import plus_change

_KIND, _BASE, _STAGE = "context-engineering", "dagster-community/knowledge-base", "dagster-community/knowledge-base-stage"
_SAID = "context_receipts/"
_MOST = 500
_WHICH = "query DesignerKnowledge { assetNodes { assetKey { path } isMaterializable kinds tags { key } } }"
# The ratings are long and each event has the last ones, so only the newest events are asked for those.
_USED = """
query DesignerKnowledgeUse($keys: [AssetKeyInput!], $limit: Int) {
  assetNodes(assetKeys: $keys) {
    assetKey { path } repository { location { name } sensors { name sensorState { status } } }
    built: assetMaterializations(limit: 1) { timestamp metadataEntries { label ... on IntMetadataEntry { intValue } ... on JsonMetadataEntry { jsonString } } }
    used: assetObservations(limit: $limit) { timestamp metadataEntries { label ... on IntMetadataEntry { intValue } } }
    rated: assetObservations(limit: 5) { metadataEntries { label ... on JsonMetadataEntry { jsonString } } }
  }
}
"""


def is_knowledge(node: dict[str, Any]) -> bool:
    """A knowledge base, and not one of the steps that make it."""
    tags = {t.get("key") for t in node.get("tags") or []}
    return bool(node.get("isMaterializable")) and (_BASE in tags or (_KIND in (node.get("kinds") or []) and _STAGE not in tags))


def _says(event: dict[str, Any] | None) -> dict[str, Any]:
    out = {}
    for e in (event or {}).get("metadataEntries") or []:
        value = e.get("intValue")
        if e.get("jsonString"):
            try:
                value = json.loads(e["jsonString"])
            except ValueError:
                continue
        if value is not None:
            out[e["label"]] = value
    return out


def _rows(value: Any) -> list[dict[str, Any]]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def _ratings(events: list[dict[str, Any]], since: float) -> list[dict[str, Any]] | None:
    """The last ones, newest first. None: this version of the library doesn't say them one by one."""
    told = next((s[_SAID + "recent_ratings"] for s in map(_says, events) if isinstance(s.get(_SAID + "recent_ratings"), dict)), None)
    if told is None:
        return None
    out, seen = [], set()
    for r in _rows(told.get("ratings")):
        # Somebody who changes their mind is in there twice, and the newest counts.
        who = (r.get("receipt_id"), r.get("outcome_ref"))
        if who in seen and r.get("outcome_ref"):
            continue
        seen.add(who)
        value = r.get("value")
        if isinstance(value, (int, float)) and value and _when(r.get("occurred_at")) >= since:
            out.append({"at": r["occurred_at"], "good": value > 0, "passages": [str(i) for i in r.get("item_ids") or []]})
    return out


def _when(said: Any) -> float:
    from datetime import datetime, timezone
    try:
        at = datetime.fromisoformat(str(said).replace("Z", "+00:00"))
    except ValueError:
        return 0.0
    return (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).timestamp()


def of(node: dict[str, Any], days: int, now: float) -> dict[str, Any]:
    since = now - days * 86400
    built = _says(next(iter(node.get("built") or []), None))
    # Each event only counts what came since the one before it, so they are added up.
    events = node.get("used") or []
    used = [(float(e["timestamp"]) / 1000, _says(e)) for e in events]
    counted_at = [at for at, says in used if _SAID + "receipts" in says]
    used = [(at, says) for at, says in used if at >= since and _SAID + "receipts" in says]
    ratings = _ratings(node.get("rated") or [], since)
    learned = built.get("receipts_feedback") if isinstance(built.get("receipts_feedback"), dict) else {}
    # What little is known here about a passage: a sample of them is kept with the last build, and the document some are from.
    names = {str(r.get("chunk_id")): str(r.get("chunk_text") or "")[:400] for r in _rows(built.get("sample_chunks"))}
    names.update({str(r.get("chunk_id")): str(r["source_id"]) for r in _rows(learned.get("rewrite_candidates")) if r.get("source_id") and not names.get(str(r.get("chunk_id")))})
    wrong = {str(r["chunk_id"]): int(r.get("rated") or 0) for r in _rows(learned.get("worst")) if r.get("chunk_id") and (r.get("mean_outcome") or 0) < 0}
    for passage in {p for r in ratings or [] for p in r["passages"]}:
        said = [r["good"] for r in ratings or [] if passage in r["passages"]]
        if len(said) > 1 and not any(said):
            wrong[passage] = max(wrong.get(passage, 0), len(said))
    key = "/".join(node["assetKey"]["path"])
    return {
        "asset": key, "code_location": ((node.get("repository") or {}).get("location") or {}).get("name"),
        "passages": next((built[k] for k in ("chunks_indexed", "dagster/row_count", "chunk_count") if isinstance(built.get(k), int)), None), "built": bool(node.get("built")),
        "lookups": sum(s[_SAID + "receipts"] for _, s in used), "ratings": sum(s.get(_SAID + "outcomes") or 0 for _, s in used),
        "last": max((at for at, _ in used), default=None),
        # Dagster+ was only asked for so many events, which may not go back all the way.
        "since": min(at for at, _ in used) if used and len(events) >= _MOST and float(events[-1]["timestamp"]) / 1000 > since else None,
        # The first event ever counts all there was before it, so with that one in, this is everything and not only the days asked for.
        "counted": bool(counted_at), "all": bool(used) and len(events) < _MOST and min(counted_at) >= since,
        "recent": ratings, "wrong": [{"passage": p, "says": names.get(p, ""), "rated": n} for p, n in sorted(wrong.items(), key=lambda w: -w[1])[:5]],
    }


async def use(project: Any, days: int = 30) -> dict[str, Any]:
    """{knowledge, sensors}. `sensors`: by code location, the one that says all this: {name, on}, or nothing where there is none."""
    found = await plus_change._ask(project, _WHICH)
    keys = [{"path": n["assetKey"]["path"]} for n in found.get("assetNodes") or [] if is_knowledge(n)]
    nodes = (await plus_change._ask(project, _USED, None, {"keys": keys, "limit": _MOST})).get("assetNodes") or [] if keys else []
    sensors: dict[str, Any] = {}
    for n in nodes:
        repo = n.get("repository") or {}
        for s in repo.get("sensors") or []:
            if s["name"].endswith("_usage_sensor"):  # named after the store's resource
                sensors[(repo.get("location") or {}).get("name")] = {"name": s["name"], "on": (s.get("sensorState") or {}).get("status") == "RUNNING"}
    return {"knowledge": sorted((of(n, days, time.time()) for n in nodes), key=lambda k: k["asset"]), "sensors": sensors}


async def plan(project: Any, location: str) -> dict[str, str]:
    """The change to its repository that adds the sensor: {path, before, after, why}. Nothing is sent."""
    from .plus_receipts import stores
    home, found = await stores(project, location)
    path, text, attributes = found[0]
    if attributes.get("usage_sensor_enabled"):
        raise plus_change.ChangeError(f"{home.owner_repo} has this already, in {path}. It works once Dagster+ has deployed it.")
    return {"path": path, "before": text, "after": counted(text),
            "why": "Turns on the receipt store's own sensor. It says on each knowledge base's asset how often it is looked up and how its answers are rated. It starts no runs."}


def counted(text: str) -> str:
    """The file with its receipt store's usage sensor on, and everything else in it as it was."""
    from .agent_change import _parts, _same_end
    from .plus_receipts import lasting
    from .yaml_patch import patched
    out, done = [], False
    for piece, doc in _parts(text):
        if not done and lasting(doc):
            piece, done = _same_end(piece, patched(piece, {**doc, "attributes": {**doc["attributes"], "usage_sensor_enabled": True}})), True
        out.append(piece)
    new = "".join(out)
    return new.replace("\n", "\r\n") if "\r\n" in text else new
