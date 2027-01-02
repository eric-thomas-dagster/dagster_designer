"""What the steps of an agent need beyond their settings: a library component's own settings, and the approvals they wait for."""
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from . import connection_form
from .agent_history import tools_called

# Settings of a component that only matter when it is a step of the project itself, not one inside an agent.
_PROJECT_ONLY = re.compile(
    r"^(asset_name|asset_key|upstream_asset_keys?|source|group_name|description|owners|kinds|asset_tags|tags|deps|column_lineage|"
    r"include_preview_metadata|preview_rows|dynamic_partition_name|(partition|backfill|retry_policy|freshness)_\w+)$")


def component_fields(schema: dict[str, Any]) -> dict[str, Any]:
    """{fields} to fill in, or {problem} when the component can't take rows from the step before it."""
    attributes = schema.get("attributes") or {}
    if "upstream_asset_key" not in attributes:
        return {"problem": "This component doesn't read one table, so it can't be used inside an agent."}
    out = []
    for name, spec in attributes.items():
        if _PROJECT_ONLY.match(name):
            continue
        out.append({
            "name": name, "label": connection_form._label(name, spec), "help": str(spec.get("description") or ""),
            "type": str(spec.get("type") or "string"), "required": bool(spec.get("required")), "options": spec.get("enum") or None,
            "default": spec.get("default"), "text_items": (spec.get("items") or {}).get("type") in (None, "string") if spec.get("type") == "array" else False,
        })
    return {"fields": sorted(out, key=lambda f: not f["required"])}


def _gates(project: Any) -> list[tuple[Any, dict[str, Any]]]:
    return [(c, s) for c in project.components if str(c.component_type).endswith("AgenticPipelineComponent")
            for s in (c.attributes or {}).get("steps") or [] if isinstance(s, dict) and s.get("op") == "approve" and s.get("approval_dir")]


def _folder(folder: Path, step: dict[str, Any]) -> Path | None:
    """Where its requests are kept; None when that isn't on this computer."""
    where = str(step["approval_dir"])
    return None if "://" in where else (folder / Path(where).expanduser())


def _read(path: Path) -> dict[str, Any] | None:
    try:
        found = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return found if isinstance(found, dict) else None


