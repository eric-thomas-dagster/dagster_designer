"""The receipt of one run of an agent: what went in, what it did and with what, what it answered, and what it cost."""
import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any

from .agent_advice import _asked, _says, _tool, _whole
from .agent_history import _number, version_of
from .agent_steps import KEPT_TEXT
from .run_story import _started_by, without_secrets

RECEIPT_QUERY = """
query DesignerAgentReceipt($id: ID!) {
  runOrError(runId: $id) {
    __typename
    ... on Run { runId status startTime endTime tags { key value } assetMaterializations { assetKey { path } timestamp metadataEntries {
      label ... on TextMetadataEntry { text } ... on MarkdownMetadataEntry { mdStr } ... on JsonMetadataEntry { jsonString } ... on IntMetadataEntry { intValue }
      ... on FloatMetadataEntry { floatValue } ... on BoolMetadataEntry { boolValue } } } }
    ... on PythonError { message }
  }
}
"""
CALLS = 60


def _calls(kept: Any) -> tuple[list[dict[str, Any]], int]:
    try:
        calls = json.loads(kept or "[]")
    except (TypeError, ValueError):
        return [], 0
    calls = [c for c in calls if isinstance(c, dict) and (c.get("tool_name") or c.get("tool") or c.get("name"))] if isinstance(calls, list) else []

    def told(c: dict[str, Any]) -> dict[str, Any]:
        asked = _asked(c)
        gave = str(c.get("tool_result_preview") or "")
        whole = _whole(c.get("tool_result_chars"))
        return {k: v for k, v in {"tool": _tool(c), "asked": without_secrets(asked)[:400] if asked != "{}" else "", "gave": without_secrets(gave),
                                  "more": bool(whole and whole > len(gave)), "error": without_secrets(str(c["error"]))[:400] if c.get("error") else None}.items() if v not in (None, "", False)}
    return [told(c) for c in calls[:CALLS]], max(0, len(calls) - CALLS)


def searched(run: dict[str, Any]) -> set[str]:
    """Fingerprints of what its tools were asked to find, as the receipt store keeps them."""
    out = set()
    for made in run.get("assetMaterializations") or []:
        for label, value in _says(made).items():
            if label.endswith("tool_call_trace"):
                try:
                    calls = json.loads(value or "[]")
                except (TypeError, ValueError):
                    continue
                for args in (c.get("tool_args") for c in calls if isinstance(c, dict)) if isinstance(calls, list) else []:
                    if isinstance(args, dict) and isinstance(args.get("query"), str):
                        out.add(hashlib.sha256(args["query"].encode()).hexdigest())
    return out


def lookups(run: dict[str, Any], assets: list[str]) -> list[dict[str, Any]]:
    """What it looked up, from what its steps say of their tools: [{knowledge, at, passages}]. Dagster keeps the start of what a tool gave
    back, so these are the closest passages and maybe not all."""
    out = []
    for made in run.get("assetMaterializations") or []:
        if "/".join((made.get("assetKey") or {}).get("path") or []) not in assets:
            continue
        for label, value in _says(made).items():
            if not label.endswith(("tool_call_trace", "tool_calls")):
                continue
            try:
                calls = json.loads(value or "[]")
            except (TypeError, ValueError):
                continue
            for c in calls if isinstance(calls, list) else []:
                found = re.findall(r'"chunk_id":\s*"([^"]+)"', str(c.get("tool_result_preview") or "")) if isinstance(c, dict) else []
                if found:
                    server = str(c.get("tool_name") or "").split("__search")[0].removeprefix("mcp__")
                    out.append({"knowledge": server.removesuffix("_lookup"), "at": datetime.fromtimestamp(float(made.get("timestamp") or 0) / 1000, timezone.utc).isoformat(), "passages": list(dict.fromkeys(found))})
    return out


def _yes(value: Any) -> bool:
    return str(value).lower() == "true"


def receipt(run: dict[str, Any], assets: list[str], input_tag: str = "agentic/input") -> dict[str, Any]:
    """`run`: the answer to RECEIPT_QUERY. `assets`: what this agent saves, in its own order; a run can make other things too."""
    tags = {t["key"]: t["value"] for t in run.get("tags") or []}
    steps, whole, known = [], {}, True
    for made in run.get("assetMaterializations") or []:
        asset = "/".join((made.get("assetKey") or {}).get("path") or [])
        if asset not in assets:
            continue
        says = _says(made)
        for name, label in (("cost", "agentic_cost_usd"), ("tokens", "agentic_tokens"), ("seconds", "agentic_latency_ms")):
            if (n := _number(says.get(label))) is not None:
                whole[name] = n / 1000 if name == "seconds" else n
        whole["version"] = whole.get("version") or version_of(says)
        known = known and not _number(says.get("agentic_unknown_cost_calls")) and not _number(says.get("agentic_step_unknown_cost_calls"))
        step = next((k[:-len("__op")] for k in says if k.endswith("__op")), None)
        said = {k[len(step) + 2:]: v for k, v in says.items() if k.startswith(f"{step}__")} if step else {**says, "text": says.get("final_answer") or says.get("text")}
        text, took = str(said.get("text") or ""), _number(said.get("latency_ms"))
        calls, more = _calls(said.get("tool_call_trace") or said.get("tool_calls"))
        one = {"id": step or asset.split("/")[-1], "asset": asset, "op": said.get("op"), "state": "skipped" if _yes(said.get("skipped")) else "done",
               "text": "" if text == "_(empty)_" else text, "cut": len(text) == KEPT_TEXT, "model": said.get("model"), "cost": _number(said.get("cost_usd")),
               "plan": _yes(said.get("on_claude_plan")), "seconds": took / 1000 if took is not None else None, "tokens": _whole(said.get("tokens_total")), "calls": calls, "more_calls": more,
               "picked": next((str(said[k]) for k in ("outcome", "selected_specialist", "label") if said.get(k)), None)}
        if said.get("op") == "approve" and said.get("approved") is not None:
            one["decided"] = {"yes": _yes(said["approved"]), "by": said.get("approver"), "why": said.get("approval_reason")}
        steps.append({k: v for k, v in one.items() if v not in (None, [], 0, False)} | {"cost": one["cost"]})
    steps.sort(key=lambda s: assets.index(s["asset"]))
    costs = [s["cost"] for s in steps if s["cost"] is not None]
    start, end = run.get("startTime"), run.get("endTime")
    return {"run_id": run["runId"], "status": run.get("status"), "at": end or start, "started_by": _started_by(tags), "input": tags.get(input_tag), "partition": tags.get("dagster/partition"),
            "steps": steps, "cost": whole.get("cost", sum(costs) if costs else None), "cost_known": known, "tokens": whole.get("tokens"), "version": whole.get("version"),
            "seconds": whole.get("seconds") if whole.get("seconds") is not None else end - start if start and end else None}
