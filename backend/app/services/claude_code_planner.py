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
import re
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any

from . import genie_service, plan_summary, project_context
from ..core.uv_binary import env_with_bundled_uv_on_path
from .dagster_ai_service import find_claude_cli, prompt_to_stdin as _prompt_to_stdin, send_prompt as _send_prompt, sign_in_env, without_keys
from .genie_service import POLARS_OPS_NOTE, GenieClarifyingQuestion, GenieError, GeniePick, GeniePlan, timezone_note

MODEL_ID = "claude-code"
ENV_FLAG = "DESIGNER_USE_CLAUDE_CODE"
TIMEOUT_SECONDS = 300.0
# A plan takes a handful of turns (look at the project, search, read a few schemas, answer). Without a cap a planner that
# keeps failing a lookup loops until the timeout, and every turn re-reads the whole conversation.
MAX_TURNS = 20
# How long Claude thinks before answering. The facts a plan needs are in the prompt, and at the CLI's default effort a
# three-step cleanup spent over a minute thinking. DESIGNER_PLANNER_EFFORT overrides it.
EFFORT_ENV = "DESIGNER_PLANNER_EFFORT"
DEFAULT_EFFORT = "low"
CLI_PACKAGE = "dagster-community-components-cli"
CLI_NAME = "dagster-component"


def _cli_shim_dir(root: Path | None = None) -> Path | None:
    """A folder holding a `dagster-component` command that runs the CLI through uvx.

    The rules tell Claude Code to run `dagster-component search/schema`, and its permissions only allow Bash commands that
    start with `dagster-component`. The CLI is not installed anywhere on PATH (the rest of Designer runs it as
    `uvx --from dagster-community-components-cli dagster-component`), so without this every lookup fails and the planner
    guesses field names from files instead, at many times the tokens. Both a sh script (Claude Code's Bash on Windows is
    Git Bash) and a .cmd are written.
    """
    base = root or Path(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()) / "dagster-designer" / "cli-shim"
    sh = f'#!/bin/sh\nexec uvx --from {CLI_PACKAGE} {CLI_NAME} "$@"\n'
    cmd = f"@uvx --from {CLI_PACKAGE} {CLI_NAME} %*\r\n"
    try:
        base.mkdir(parents=True, exist_ok=True)
        for name, text in ((CLI_NAME, sh), (f"{CLI_NAME}.cmd", cmd)):
            path = base / name
            if not path.exists() or path.read_text(encoding="utf-8") != text:
                path.write_text(text, encoding="utf-8", newline="")
                path.chmod(0o755)
    except OSError:
        return None
    return base


def planner_env(base_env: dict[str, str] | None = None, shim_root: Path | None = None) -> dict[str, str]:
    """The environment Claude Code plans in: bundled uv/uvx on PATH, plus `dagster-component` when it isn't installed."""
    env = env_with_bundled_uv_on_path(base_env)
    if shutil.which(CLI_NAME, path=env.get("PATH")):
        return env
    shim = _cli_shim_dir(shim_root)
    if shim:
        env["PATH"] = f"{shim}{os.pathsep}{env.get('PATH', '')}"
    return env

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
        "summary": {
            "type": "string",
            "description": "One or two plain sentences about the whole plan for someone who has never used Dagster: what happens to their data, in order, any schedule first. No component ids or field names. When the request is a question, the answer to it.",
        },
        "assumptions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "text": {"type": "string"},
                    "needs_confirmation": {"type": "boolean", "description": "true only when a wrong guess would change the results (a definition, a missing column, a threshold); false for FYI."},
                },
                "required": ["text"],
            },
        },
    },
    "required": ["picks"],
}

