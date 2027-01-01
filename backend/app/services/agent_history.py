"""What agents have cost and how they went, run after run, from what each run kept about itself."""
import json
from typing import Any

# Dagster only keeps "it failed" for an asset on Dagster+; on this computer that comes from the runs themselves (RUNS_QUERY).
HISTORY_QUERY = """
query DesignerAgentHistory($keys: [AssetKeyInput!], $limit: Int!) {
  assetsOrError(assetKeys: $keys) {
    __typename
    ... on AssetConnection { nodes { key { path } assetEventHistory(limit: $limit, eventTypeSelectors: [MATERIALIZATION, FAILED_TO_MATERIALIZE]) { results {
      __typename
      ... on MaterializationEvent { timestamp runId metadataEntries {
        label ... on TextMetadataEntry { text } ... on JsonMetadataEntry { jsonString } ... on IntMetadataEntry { intValue } ... on FloatMetadataEntry { floatValue }
      } }
      ... on FailedToMaterializeEvent { timestamp runId materializationFailureType }
    } } } }
    ... on PythonError { message }
  }
}
"""
RUNS_QUERY = """
query DesignerFailedRuns($limit: Int!) {
  runsOrError(filter: {statuses: [FAILURE]}, limit: $limit) { ... on Runs { results { runId endTime assetSelection { path } } } }
}
"""
RUNS_EACH = 50


def _number(value: Any) -> float | None:
    try:
        return float(value) if value not in (None, "") else None
    except (TypeError, ValueError):
        return None


def version_of(says: dict[str, Any]) -> str | None:
    """Which wording of its instructions a run went by, the same for the same words."""
    try:
        each = json.loads(says.get("agentic_prompt_versions") or "null")
    except (TypeError, ValueError):
        each = None
    if isinstance(each, dict) and each:
        return " ".join(f"{k}={v}" for k, v in sorted(each.items()))
    return str(says.get("agentic_prompt_version") or "") or None


def tools_called(kept: Any) -> list[str]:
    try:
        calls = json.loads(kept or "[]")
    except (TypeError, ValueError):
        return []
    named = [c.get("tool") or c.get("name") or c.get("tool_name") for c in (calls if isinstance(calls, list) else []) if isinstance(c, dict)]
    return [str(n) for n in named if n]


TEXT_KEPT = 2000


def wrote(text: Any) -> int | None:
    """About how many tokens its answer was. A run only keeps the start of a long one, and how long that was isn't known."""
    return max(1, round(len(text) / 4)) if isinstance(text, str) and 0 < len(text) < TEXT_KEPT and text != "_(empty)_" else None


def histories(agents: dict[str, list[str]], nodes: list[dict[str, Any]], failed_runs: list[dict[str, Any]] | None = None) -> dict[str, dict[str, Any]]:
    """{agent: {runs, more}}, newest run first. `agents`: the assets each one saves. `more`: there are older runs than these.
    A run's cost and time are for the whole agent, steps that save nothing included, where its library version says so."""
    events = {"/".join((n.get("key") or {}).get("path") or []): (n.get("assetEventHistory") or {}).get("results") or [] for n in nodes}
    out: dict[str, dict[str, Any]] = {}
    for agent, assets in agents.items():
        runs: dict[str, dict[str, Any]] = {}
        for asset in assets:
            for e in events.get(asset, []):
                failed = e.get("__typename") == "FailedToMaterializeEvent"
                if failed and e.get("materializationFailureType") != "FAILED":
                    continue  # not tried: something before it failed
                run = runs.setdefault(e["runId"], {"run_id": e["runId"], "at": 0.0, "ok": True, "cost": None, "seconds": None, "tokens": None, "cost_known": True, "steps": {}, "_whole": {}})
                run["at"] = max(run["at"], float(e["timestamp"]) / 1000)
                if failed:
                    run["ok"] = False
                    continue
                says = {m["label"]: next((m[k] for k in ("text", "jsonString", "intValue", "floatValue") if m.get(k) is not None), None) for m in e.get("metadataEntries") or [] if m.get("label")}
                step = next((k[:-len("__op")] for k in says if k.endswith("__op")), None)
                said = {k[len(step) + 2:]: v for k, v in says.items() if k.startswith(f"{step}__")} if step else says
                for name, label in (("cost", "agentic_cost_usd"), ("tokens", "agentic_tokens"), ("seconds", "agentic_latency_ms")):
                    if (whole := _number(says.get(label))) is not None:
                        run["_whole"][name] = whole / 1000 if name == "seconds" else whole
                run["version"] = run.get("version") or version_of(says)
                if _number(says.get("agentic_unknown_cost_calls")) or _number(says.get("agentic_step_unknown_cost_calls")):
                    run["cost_known"] = False
                if said.get("skipped"):
                    continue
                took = _number(said.get("latency_ms"))
                run["steps"][step or asset.split("/")[-1]] = {
                    "cost": _number(said.get("cost_usd")), "seconds": took / 1000 if took is not None else None,
                    "tokens": _number(said.get("tokens_total") if said.get("tokens_total") is not None else says.get("agentic_step_tokens")),
                    "model": str(said.get("model") or "") or None, "tools": tools_called(said.get("tool_calls") or said.get("tool_call_trace")),
                    "calls": _number(said.get("n_llm_calls") if said.get("n_llm_calls") is not None else says.get("agentic_step_llm_calls")) or None,
                    "wrote": wrote(said.get("text"))}
        mine = set(assets)
        for r in failed_runs or []:
            if mine & {"/".join(k.get("path") or []) for k in r.get("assetSelection") or []}:
                run = runs.setdefault(r["runId"], {"run_id": r["runId"], "at": float(r.get("endTime") or 0), "cost": None, "seconds": None, "tokens": None, "cost_known": True, "steps": {}, "_whole": {}})
                run["ok"] = False
        for run in runs.values():
            whole = run.pop("_whole")
            for name in ("cost", "seconds", "tokens"):
                parts = [s[name] for s in run["steps"].values() if s[name] is not None]
                run[name] = whole.get(name, sum(parts) if parts else None)
        # One that saves many assets can reach the limit on one of them earlier than on another: what is older than that is incomplete.
        full = [min(float(e["timestamp"]) / 1000 for e in events[a]) for a in assets if len(events.get(a, [])) >= RUNS_EACH]
        since = max(full, default=0.0)
        kept = sorted((r for r in runs.values() if r["at"] >= since), key=lambda r: r["at"], reverse=True)
        out[agent] = {"runs": kept, "more": bool(full)}
    return out
