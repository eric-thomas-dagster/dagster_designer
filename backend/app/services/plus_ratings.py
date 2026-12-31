"""What people thought of a deployed agent's answers, with nothing in the deployment that only Designer knows. All of it is the component library's:

- An agent with `receipts` on writes a receipt for each run in the deployment's receipt store, and its id on what it saves (`receipt_id`).
- A rating is a run of an `answer_ratings` asset, which says so in its tags, with the receipts and the rating as its config. In deployments from before
  that part: of an `mcp_tool_call` asset that calls the knowledge server's own `record_feedback`, for the partition of that receipt and signal.
- The store's own sensor says the last ratings on the agent's asset (`context_receipts/recent_ratings`), also those from Slack or a website."""
import asyncio
import json
import re
import time
from datetime import datetime, timezone
from typing import Any

from . import plus_change
from .plus_knowledge import _rows, _when

RATES_TAG = "dagster-community/keeps-ratings"
TOOL_TAG, TOOL = "dagster-community/mcp-tool", "record_feedback"
SIGNALS = {True: "thumbs_up", False: "thumbs_down"}
RATINGS = {True: "good", False: "not_good", None: "none"}
# Who a rating from here is by, for the store: a second one for the same receipt replaces the first.
WHO = "dagster"
_MOST_AT_ONCE = 4
_TOOLS = """query FeedbackTools { assetNodes { assetKey { path } opName tags { key value } repository { name location { name } }
  partitionDefinition { dimensionTypes { name dynamicPartitionsDefinitionName } } } }"""
_ADD = """mutation AddReceiptPartition($where: RepositorySelector!, $name: String!, $key: String!) {
  addDynamicPartition(repositorySelector: $where, partitionsDefName: $name, partitionKey: $key) { __typename ... on UnauthorizedError { message } ... on PythonError { message } } }"""
_SAID = """
query RecentRatings($keys: [AssetKeyInput!], $limit: Int) {
  assetNodes(assetKeys: $keys) { assetKey { path } assetObservations(limit: $limit) { metadataEntries { label ... on JsonMetadataEntry { jsonString } } } }
}
"""
_MADE = """
query RunsOfReceipts($keys: [AssetKeyInput!], $limit: Int) {
  assetNodes(assetKeys: $keys) { assetMaterializations(limit: $limit) { runId metadataEntries { label ... on TextMetadataEntry { text } } } }
}
"""
_KEPT = """query RatingRun($id: ID!, $run: ID!) { runOrError(runId: $id) { ... on Run { status } }
  logsForRun(runId: $run) { ... on EventConnection { events { ... on ExecutionStepFailureEvent { error { message } } } } } }"""
_RUN = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
# Given here and still on the way: the run that keeps it takes a while, and the sensor looks once a minute. {project: {run: rating}}
_going: dict[str, dict[str, dict[str, Any]]] = {}
_LONGEST = 900


class NotSetUp(Exception):
    """In words for the person."""


def receipts_of(run: dict[str, Any] | None) -> list[str]:
    """Of the run itself, and of what it looked up as far as Dagster keeps that."""
    own, looked = [], []
    for made in (run or {}).get("assetMaterializations") or []:
        for e in made.get("metadataEntries") or []:
            if e.get("label") == "receipt_id" and e.get("text") not in (None, "", "unrecorded"):
                own.append(e["text"])
            elif str(e.get("label")).endswith(("tool_call_trace", "tool_calls")):
                try:
                    calls = json.loads(e.get("jsonString") or "[]")
                except ValueError:
                    continue
                looked += [r for c in _rows(calls) for r in re.findall(r'"receipt_id":\s*"([^"|]+)"', str(c.get("tool_result_preview") or ""))]
    return list(dict.fromkeys([*own, *looked]))