RULES = """You are PLANNING additions or edits to the Dagster project in the current folder. Do not write or change any file.

The request message already contains a project overview and a list of likely components. Use them: do not list directories or explore the whole project. Read only the specific files that matter (a dbt model, a defs.yaml).

The dagster-component CLI (you know its flags, do NOT run --help):
- dagster-component search "<terms>" --json --limit 8     (short keyword queries, vendor or capability words)
- dagster-component info <id>
- dagster-component schema <id> --format json              (the real field names, for a component NOT in COMPONENT FIELDS)
The request message has COMPONENT FIELDS (real schemas) and CURRENT SETTINGS (what existing steps are set to). When they cover the request, return the plan right away without running any command. The person is waiting: look up only what is missing.
Run independent commands in the same turn (several `schema` calls at once). Bash only runs dagster-component commands: no pipes, no echo, no python. Use Read, Glob and Grep for files.

How to plan:
- Every component id and every config field must come from the message or the CLI output. Never invent one.
- Prefer ONE whole-pipeline component for multi-step work (polars_pipeline / pandas_pipeline for 3+ DataFrame steps, warehouse_pipeline for steps that stay inside the warehouse, pyspark_pipeline for huge data, ml_pipeline for training and evaluation, agentic_pipeline for LLM/agent reasoning, context_engineering_pipeline plus rag_pipeline for knowledge bases). Use a dedicated component for one or two simple steps.
- Use the real asset names as upstream_asset_names, and only columns that really exist.
- Credentials are never typed into config: use an environment-variable NAME field and leave the value to the person.
- The request includes a DATA PROFILE (real column types, ranges and values) and CONFIRMED FACTS from the person. Treat both as true: never list them as assumptions.
- Anything the request needs that neither the project nor the profile answers (a definition, a missing column, a threshold) goes in `assumptions` with needs_confirmation=true, in plain words. Use needs_confirmation=false only for minor FYIs. Keep the list short: fewer than 6.
- Ask a clarifying_question ONLY when a required value truly cannot be assumed (for example which database to write to). A plan must not add incomplete assets: leave out a step whose required field you don't know (keep the steps that are complete) and ask for that value, and give 2-4 short `options` when you can.
- Also ask (picks empty, 2-4 `options` drawn from this project) when the GOAL itself is unclear, such as "make it better", "fix it" or "do something with my data": never invent work the person didn't ask for.
- A question about this project, its data or Dagster ("what does this step do?", "explain..."): picks empty, no question, no `assumptions`, and the ANSWER itself in `summary`: a few plain sentences without Markdown, from what the project really contains. Never only say that nothing was changed.
- A request that has nothing to do with data pipelines (the weather, a joke, nonsense): picks empty, no question, an empty `summary`, and one plain `assumptions` line saying what you can help with here.
- Write `summary` for someone who has never used Dagster or Python: one or two sentences saying what the pipeline does with their data, in order, any schedule first (e.g. "Every day at 7:00: read sales.csv, total revenue by region, save summary.csv"). No component ids, asset keys or config field names.
- Files a step writes go in the project's own `data/` folder (`data/<asset name>.csv`; for a folder to write into, `data/<asset name>`), never `/tmp`, unless they named a place. Don't give the file's path in `summary`: what a step made opens from its box on the map, with "See the result".
- You MUST finish by returning the structured result, even if some command was refused: plan with what you have and say what you could not check in `assumptions`."""
RULES += "\n- " + POLARS_OPS_NOTE + "\n"


