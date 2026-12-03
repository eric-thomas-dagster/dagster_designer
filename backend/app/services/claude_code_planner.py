"""Plan with the user's own Claude Code install instead of an API key.

Why it plans better than a single API call: run inside the project folder, Claude Code can read the real project (the
assets that exist and their actual columns, dbt models, installed components, CLAUDE.md), use the `dagster-component`
CLI to look components up and read their real schemas, and it says what it had to assume. It is slower (a minute or
so) and uses the person's Claude Code login/usage, so it is opt-in (Settings).

It only PLANS. Tools are read-only (Read / Glob / Grep / `dagster-component`), and the result is turned into the same
GeniePlan the API planner returns, so Designer still applies picks itself, through its own installer and checks.
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
from pathlib import Path
from typing import Any

from . import genie_service
from .dagster_ai_service import find_claude_cli
from .genie_service import GenieClarifyingQuestion, GenieError, GeniePick, GeniePlan

MODEL_ID = "claude-code"
ENV_FLAG = "DESIGNER_USE_CLAUDE_CODE"
TIMEOUT_SECONDS = 300.0

PLAN_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "picks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "component_id": {"type": "string", "description": "A real component id from the catalog."},
                    "asset_name": {"type": "string"},
                    "upstream_asset_names": {"type": "array", "items": {"type": "string"}},
                    "config": {"type": "object", "description": "Attributes using ONLY field names from the component's schema."},
                    "reason": {"type": "string"},
                    "action": {"type": "string", "enum": ["add", "edit", "remove"]},
                },
                "required": ["component_id", "asset_name", "reason"],
            },
        },
        "clarifying_question": {
            "type": ["object", "null"],
            "properties": {"question": {"type": "string"}, "options": {"type": "array", "items": {"type": "string"}}},
            "required": ["question"],
        },
        "assumptions": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["picks"],
}

RULES = """You are PLANNING additions or edits to the Dagster project in the current folder. Do not write or change any file.