async def tool(project: Any, location: str = "", asset: str = "") -> dict[str, Any] | None:
    """The asset that can keep a rating: {asset, location, repository} and `op` when it takes config, or {receipt, signal, partitions}. One in the same code location as the agent goes first: `location`, or where `asset` is."""
    found, nodes = [], (await plus_change._ask(project, _TOOLS)).get("assetNodes") or []
    location = location or next((n["repository"]["location"]["name"] for n in nodes if n.get("repository") and "/".join(n["assetKey"]["path"]) == asset), "")
    for n in nodes:
        parts = (n.get("partitionDefinition") or {}).get("dimensionTypes") or []
        by_name = [p for p in parts if p.get("dynamicPartitionsDefinitionName")]
        fixed = [p for p in parts if not p.get("dynamicPartitionsDefinitionName")]
        tags = {t["key"]: t["value"] for t in n.get("tags") or []}
        if not n.get("repository"):
            continue
        where = {"asset": n["assetKey"]["path"], "location": n["repository"]["location"]["name"], "repository": n["repository"]["name"]}
        if tags.get(RATES_TAG) == "config" and n.get("opName"):
            found.append({**where, "op": n["opName"]})
        elif tags.get(TOOL_TAG) == TOOL and len(by_name) == len(fixed) == 1:
            found.append({**where, "receipt": by_name[0]["name"], "signal": fixed[0]["name"], "partitions": by_name[0]["dynamicPartitionsDefinitionName"]})
    return min(found, key=lambda f: (f["location"] != location, "op" not in f), default=None)


async def rate(project: Any, run: dict[str, Any] | None, run_id: str, asset: str, good: bool | None) -> None:
    from . import plus_live
    receipts = receipts_of(run)[:_MOST_AT_ONCE]
    if not receipts:
        raise NotSetUp("This run has no receipt, so there is nothing to put a rating on. Runs from after ratings are set up have one.")
    to = await tool(project, asset=asset)
    if to is None:
        raise NotSetUp("Nothing in this deployment can keep a rating yet. The agent's Settings tab has “Set up ratings”.")
    where = {"repositoryName": to["repository"], "repositoryLocationName": to["location"]}
    job = {"selector": {**where, "pipelineName": "__ASSET_JOB", "assetSelection": [{"path": to["asset"]}]}, "mode": "default"}
    if "op" in to:
        config = {"receipt_ids": receipts, "rating": RATINGS[good], "rated_by": WHO}
        by = await plus_live._launch(project, project.dagster_plus_deployment, {**job, "runConfigData": {"ops": {to["op"]: {"config": config}}}, "executionMetadata": {"tags": []}})
    elif good is None:
        raise NotSetUp("What keeps the ratings in this deployment can change one to the other, but not take it back.")
    for receipt in receipts if "op" not in to else ():
        said = (await plus_change._ask(project, _ADD, None, {"where": where, "name": to["partitions"], "key": receipt})).get("addDynamicPartition") or {}
        if said.get("message"):
            raise NotSetUp(f"Dagster+ didn't take it: {said['message']}")
        axes = {to["receipt"]: receipt, to["signal"]: SIGNALS[good]}
        # Dagster names the partition by its parts, in the order of their names.
        tags = {"dagster/partition": "|".join(axes[a] for a in sorted(axes)), **{f"dagster/partition/{a}": v for a, v in axes.items()}}
        by = await plus_live._launch(project, project.dagster_plus_deployment, {**job, "executionMetadata": {"tags": [{"key": k, "value": v} for k, v in tags.items()]}})
    _going.setdefault(str(project.id), {})[run_id] = {"asset": asset, "good": good, "note": "", "at": datetime.now(timezone.utc).isoformat(), "by": by}


async def _lost(project: Any, by: str) -> str | None:
    """Why the run that keeps a rating failed, or None as long as it didn't."""
    d = await plus_change._ask(project, _KEPT, None, {"id": by, "run": by})
    if (d.get("runOrError") or {}).get("status") not in ("FAILURE", "CANCELED"):
        return None
    said = next((e["error"]["message"] for e in (d.get("logsForRun") or {}).get("events") or [] if e.get("error")), "")
    # Dagster puts the kind of error before what it says.
    return re.sub(r"^[\w.]+: ", "", said.strip().splitlines()[0])[:400] if said.strip() else "Its run on Dagster+ failed."