def status(refresh: bool = False) -> dict[str, Any]:
    """Whether Claude Code is installed, whether the person turned it on, and whether it is signed in."""
    path = find_claude_cli()
    version = None
    if path:
        import subprocess

        try:
            version = subprocess.run([path, "--version"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10).stdout.strip() or None
        except Exception:  # noqa: BLE001
            version = None
    return {"installed": bool(path), "version": version, "enabled": enabled(), "signed_in": signed_in(path, refresh) if path else None}


_SIGNED_IN_CACHE: dict[str, tuple[float, bool | None]] = {}
_SIGNED_IN_TTL = 60.0


def signed_in(path: str, refresh: bool = False) -> bool | None:
    """Whether the Claude Code CLI is signed in, from `claude auth status --json` (`loggedIn`). None when that can't be
    told (an older CLI without the command, a timeout): callers treat None as "maybe" and don't block on it. Without
    this, the AI bar took a request and failed a minute later with "Not logged in · Please run /login"."""
    import time

    cached = _SIGNED_IN_CACHE.get(path)
    if cached and not refresh and time.monotonic() - cached[0] < _SIGNED_IN_TTL:
        return cached[1]
    result = _read_signed_in(path)
    _SIGNED_IN_CACHE[path] = (time.monotonic(), result)
    return result


def _read_signed_in(path: str) -> bool | None:
    import json
    import subprocess

    try:
        out = subprocess.run([path, "auth", "status", "--json"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10,
                             env=without_keys(dict(os.environ)))
        data = json.loads(out.stdout or "{}")
    except Exception:  # noqa: BLE001
        return None
    value = data.get("loggedIn") if isinstance(data, dict) else None
    return value if isinstance(value, bool) else None


_signing_in: Any = None


def start_sign_in(env: dict[str, str] | None = None) -> None:
    """Open Claude's own sign-in page in the browser. Claude Code takes it from there and keeps the sign-in itself: Designer never
    sees it. A page still waiting from an earlier click is given up, so a new click always opens one."""
    import subprocess

    global _signing_in
    path = find_claude_cli()
    if not path:
        raise GenieError("Claude Code isn't installed on this computer.")
    stop_sign_in()
    # Its input stays open: without one it gives up instead of waiting for the browser.
    _signing_in = subprocess.Popen([path, "auth", "login"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env or without_keys(dict(os.environ)),
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def stop_sign_in() -> None:
    global _signing_in
    if _signing_in and _signing_in.poll() is None:
        _signing_in.kill()
    _signing_in = None


def preferred() -> bool:
    """The person turned it on and it is signed in, so it answers before any API key does."""
    path = find_claude_cli() if enabled() else None
    return bool(path) and signed_in(path) is not False


def enabled() -> bool:
    return os.getenv(ENV_FLAG, "").strip().lower() in {"1", "true", "yes", "on"}


def is_claude_code_model(model: str | None) -> bool:
    return bool(model) and model.split(":", 1)[0] == MODEL_ID


def _other_program(model: str | None) -> str | None:
    """Codex, Vibe or OpenCode, when that is the model to plan with."""
    from . import ai_program  # lazy: it imports this module

    return model if model in ai_program.OTHERS else None


def is_program_model(model: str | None) -> bool:
    """Claude Code, Codex, Vibe or OpenCode: planned here, with progress as it goes."""
    return is_claude_code_model(model) or bool(_other_program(model))


def _parts_of_usage(usage: Any) -> dict[str, int]:
    return {k: v for k, v in (usage or {}).items() if isinstance(v, int)}


def _describe_assets(existing: list[dict[str, Any]]) -> str:
    lines = []
    for a in existing[:80]:
        cols = a.get("columns") or []
        types = a.get("dtypes") or {}
        extra = f" columns: {', '.join(f'{c} {types[c]}' if types.get(c) else str(c) for c in cols[:25])}" if cols else ""
        made = str(a.get("io_output_type") or "")
        kind = " [a DataFrame: a new step can take it as its upstream asset]" if "dataframe" in made.lower() else f" [saves: {made}, not a DataFrame]" if made else ""
        lines.append(f"- {a.get('name')} ({a.get('component_type') or 'asset'}){kind}{extra}")
    return "\n".join(lines) or "(none yet)"


_SKIP_DIRS = {".venv", "venv", "node_modules", "__pycache__", ".git", "target", "dbt_packages", "logs", ".pytest_cache", ".mypy_cache", "dist", "build"}


def project_overview(project_dir: Path | None, max_lines: int = 90) -> str:
    """A short map of the project so Claude Code doesn't spend turns listing directories."""
    if not project_dir or not project_dir.is_dir():
        return "(no project folder)"
    lines: list[str] = []

    def walk(d: Path, depth: int) -> None:
        if depth > 5 or len(lines) >= max_lines:
            return
        try:
            entries = sorted(d.iterdir(), key=lambda e: (not e.is_dir(), e.name))
        except OSError:
            return
        for e in entries:
            if e.name in _SKIP_DIRS or e.name.startswith(".") or len(lines) >= max_lines:
                continue
            rel = e.relative_to(project_dir)
            if e.is_dir():
                lines.append(f"{rel}/")
                walk(e, depth + 1)
            elif e.suffix in {".yaml", ".yml", ".sql", ".py", ".toml", ".md", ".csv"} and ("defs" in rel.parts or "models" in rel.parts or "seeds" in rel.parts or depth <= 1):
                lines.append(str(rel))

    walk(project_dir, 0)
    return "\n".join(lines) or "(empty)"


def candidate_ids(task: str, components: list[dict[str, Any]], existing: list[dict[str, Any]] | None = None, limit: int = 10) -> list[str]:
    from . import genie_scout, planner_prompt_facts

    return [c["id"] for c in genie_scout.search_components(components, planner_prompt_facts.search_text(task, existing), limit=limit)]


def candidate_lines(task: str, components: list[dict[str, Any]], limit: int = 10, existing: list[dict[str, Any]] | None = None) -> str:
    """Likely components from a quick local keyword search, plus the whole-pipeline family, to start from (not a limit)."""
    from . import genie_scout, planner_prompt_facts

    picked = genie_scout.search_components(components, planner_prompt_facts.search_text(task, existing), limit=limit)
    by_id = {c["id"]: c for c in components if c.get("id")}
    for cid in ("polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "ml_pipeline", "agentic_pipeline"):
        if cid in by_id and cid not in {c["id"] for c in picked}:
            picked.append(by_id[cid])
    return "\n".join(genie_scout.result_line(c) for c in picked)


def scoped_pool(components: list[dict[str, Any]], scope: str | None) -> tuple[list[dict[str, Any]], str]:
    """For a scoped flow (e.g. "Build an agent or pipeline"), only that flow's components, plus the rule saying so."""
    if not scope:
        return components, ""
    resolver = genie_service._SCOPE_COMPONENT_ID_RESOLVERS.get(scope)
    if resolver is None:
        raise GenieError(f"Unknown scope {scope!r}")
    ids = resolver(components)
    pool = [c for c in components if c.get("id") in ids]
    from . import genie_scout

    note = (
        "This request comes from a builder that only offers these components. Pick ONLY from this list "
        "(use `dagster-component schema <id>` for any field details):\n" + "\n".join(genie_scout.result_line(c) for c in pool)
        + "\n\n"
    )
    return pool, note


async def _prompt_facts(task: str, components: list[dict[str, Any]], existing: list[dict[str, Any]] | None, project_dir: Path | None, project_id: str | None) -> str:
    """Schemas and current settings for the prompt; "" on any failure (the planner can still look them up itself)."""
    from . import planner_prompt_facts

    by_id = {c["id"]: c for c in components}
    try:
        block = await planner_prompt_facts.facts_block(candidate_ids(task, components, existing), by_id, set(by_id), project_dir, project_id)
    except Exception as e:  # noqa: BLE001
        print(f"[planner] prompt facts skipped: {e}")
        return ""
    return f"\n\n{block}" if block else ""


def _skill_extra() -> str:
    from . import community_skill_service
    g = community_skill_service.planner_guidance()
    return f"\n\n{g}" if g else ""


def build_prompt(
    task: str,
    existing_assets: list[dict[str, Any]],
    history: list[dict[str, str]] | None,
    overview: str = "",
    candidates: str = "",
    extra: str = "",
) -> str:
    parts = [f"Request:\n{task.strip()}", f"Assets already in the graph (from the person's canvas):\n{_describe_assets(existing_assets)}"]
    if overview:
        parts.append(f"Project files (already listed for you):\n{overview}")
    if extra:
        parts.append(extra)
    if candidates:
        parts.append(f"Likely components (id | name | category | validation | description). A starting point, not a limit; confirm with `schema`:\n{candidates}")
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


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def resolve_component_id(cid: str, components_by_id: dict[str, dict[str, Any]]) -> str:
    """The catalog id for what the model wrote. It sometimes gives the Python class or its import path
    ("dagster_community_components.PolarsPipelineComponent") instead of the id ("polars_pipeline"); that pick used to
    be dropped, leaving "Total revenue by region" with an empty plan."""
    if cid in components_by_id or not cid:
        return cid
    for comp_id, entry in components_by_id.items():
        if entry.get("component_type") == cid:
            return comp_id
    short = _norm(cid.rsplit(".", 1)[-1])
    stripped = short[: -len("component")] if short.endswith("component") else short
    for comp_id, entry in components_by_id.items():
        ctype = str(entry.get("component_type") or "")
        if _norm(ctype.rsplit(".", 1)[-1]) == short or _norm(comp_id) in (short, stripped):
            return comp_id
    return cid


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
        cid = resolve_component_id(str(raw.get("component_id") or ""), components_by_id)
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
            display_name=plan_summary.display_name(cid, components_by_id),
        ))
    for a in out.get("assumptions") or []:
        text, confirm = (a, True) if isinstance(a, str) else (a.get("text"), a.get("needs_confirmation", True))
        if text:
            notes.append(f"{'Assumption' if confirm else 'Note'}: {text}")

    question = None
    cq = out.get("clarifying_question")
    if isinstance(cq, dict) and cq.get("question"):
        opts = [str(o) for o in cq.get("options") or []][:4]
        question = GenieClarifyingQuestion(question=str(cq["question"]), options=opts or None)

    usage = data.get("usage") or {}
    return GeniePlan(
        picks=picks, task=task, model_used=model_label,
        # Fresh prompt tokens only. Each agent turn re-reads the whole conversation from the prompt cache; counting those
        # reads too made a 20-turn plan look like 650k tokens. They are reported apart, as tokens_cached.
        tokens_prompt=int(usage.get("input_tokens", 0)) + int(usage.get("cache_creation_input_tokens", 0)),
        tokens_cached=int(usage.get("cache_read_input_tokens", 0)),
        tokens_completion=int(usage.get("output_tokens", 0)),
        notes=notes, clarifying_question=question,
        summary=plan_summary.summary_for(out.get("summary"), picks, components_by_id),
    )


def _command(claude: str, task: str, existing_assets: list[dict[str, Any]], history: list[dict[str, str]] | None, model: str | None, *, stream: bool, overview: str = "", candidates: str = "", extra: str = "") -> list[str]:
    cmd = [
        claude, "-p", build_prompt(task, existing_assets, history, overview, candidates, extra),
        "--output-format", "stream-json" if stream else "json", "--json-schema", json.dumps(PLAN_SCHEMA),
        "--no-session-persistence", "--max-turns", str(MAX_TURNS), "--append-system-prompt", RULES,
        # Plan with only what planning needs. By default `claude -p` also loads the person's own MCP servers, plugins,
        # skills and hooks, which put ~18k tokens of tool definitions into EVERY turn (measured: 24.7k -> 6.2k).
        # Sign-in is unaffected (it is not a setting source).
        "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project,local",
        "--tools", "Read", "Glob", "Grep", "Bash",
        "--allowedTools", "Read", "Glob", "Grep", "Bash(dagster-component:*)",
        # The CLI cheat sheet is in the rules and the installed skill's guidance goes in the prompt (see
        # community_skill_service.planner_guidance), so loading the skill itself would only cost a turn. This only plans, so the
        # commands that change a project are off too.
        "--disallowedTools", "Skill", "Bash(dagster-component add:*)", "Bash(dagster-component update:*)",
        "Bash(dagster-component remove:*)", "Bash(dagster-component init:*)", "Bash(dagster-component sync-deps:*)",
    ]
    effort = os.getenv(EFFORT_ENV, DEFAULT_EFFORT).strip().lower()
    if effort in {"low", "medium", "high"}:
        cmd += ["--effort", effort]
    if stream:
        cmd.append("--verbose")  # stream-json needs it
    chosen = model.split(":", 1)[1] if model and ":" in model else None
    if chosen:
        cmd[1:1] = ["--model", chosen]
    return cmd


def _first_sentence(text: str, limit: int = 140) -> str:
    text = " ".join(text.split())
    for sep in (". ", "! ", "? "):
        if sep in text:
            text = text.split(sep, 1)[0] + sep.strip()
            break
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def describe_event(event: dict[str, Any]) -> list[str]:
    """Plain-language progress lines for one stream-json event ("Reading customers.sql", "Searching components for “rank”").

    Claude Code's own short narration ("I'll look at the project...") is passed along; its long final write-up is not.
    """
    if event.get("type") != "assistant":
        return []
    out: list[str] = []
    for block in (event.get("message") or {}).get("content") or []:
        kind = block.get("type")
        if kind == "text":
            text = (block.get("text") or "").strip()
            if text and len(text) <= 220 and "##" not in text and "\n\n" not in text:
                out.append(_first_sentence(text))
        elif kind == "tool_use":
            line = _describe_tool(block.get("name") or "", block.get("input") or {})
            if line:
                out.append(line)
    return out


def _describe_tool(name: str, args: dict[str, Any]) -> str | None:
    import re as _re

    if name == "Read":
        return f"Reading {os.path.basename(str(args.get('file_path') or 'a file'))}"
    if name == "Glob":
        return f"Looking for files matching {args.get('pattern')}"
    if name == "Grep":
        return f"Searching the project for “{args.get('pattern')}”"
    if name == "Skill":
        return "Loading the community components guide"
    if name == "StructuredOutput":
        return "Writing up the plan"
    if name == "Bash":
        cmd = str(args.get("command") or "")
        m = _re.search(r"dagster-component\s+search\s+(?:\"([^\"]+)\"|'([^']+)'|(\S+))", cmd)
        if m:
            return f"Searching components for “{m.group(1) or m.group(2) or m.group(3)}”"
        m = _re.search(r"dagster-component\s+(schema|info)\s+([A-Za-z0-9_][A-Za-z0-9_@.]*)", cmd)
        if m:
            what = "fields of" if m.group(1) == "schema" else "details of"
            return f"Checking the {what} {m.group(2)}"
        desc = str(args.get("description") or "").strip()
        return desc[:100] if desc else "Looking through the project"
    return None


def _has_plan(result: dict[str, Any] | None) -> bool:
    if not result or result.get("is_error"):
        return False
    if isinstance(result.get("structured_output"), dict):
        return True
    try:
        return isinstance(json.loads(result.get("result") or ""), dict)
    except (TypeError, json.JSONDecodeError):
        return False


async def _stream_run(cmd: list[str], cwd: str, deadline: float, out: dict[str, Any]):
    """Run one Claude Code process, yielding status events; the final result event is left in out["result"]."""
    argv, prompt = _prompt_to_stdin(cmd)
    proc = await asyncio.create_subprocess_exec(
        *argv, cwd=cwd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, stdin=asyncio.subprocess.PIPE,
        env=sign_in_env(planner_env()), limit=16 * 1024 * 1024,  # one stream-json line can hold a whole file read
    )
    too_slow = "Claude Code took too long (over 5 minutes). Try a narrower request, or pick another model."
    try:
        await _send_prompt(proc, prompt)
        while True:
            remaining = deadline - asyncio.get_event_loop().time()
            if remaining <= 0:
                raise GenieError(too_slow)
            try:
                raw = await asyncio.wait_for(proc.stdout.readline(), timeout=remaining)
            except asyncio.TimeoutError:
                raise GenieError(too_slow)
            if not raw:
                break
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("{"):
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "result":
                out["result"] = event
                continue
            for text in describe_event(event):
                yield {"type": "status", "text": text}
        await proc.wait()
        if out.get("result") is None:
            out["stderr"] = (await proc.stderr.read()).decode("utf-8", "replace")[:300]
    finally:
        if proc.returncode is None:
            proc.kill()


async def plan_stream(
    task: str,
    existing_assets: list[dict[str, Any]] | None,
    project_dir: Path | None,
    *,
    history: list[dict[str, str]] | None = None,
    model: str | None = None,
    project_id: str | None = None,
    scope: str | None = None,
    timezone: str | None = None,
):
    """Like plan(), but an async generator of events: {"type": "status", "text"} while Claude Code works, then one
    {"type": "plan", "plan": GeniePlan}. If Claude Code stops without returning a plan it is retried once. Failures are
    raised as GenieError with the reason."""
    other = _other_program(model)
    claude = None if other else find_claude_cli()
    if not claude and not other:
        raise GenieError("Claude Code isn't installed. Install it from https://claude.com/claude-code, or choose another model.")
    from . import ai_program

    called = ai_program.name(other or "claude")
    yield {"type": "status", "text": f"Starting {called}…"}
    manifest = await genie_service.fetch_manifest()
    components = [c for c in manifest.get("components", []) if c.get("id")]
    by_id = {c["id"]: c for c in components}
    components = [c for c in components if not c.get("deprecated")]  # replaced ones still resolve, but aren't offered
    components, scope_note = scoped_pool(components, scope)
    cwd = str(project_dir) if project_dir and project_dir.is_dir() else tempfile.gettempdir()
    overview = project_overview(project_dir)
    candidates = candidate_lines(task, components, existing=existing_assets)
    yield {"type": "status", "text": "Looking at your data…"}
    extra = scope_note + timezone_note(timezone) + await project_context.gather_context(task, project_dir, project_id, existing_assets, scope) + await _prompt_facts(task, components, existing_assets, project_dir, project_id) + _skill_extra()
    if other:
        from . import program_planner

        prompt = build_prompt(task, existing_assets or [], history, overview, candidates, extra)
        async for ev in program_planner.events(other, prompt, components, project_dir, timeout=TIMEOUT_SECONDS):
            yield {"type": "plan", "plan": to_plan(ev, task, by_id, called)} if ev["type"] == "result" else ev
        return
    deadline = asyncio.get_event_loop().time() + TIMEOUT_SECONDS

    out: dict[str, Any] = {}
    for attempt in (1, 2):
        out = {}
        retry_note = "" if attempt == 1 else "\n\nIMPORTANT: your previous attempt ended without returning the structured result. Return it now with what you know, and put anything you could not check in `assumptions`."
        cmd = _command(claude, task + retry_note, existing_assets or [], history, model, stream=True, overview=overview, candidates=candidates, extra=extra)
        async for ev in _stream_run(cmd, cwd, deadline, out):
            yield ev
        if _has_plan(out.get("result")):
            break
        if attempt == 1:
            yield {"type": "status", "text": "Claude Code stopped before finishing. Trying once more…"}

    result = out.get("result")
    if result is None:
        raise GenieError(f"Claude Code stopped without an answer. {out.get('stderr', '')}".strip())
    yield {"type": "plan", "plan": to_plan(result, task, by_id, "Claude Code")}


async def plan(
    task: str,
    existing_assets: list[dict[str, Any]] | None,
    project_dir: Path | None,
    *,
    history: list[dict[str, str]] | None = None,
    model: str | None = None,
    project_id: str | None = None,
    scope: str | None = None,
    timezone: str | None = None,
) -> GeniePlan:
    if _other_program(model):
        async for ev in plan_stream(task, existing_assets, project_dir, history=history, model=model, project_id=project_id, scope=scope, timezone=timezone):
            if ev["type"] == "plan":
                return ev["plan"]
        raise GenieError("The planner stopped without a plan. Try again.")
    claude = find_claude_cli()
    if not claude:
        raise GenieError("Claude Code isn't installed. Install it from https://claude.com/claude-code, or choose another model.")

    manifest_for_prompt = await genie_service.fetch_manifest()
    comps_for_prompt = [c for c in manifest_for_prompt.get("components", []) if c.get("id")]
    comps_for_prompt, scope_note = scoped_pool(comps_for_prompt, scope)
    cmd = _command(
        claude, task, existing_assets or [], history, model, stream=False,
        overview=project_overview(project_dir), candidates=candidate_lines(task, comps_for_prompt, existing=existing_assets),
        extra=scope_note + timezone_note(timezone) + await project_context.gather_context(task, project_dir, project_id, existing_assets, scope) + await _prompt_facts(task, comps_for_prompt, existing_assets, project_dir, project_id) + _skill_extra(),
    )
    cwd = str(project_dir) if project_dir and project_dir.is_dir() else tempfile.gettempdir()
    argv, prompt = _prompt_to_stdin(cmd)
    proc = await asyncio.create_subprocess_exec(
        *argv, cwd=cwd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, stdin=asyncio.subprocess.PIPE,
        env=sign_in_env(planner_env()),
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(prompt), timeout=TIMEOUT_SECONDS)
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
