"""Running steps that are split by date (or by anything else) for some of those dates, from an AI client."""
import asyncio
import time
from typing import Any

from .mcp_protocol import ToolError

_MOST = 100
_ANSWER_CHARS = 1200
_WHICH = "query DesignerSplit { assetNodes { assetKey { path } isPartitioned partitionKeys } }"
_MADE = """
query DesignerMadeFor($key: AssetKeyInput!, $dates: [String!]) {
  assetNodes(assetKeys: [$key]) { assetKey { path } assetMaterializations(partitions: $dates, limit: 500) { timestamp runId partition metadataEntries {
    __typename label ... on TextMetadataEntry { text } ... on MarkdownMetadataEntry { mdStr } ... on JsonMetadataEntry { jsonString }
    ... on IntMetadataEntry { intValue } ... on FloatMetadataEntry { floatValue } ... on BoolMetadataEntry { boolValue }
  } } }
}
"""


def between(keys: list[str], first: str, last: str) -> list[str]:
    """The keys from first to last. Dates may lie outside what there is; other names have to be there."""
    if first in keys and last in keys:
        return keys[keys.index(first):keys.index(last) + 1]
    return [k for k in keys if first <= k and (k <= last or k.startswith(last))] if all(k[:4].isdigit() for k in keys) else []


async def run(project: Any, asset_keys: list[str], first: str, last: str) -> dict[str, Any]:
    from fastapi import BackgroundTasks
    from ..api.projects import BackfillRequest, _run_dagster_graphql, get_backfill_status, launch_backfill
    from . import automations
    try:
        await automations.found(project)  # starts Dagster if need be, with the project as it is now
    except automations.Unavailable as e:
        raise ToolError(str(e)) from e
    nodes = {"/".join(n["assetKey"]["path"]): n for n in (await _run_dagster_graphql(project, _WHICH, {}) or {}).get("assetNodes") or []}
    split = [k for k in asset_keys if (nodes.get(k) or {}).get("isPartitioned")]
    if not split:
        raise ToolError("None of these are split by date, so they can't be run for one. Set partition_type and partition_start on the step "
                        "first, and use {partition_key} where the date belongs.")
    there = nodes[split[0]]["partitionKeys"]
    dates = between(there, first, last)
    if not dates:
        raise ToolError(f"There is nothing from {first} to {last}. {split[0]} has {there[0]} to {there[-1]}." if there else f"{split[0]} has no dates yet.")
    if len(dates) > _MOST:
        raise ToolError(f"That is {len(dates)} dates. Run at most {_MOST} at a time.")
    began, later = time.time() * 1000, BackgroundTasks()
    request = BackfillRequest(asset_keys=asset_keys, partition_ranges=[{"start": dates[0], "end": dates[-1]}])
    started = await launch_backfill(project.id, request, later)
    await later()
    while (now := await get_backfill_status(project.id, started.backfill_id)).state == "running":
        await asyncio.sleep(2)
    made = {k: await _made(_run_dagster_graphql, project, k, dates, began) for k in split}
    out: dict[str, Any] = {"ok": now.state == "succeeded", "dates": dates, "assets": made}
    if missing := {k: [d for d in dates if d not in v] for k, v in made.items() if len(v) < len(dates)}:
        out["not_made"] = missing
        out["next"] = "list_runs shows the runs that failed, and with run_id why."
    if now.message:
        out["message"] = now.message
    return out


async def _made(ask: Any, project: Any, key: str, dates: list[str], since: float) -> dict[str, Any]:
    """What this run left for each date: an agent step's answer, or that it is there."""
    from .agent_steps import last_run
    node = ((await ask(project, _MADE, {"key": {"path": key.split("/")}, "dates": dates}) or {}).get("assetNodes") or [{}])[0]
    out: dict[str, Any] = {}
    for m in sorted(node.get("assetMaterializations") or [], key=lambda m: float(m["timestamp"])):
        if float(m["timestamp"]) < since:
            continue
        steps = (last_run([{**node, "assetMaterializations": [m]}]) or {}).get("steps") or {}
        text = next((s.get("text") for s in steps.values()), None)
        out[m["partition"]] = (text[:_ANSWER_CHARS] + ("…" if len(text) > _ANSWER_CHARS else "")) if text else "made"
    return dict(sorted(out.items()))
