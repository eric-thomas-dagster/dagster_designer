"""Messages an agent's answers should have gone out in, and didn't.

The library's Slack, Teams and email steps go on when a message can't be sent, so their run is green. What they save says how many
failed (`messages_failed`) and why (`first_errors`). Which steps send an answer is read from what follows the agent's assets.
"""
import json
from typing import Any, Awaitable, Callable

# One level at a time: Dagster+ refuses a question that goes from an asset to an asset.
FOLLOWING = """query DesignerFollowing($keys: [AssetKeyInput!]) { assetNodes(assetKeys: $keys) {
  assetKey { path } dependedByKeys { path }
  assetMaterializations(limit: 1) { timestamp runId metadataEntries { label ... on IntMetadataEntry { intValue } ... on JsonMetadataEntry { jsonString } } } } }"""
LEVELS = 2  # the answer, a table of it, the message


async def unsent(ask: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any] | None]], made: list[str]) -> list[dict[str, Any]] | None:
    """[{asset, run_id, at, failed, sent, why}] for the last run of each step that sends. None: Dagster is still starting."""
    out: list[dict[str, Any]] = []
    seen, asking = set(made), list(made)
    for level in range(LEVELS + 1):
        if not asking:
            break
        said = await ask(FOLLOWING, {"keys": [{"path": a.split("/")} for a in asking]})
        if said is None:
            return None
        following: list[str] = []
        for node in said.get("assetNodes") or []:
            following += ["/".join(k["path"]) for k in node.get("dependedByKeys") or []]
            if not level or not (last := next(iter(node.get("assetMaterializations") or []), None)):
                continue
            says = {m["label"]: m for m in last.get("metadataEntries") or [] if m.get("label")}
            failed = (says.get("messages_failed") or {}).get("intValue") or 0
            if failed:
                try:
                    why = json.loads((says.get("first_errors") or {}).get("jsonString") or "[]")
                except ValueError:
                    why = []
                out.append({"asset": "/".join(node["assetKey"]["path"]), "run_id": last["runId"], "at": float(last["timestamp"]) / 1000, "failed": failed,
                            "sent": (says.get("messages_sent") or {}).get("intValue") or 0, "why": str(why[0])[:300] if isinstance(why, list) and why else None})
        asking = [a for a in dict.fromkeys(following) if a not in seen]
        seen.update(asking)
    return sorted(out, key=lambda m: m["at"], reverse=True)