How to work:
- Read what exists first: the project's assets and their columns, its defs, and CLAUDE.md if present.
- Find components with the dagster-component CLI (`dagster-component search "<terms>" --json`, `info <id>`, `schema <id>`). Every component id and every config field must come from that CLI output. Never invent one.
- Prefer ONE whole-pipeline component for multi-step work (polars_pipeline / pandas_pipeline for 3+ DataFrame steps, warehouse_pipeline for steps that stay inside the warehouse, pyspark_pipeline for huge data, ml_pipeline for training and evaluation, agentic_pipeline for LLM/agent reasoning, context_engineering_pipeline plus rag_pipeline for knowledge bases). Use a dedicated component for one or two simple steps.
- Use the real asset names as upstream_asset_names, and only columns that really exist.
- Credentials are never typed into config: use an environment-variable NAME field and leave the value to the person.
- Anything the request needs that the project does not have (a column, a status, a connection) goes in `assumptions`, in plain words, so the person can confirm it.
- Ask a clarifying_question ONLY when a required value truly cannot be assumed (for example which database to write to). A plan must not add incomplete assets: leave `picks` empty rather than guess a missing connection, and give 2-4 short `options` when you can.
- Return the plan as the structured result."""


def status() -> dict[str, Any]:
    """Whether Claude Code is installed, and whether the person turned it on."""
    path = find_claude_cli()
    version = None
    if path:
        import subprocess

        try:
            version = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=10).stdout.strip() or None
        except Exception:  # noqa: BLE001
            version = None
    return {"installed": bool(path), "version": version, "enabled": enabled()}


def enabled() -> bool:
    return os.getenv(ENV_FLAG, "").strip().lower() in {"1", "true", "yes", "on"}


def is_claude_code_model(model: str | None) -> bool:
    return bool(model) and model.split(":", 1)[0] == MODEL_ID


def _describe_assets(existing: list[dict[str, Any]]) -> str:
    lines = []
    for a in existing[:80]:
        cols = a.get("columns") or []
        extra = f" columns: {', '.join(map(str, cols[:25]))}" if cols else ""
        lines.append(f"- {a.get('name')} ({a.get('component_type') or 'asset'}){extra}")
    return "\n".join(lines) or "(none yet)"


def build_prompt(task: str, existing_assets: list[dict[str, Any]], history: list[dict[str, str]] | None) -> str:
    parts = [f"Request:\n{task.strip()}", f"Assets already in the graph (from the person's canvas):\n{_describe_assets(existing_assets)}"]
    prior = [h for h in (history or [])[:-1] if h.get("content")]
    if prior:
        convo = "\n".join(f"{h['role']}: {str(h['content'])[:1500]}" for h in prior[-6:])
        parts.append(f"Earlier in this conversation:\n{convo}\n\nThe request above is the newest message; revise the plan accordingly.")
    return "\n\n".join(parts)


def _parse_output(stdout: str) -> dict[str, Any]:
    """`claude -p --output-format json` prints one JSON object (sometimes after a log line)."""
    for line in reversed([l for l in stdout.splitlines() if l.strip().startswith("{")]):
        try:
            data = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(data, dict) and ("structured_output" in data or "result" in data or "is_error" in data):
            return data
    raise GenieError("Claude Code returned nothing Designer could read. Try again, or pick another model.")


def to_plan(data: dict[str, Any], task: str, components_by_id: dict[str, dict[str, Any]], model_label: str) -> GeniePlan:
    """Turn Claude Code's structured result into a GeniePlan, dropping anything that isn't a real component."""
    if data.get("is_error"):
        msg = str(data.get("result") or "unknown error")[:300]
        raise GenieError(f"Claude Code failed: {msg}")
    out = data.get("structured_output")
    if out is None and isinstance(data.get("result"), str):
        try:
            out = json.loads(data["result"])
        except json.JSONDecodeError:
            out = None
    if not isinstance(out, dict):
        raise GenieError("Claude Code did not return a plan. Try again, or pick another model.")

    notes: list[str] = []
    picks: list[GeniePick] = []
    for raw in out.get("picks") or []:
        cid = str(raw.get("component_id") or "")
        action = raw.get("action") or "add"
        if action == "add" and cid not in components_by_id:
            notes.append(f"⚠︎ Dropped a pick: '{cid}' is not a component in the catalog.")
            continue
        picks.append(GeniePick(
            component_type=cid,
            asset_name=str(raw.get("asset_name") or cid),
            upstream_asset_names=[str(u) for u in raw.get("upstream_asset_names") or []],
            config=raw.get("config") if isinstance(raw.get("config"), dict) else {},
            reason=str(raw.get("reason") or ""),
            action=action,
        ))
    notes += [f"Assumption: {a}" for a in out.get("assumptions") or [] if a]

    question = None
    cq = out.get("clarifying_question")
    if isinstance(cq, dict) and cq.get("question"):
        opts = [str(o) for o in cq.get("options") or []][:4]
        question = GenieClarifyingQuestion(question=str(cq["question"]), options=opts or None)

    usage = data.get("usage") or {}
    return GeniePlan(
        picks=picks, task=task, model_used=model_label,
        tokens_prompt=int(usage.get("input_tokens", 0)) + int(usage.get("cache_read_input_tokens", 0)) + int(usage.get("cache_creation_input_tokens", 0)),
        tokens_completion=int(usage.get("output_tokens", 0)),
        notes=notes, clarifying_question=question,
    )


async def plan(
    task: str,
    existing_assets: list[dict[str, Any]] | None,
    project_dir: Path | None,
    *,
    history: list[dict[str, str]] | None = None,
    model: str | None = None,
) -> GeniePlan:
    claude = find_claude_cli()
    if not claude:
        raise GenieError("Claude Code isn't installed. Install it from https://claude.com/claude-code, or choose another model.")

    cmd = [
        claude, "-p", build_prompt(task, existing_assets or [], history),
        "--output-format", "json", "--json-schema", json.dumps(PLAN_SCHEMA),
        "--no-session-persistence", "--append-system-prompt", RULES,
        "--allowedTools", "Read", "Glob", "Grep", "Bash(dagster-component:*)",
    ]
    chosen = model.split(":", 1)[1] if model and ":" in model else None
    if chosen:
        cmd[1:1] = ["--model", chosen]

    cwd = str(project_dir) if project_dir and project_dir.is_dir() else tempfile.gettempdir()
    proc = await asyncio.create_subprocess_exec(
        *cmd, cwd=cwd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, stdin=asyncio.subprocess.DEVNULL,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=TIMEOUT_SECONDS)
    except asyncio.TimeoutError:
        proc.kill()
        raise GenieError("Claude Code took too long (over 5 minutes). Try a narrower request, or pick another model.")

    text = stdout.decode("utf-8", "replace")
    if not text.strip():
        raise GenieError(f"Claude Code produced no output. {stderr.decode('utf-8', 'replace')[:200]}")
    data = _parse_output(text)

    manifest = await genie_service.fetch_manifest()
    by_id = {c["id"]: c for c in manifest.get("components", []) if c.get("id")}
    return to_plan(data, task, by_id, "Claude Code")
