"""Planning with Codex, Mistral Vibe or OpenCode. They work without tools of their own: Codex's sandbox keeps the component lookups off the network,
and Vibe gets no shell. So they ask Designer for what they miss, by the same tool calls every other model uses here, and end with the plan."""

import json
import time
from pathlib import Path
from typing import Any

from . import ai_program, claude_code_llm, genie_scout, planner_prompt_facts
from .claude_code_planner import _SKIP_DIRS, PLAN_SCHEMA, RULES, _parts_of_usage
from .genie_service import GenieError

MAX_TURNS = 6
_READABLE = {".yaml", ".yml", ".sql", ".py", ".toml", ".md", ".csv", ".json", ".txt"}
_FILE_CHARS = 12_000

_SEARCH = {"name": "search_components", "description": "Find components by capability, vendor or format, with a short keyword query. Returns id | name | category | validation | description.",
           "input_schema": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}}
_FIELDS = {"name": "component_fields", "description": "The real field names of components that are NOT in COMPONENT FIELDS.",
           "input_schema": {"type": "object", "properties": {"ids": {"type": "array", "items": {"type": "string"}}}, "required": ["ids"]}}
_READ = {"name": "read_file", "description": "One file of the project, by its path in the project overview.",
         "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}
_PLAN = {"name": "return_plan", "description": "The finished plan. Call this once, alone, as the last thing you do.", "input_schema": PLAN_SCHEMA}

_HOW = """You are PLANNING additions or edits to a Dagster project. You change nothing yourself: Designer adds what you plan once the person approves it.

The request message has a project overview, likely components, COMPONENT FIELDS (real schemas) and CURRENT SETTINGS (what existing steps are set to). When they cover the request, call return_plan right away. The person is waiting: look up only what is missing, and ask for all of it in one reply.

How to plan:"""


def rules() -> str:
    """Claude Code's rules, without the part about its commands."""
    return _HOW + RULES.split("How to plan:", 1)[1]


def read_file(project_dir: Path | None, path: str) -> str:
    """A text file of this project only. Hidden ones, such as .env with its keys, are not given."""
    if not project_dir:
        return "There is no project folder."
    root = project_dir.resolve()
    file = (root / path).resolve()
    if not file.is_relative_to(root) or any(p.startswith(".") or p in _SKIP_DIRS for p in file.relative_to(root).parts) or file.suffix.lower() not in _READABLE:
        return "That file can't be read."
    try:
        with file.open(encoding="utf-8", errors="replace") as f:
            text = f.read(_FILE_CHARS + 1)
    except OSError:
        return "There is no such file."
    return text if len(text) <= _FILE_CHARS else text[:_FILE_CHARS] + "\n(cut off here)"


async def _look_up(name: str, args: dict[str, Any], components: list[dict[str, Any]], project_dir: Path | None) -> tuple[str, str]:
    """(what to show meanwhile, what it found)"""
    if name == "search_components":
        query = str(args.get("query") or "")
        return f"Searching components for “{query}”", "\n".join(genie_scout.result_line(c) for c in genie_scout.search_components(components, query)) or "No matches."
    if name == "component_fields":
        by_id = {c["id"]: c for c in components}
        ids = [i for i in args.get("ids") or [] if isinstance(i, str) and i in by_id][:8]
        found = await planner_prompt_facts.load_schemas(ids, by_id, project_dir) if ids else {}
        return f"Checking the fields of {', '.join(ids) or 'a component'}", planner_prompt_facts.render_schemas(found) or "No such component. Search for it first."
    path = str(args.get("path") or "")
    return f"Reading {Path(path).name or 'a file'}", read_file(project_dir, path)


async def events(program: str, prompt: str, components: list[dict[str, Any]], project_dir: Path | None, *, timeout: float):
    """{"type": "status", "text"} while it works, then one {"type": "result", ...} in the shape Claude Code's last event has."""
    ends, usage = time.monotonic() + timeout, {}
    messages: list[dict[str, Any]] = [{"role": "user", "content": prompt}]
    talk: dict[str, Any] = {}
    turns = MAX_TURNS * 4 if program == "agy" else MAX_TURNS  # it looks things up one at a time, in one conversation
    try:
        for turn in range(turns):
            left = ends - time.monotonic()
            if left <= 0:
                break
            yield {"type": "status", "text": f"{ai_program.name(program)} is working on the plan…"}
            tools = [_PLAN] if turn == turns - 1 else [_SEARCH, _FIELDS, _READ, _PLAN]
            said = await claude_code_llm.messages_response({"system": rules(), "messages": messages, "tools": tools, "tool_choice": {"type": "any"}, "talk": talk}, model=program, timeout=left)
            for key, count in _parts_of_usage(said.get("usage")).items():
                usage[key] = usage.get(key, 0) + count
            calls = [b for b in said["content"] if b["type"] == "tool_use"]
            results = []
            for call in calls:
                if call["name"] == "return_plan":
                    wrong = ai_program.mismatch(call["input"], PLAN_SCHEMA, "the plan")
                    if not wrong:
                        yield {"type": "status", "text": "Writing up the plan"}
                        yield {"type": "result", "structured_output": call["input"], "usage": usage}
                        return
                    found = f"The plan can't be used: {wrong}. Call return_plan again."
                else:
                    doing, found = await _look_up(call["name"], call["input"], components, project_dir)
                    yield {"type": "status", "text": doing}
                results.append({"type": "tool_result", "tool_use_id": call["id"], "content": found})
            messages += [{"role": "assistant", "content": said["content"] or json.dumps({"calls": []})},
                         {"role": "user", "content": results or "You called no tool. Look something up, or call return_plan."}]
    finally:
        await claude_code_llm.done(talk)
    raise GenieError(f"{ai_program.name(program)} didn't finish the plan. Try a narrower request, or choose another model.")