def _stalled(folder: Path, step: dict[str, Any], kept: Path, asked: dict[str, Any], decided: dict[str, Any]) -> bool:
    """It was approved, but every run that should have carried on died or failed, and the library waits for another yes (0.10.323)."""
    parked = Path(str(step["checkpoint_dir"])).expanduser() if step.get("checkpoint_dir") else kept / "checkpoints"
    if "://" in str(step.get("checkpoint_dir") or "") or not re.fullmatch(r"[\w.\-]+", str(asked.get("checkpoint_id") or "")):
        return False
    at = (_read(folder / parked / f"{asked['checkpoint_id']}.json") or {}).get("stalled_at")
    try:
        return bool(at) and datetime.fromisoformat(str(at)) > datetime.fromisoformat(str(decided.get("approved_at")).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return bool(at)


def _too_old(step: dict[str, Any], decided: dict[str, Any]) -> bool:
    """The step only takes answers of its last so many hours, and this one is older."""
    try:
        given = datetime.fromisoformat(str(decided.get("approved_at")).replace("Z", "+00:00"))
        return datetime.now(timezone.utc) - (given if given.tzinfo else given.replace(tzinfo=timezone.utc)) > timedelta(hours=float(step["max_age_hours"]))
    except (KeyError, ValueError, TypeError):
        return False


def _answered(folder: Path, step: dict[str, Any], kept: Path, asked: dict[str, Any], key: str) -> tuple[bool, bool]:
    """Whether what is asked has an answer the agent still has to pick up, and whether it's asked again because an earlier yes led nowhere."""
    decided = _read(kept / f"{key}.json")
    if not decided or decided.get("fingerprint") != asked["fingerprint"]:
        return False, False
    again = _stalled(folder, step, kept, asked, decided)
    return not (decided.get("consumed_at") or again or _too_old(step, decided)), again


def waiting(project: Any, folder: Path) -> list[dict[str, Any]]:
    """What the project's agents wait for a person to approve, newest first."""
    out = []
    for component, step in _gates(project):
        kept = _folder(folder, step)
        for path in sorted((kept / "pending").glob("*.json")) if kept else []:
            asked = _read(path)
            if not asked or not asked.get("fingerprint"):
                continue
            answered, again = _answered(folder, step, kept, asked, path.stem)
            if answered:
                continue  # answered; the agent hasn't picked it up yet
            out.append({"component": component.id, "agent": str((component.attributes or {}).get("asset_name_prefix") or component.label or component.id),
                        "step": step["id"], "key": path.stem, "asked_at": asked.get("requested_at"),
                        "summary": str(asked.get("summary") or ""), "preview": str(asked.get("preview") or ""),
                        "fingerprint": asked["fingerprint"], "resumes": bool(asked.get("parked")), "again": again})
    return sorted(out, key=lambda a: str(a["asked_at"]), reverse=True)


def decide(project: Any, folder: Path, component: str, step_id: str, key: str, fingerprint: str, approved: bool, reason: str = "") -> None:
    """Writes the answer the way the library reads it. It counts only for what the person was shown."""
    step = next((s for c, s in _gates(project) if c.id == component and s.get("id") == step_id), None)
    kept = _folder(folder, step) if step else None
    if kept is None or not re.fullmatch(r"[\w.\-]+", key):
        raise LookupError("That request isn't there any more.")
    asked = _read(kept / "pending" / f"{key}.json")
    if not asked:
        raise LookupError("That request isn't there any more.")
    if asked.get("fingerprint") != fingerprint:
        raise LookupError("It changed since you opened it. Read it again before you decide.")
    if _answered(folder, step, kept, asked, key)[0]:
        raise LookupError("This was already answered. The agent picks that answer up the next time it looks.")
    ready = (asked.get("approve_by_writing") or {}).get("json") or {}
    (kept / f"{key}.json").write_text(json.dumps({
        **ready, "approved": approved, "approver": "Dagster Designer", "reason": reason, "fingerprint": fingerprint,
        "approved_at": datetime.now(timezone.utc).isoformat()}, indent=2), encoding="utf-8")


AGENT_TAG = "dagster-community/agentic-pipeline"
KEPT_TEXT = 2000  # The library keeps this much of an answer with the run. The rest is only in what the step saved.


def is_agent(node: dict[str, Any]) -> bool:
    """A step of an agentic workflow, or one agent that decides for itself (which only has the kind). Not what tests one."""
    kinds = node.get("kinds") or []
    return any(t.get("key") == AGENT_TAG for t in node.get("tags") or []) or "agent" in kinds and "eval" not in kinds


def deployed_agents(nodes: list[dict[str, Any]], resources: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """The agents behind the assets of a Dagster+ deployment. Library 0.10.297 and later describe the whole agent on its assets
    (`agent_outline`); before that each asset only tells its own step and what that reads, so steps that save nothing are missing.
    `resources`: the deployment's answer to CONNECTIONS_QUERY, to also say what each agent `uses`."""
    from . import live_resources
    used, callable_, reach = live_resources.used_by_asset(nodes, resources or {}), live_resources.tools(resources or {}), live_resources.reaches(resources or {})
    found: dict[tuple[str, str], dict[str, Any]] = {}
    for node in filter(is_agent, nodes):
        name = next((t["value"] for t in node.get("tags") or [] if t.get("key") == AGENT_TAG), None)
        location = ((node.get("repository") or {}).get("location") or {}).get("name") or ""
        if not name:
            path = (node.get("assetKey") or {}).get("path") or [""]
            key = "/".join(path)
            step = {"id": path[-1], "op": "tool_use_loop", "sources": ["source"], "mcp_servers": [{"name": n} for n in used.get(key, []) if n in callable_]}
            found[(location, key)] = {"name": path[-1], "code_location": location, "assets": [key], "steps": [step], "complete": True}
            continue
        says = {e.get("label"): e.get("text") or e.get("jsonString") for e in node.get("metadataEntries") or [] if e}
        name = says.get("pipeline") or name
        agent = found.setdefault((location, name), {"name": name, "code_location": location, "assets": [], "steps": [], "complete": False})
        agent["assets"].append("/".join((node.get("assetKey") or {}).get("path") or []))
        try:
            outline = json.loads(says.get("agent_outline") or "null")
        except ValueError:
            outline = None
        if isinstance(outline, dict) and isinstance(outline.get("steps"), list):
            agent.update(steps=outline["steps"], source=outline.get("source") or {}, complete=True)
        elif not agent["complete"] and says.get("step"):
            reads = [r for r in (says.get("reads") or "").split(",") if r]
            agent["steps"].append({"id": says["step"], "op": says.get("op") or "", "sources": reads or ["source"]})
    for agent in found.values():
        if not agent["complete"]:
            agent["steps"] = _in_order(agent["steps"])
        shown = {s.get("name") for step in agent["steps"] for owner in [step, *(step.get("specialists") or [])] for s in owner.get("mcp_servers") or []}
        rest = sorted({n for a in agent["assets"] for n in used.get(a, [])} - shown)
        agent["uses"] = [" › ".join([n, *reach.get(n, [])]) for n in rest]
    return sorted(found.values(), key=lambda a: (a["name"], a["code_location"]))


def last_run(nodes: list[dict[str, Any]]) -> dict[str, Any] | None:
    """What each step of an agent did the last time it ran, in the same shape as a try. A step that last ran in an older run is left
    out: it says nothing about this one. A run that waited for a person ends there, and a new one carries on: those count as one."""
    made = [(n, m) for n in nodes for m in (n.get("assetMaterializations") or [])[:1]]
    if not made:
        return None
    newest = max((m for _, m in made), key=lambda m: float(m["timestamp"]))
    came_from = {m["runId"]: e.get("text") for _, m in made for e in m.get("metadataEntries") or [] if e.get("label") == "agentic_resumed_from_run"}
    runs = [newest["runId"]]
    while came_from.get(runs[-1]) and came_from[runs[-1]] not in runs:
        runs.append(came_from[runs[-1]])
    steps: dict[str, dict[str, Any]] = {}
    for n, m in made:
        says = {e["label"]: next((e[k] for k in ("text", "mdStr", "jsonString", "intValue", "floatValue", "boolValue") if e.get(k) is not None), None)
                for e in m.get("metadataEntries") or []}
        step = next((k[:-len("__op")] for k in says if k.endswith("__op")), None)
        if m["runId"] not in runs:
            continue
        if step:
            said = {k[len(step) + 2:]: v for k, v in says.items() if k.startswith(step + "__")}
        elif says.get("final_answer"):  # one agent that decides for itself
            step, said = (n.get("assetKey") or {}).get("path", [""])[-1], {**says, "text": says["final_answer"]}
        else:
            continue
        if said.get("skipped"):
            steps[step] = {"state": "skipped"}
            continue
        text, took = str(said.get("text") or ""), said.get("latency_ms")
        steps[step] = {
            "state": "done", "text": text[:4000], "cut": len(text) > 4000 or len(text) == KEPT_TEXT, "cost": said.get("cost_usd"),
            "seconds": round(took / 1000, 1) if isinstance(took, (int, float)) else None,
            "tools": tools_called(said.get("tool_calls") or said.get("tool_call_trace")),
            "picked": next((str(said[k]) for k in ("outcome", "selected_specialist", "label") if said.get(k)), None),
        }
    return {"at": float(newest["timestamp"]) / 1000, "run_id": newest["runId"], "runs": runs, "steps": steps} if steps else None


async def read_last_run(ask: Any, assets: list[str], input_tag: str) -> dict[str, Any] | None:
    """`last_run`, and what went in when somebody typed it. `ask(query, variables)` asks the Dagster it ran in."""
    from .plus_live import _RESULT
    last = last_run((await ask(_RESULT, {"keys": [{"path": a.split("/")} for a in assets]}) or {}).get("assetNodes") or [])
    for run in (last or {}).get("runs", []):
        try:
            tags = ((await ask(_RUN_TAGS, {"id": run}) or {}).get("runOrError") or {}).get("tags") or []
        except Exception:  # noqa: BLE001 -- the answers are worth showing without it
            break
        last["partition"] = last.get("partition") or next((t["value"] for t in tags if t["key"] == "dagster/partition"), None)
        last["input"] = next((t["value"] for t in tags if t["key"] == input_tag), None)
        if last["input"]:
            break
    return last


# Steps whose answer is all there is to them. Another one may hold rows or fields too, so it runs again.
_FOLLOWS = {"llm_call", "synthesize", "tool_use_loop", "claude_code", "opencode", "codex", "vibe", "hermes"}  # by instructions of its own
_WRITES = _FOLLOWS | {"critique_loop", "debate"}


def change_config(attributes: dict[str, Any], step: str, words: str, answers: dict[str, str]) -> dict[str, Any]:
    """Run config to have an earlier answer changed. `answers`: what every step said in that run."""
    steps = attributes.get("steps") or []
    ids = [s.get("id") for s in steps]
    mine = next((s for s in steps if s.get("id") == step), None)
    if mine is None:
        raise ValueError("That step isn't in this agent any more.")
    if mine.get("op") not in _FOLLOWS:
        raise ValueError("Only a step that writes its answer can change it.")
    if not answers.get(step):
        raise ValueError("Its last answer isn't there any more. Run it once first.")
    keep = {s["id"]: answers[s["id"]] for s in steps[:ids.index(step) + 1] if s.get("op") in _WRITES and answers.get(s["id"])}
    return {"ops": {f"{attributes.get('asset_name_prefix')}_pipeline": {"config": {"change": {"step": step, "words": words, "answers": keep}}}}}


_RUN_TAGS = "query DesignerRunTags($id: ID!) { runOrError(runId: $id) { ... on Run { tags { key value } } } }"


def _in_order(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Each step after the ones it reads: the picture is drawn in that order. One that reads an unsaved step reads what went in."""
    left = {s["id"]: s for s in steps}
    for s in steps:
        s["sources"] = [r if r in left else "source" for r in s["sources"]]
    out: list[dict[str, Any]] = []
    while left:
        ready = [s for s in left.values() if not any(r in left for r in s["sources"])] or list(left.values())
        for s in ready:
            out.append(left.pop(s["id"]))
    return out