def read(node: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """{receipt: {good, at, item, elsewhere}}: the last word of people about each. What the agent thought of itself isn't in there."""
    out: dict[str, dict[str, Any]] = {}
    for seen in node.get("assetObservations") or []:
        for e in seen.get("metadataEntries") or []:
            if e.get("label") != "context_receipts/recent_ratings":
                continue
            try:
                told = json.loads(e.get("jsonString") or "{}")
            except ValueError:
                continue
            for r in _rows(told.get("ratings") if isinstance(told, dict) else None):
                who, value, at = str(r.get("outcome_ref") or ""), r.get("value"), str(r.get("occurred_at") or "")
                if who.startswith("auto:") or not isinstance(value, (int, float)) or not value or not r.get("receipt_id"):
                    continue
                if (had := out.get(r["receipt_id"])) is None or _when(at) > _when(had["at"]):
                    out[r["receipt_id"]] = {"good": value > 0, "at": at, "item": str((r.get("item_ids") or [""])[0]), "elsewhere": who != WHO}
    return out


async def ratings(project: Any, agents: list[list[str]]) -> dict[str, dict[str, dict[str, Any]]]:
    """{agent: {run: {good, note, at, elsewhere?, lost?}}}, `lost` being why the last one wasn't kept, an agent by the first asset it saves. `agents`: what each saves."""
    assets = [a for saves in agents for a in saves]
    parts = await asyncio.gather(*(plus_change._ask(project, _SAID, None, {"keys": _keys(assets[i:i + 20]), "limit": 50}) for i in range(0, len(assets), 20)))
    said = {"/".join(n["assetKey"]["path"]): read(n) for p in parts for n in p.get("assetNodes") or []}
    out = {}
    for saves in agents:
        of = {k: v for a in saves for k, v in said.get(a, {}).items()}
        # A receipt names its run, or the partition for an agent that has those: then the run is looked up.
        runs = {k: m.group() for k, v in of.items() if (m := _RUN.search(v["item"]))}
        if len(runs) < len(of):
            for n in (await plus_change._ask(project, _MADE, None, {"keys": _keys(saves), "limit": 100})).get("assetNodes") or []:
                for m in n.get("assetMaterializations") or []:
                    runs.update({e["text"]: m["runId"] for e in m.get("metadataEntries") or [] if e.get("label") == "receipt_id" and e.get("text") in of})
        rated = {runs[k]: {"good": v["good"], "note": "", "at": v["at"], **({"elsewhere": True} if v["elsewhere"] else {})} for k, v in of.items() if k in runs}
        if rated:
            out[saves[0]] = rated
    # What was given here a moment ago, until the deployment says it itself.
    mine = _going.get(str(project.id), {})
    waiting = [r for r in mine.values() if r.get("by") and "lost" not in r and any(saves[0] == r["asset"] for saves in agents)]
    for r, why in zip(waiting, await asyncio.gather(*(_lost(project, r["by"]) for r in waiting))):
        if why:
            r["lost"] = why
    for run, r in list(mine.items()):
        there = out.get(r["asset"], {}).get(run)
        if time.time() - _when(r["at"]) > _LONGEST or (there and _when(there["at"]) >= _when(r["at"])):
            del mine[run]
        elif r.get("lost"):  # what was said before still counts
            out.setdefault(r["asset"], {})[run] = {**(there or {"good": None, "note": "", "at": r["at"]}), "lost": r["lost"]}
        elif r["good"] is None:  # taken back: what is still said of it is from before
            if there and not there.get("elsewhere"):
                del out[r["asset"]][run]
        elif any(saves[0] == r["asset"] for saves in agents):
            out.setdefault(r["asset"], {})[run] = {k: v for k, v in r.items() if k not in ("asset", "by")}
    return out


def _keys(assets: list[str]) -> list[dict[str, Any]]:
    return [{"path": a.split("/")} for a in assets]
