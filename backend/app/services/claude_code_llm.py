"""Claude Code as a plain model: one call in, text or a tool choice out. Used wherever Designer makes its own model call and the
person switched Claude Code on in Settings, or one of the others (see ai_program, which answers in the same shape). It then goes before any API key; a key answers when Claude Code can't (its plan's limit).

Each call is `claude -p` with every tool disabled (it only thinks), so it takes a couple of seconds and needs nothing from the
project. The tool-calling variant asks for a structured answer ({calls | reply}) and returns it in the Anthropic Messages shape,
so existing tool loops can use it unchanged.
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import uuid
from typing import Any

from . import ai_program, claude_code_planner
from .genie_service import GenieError

TIMEOUT_SECONDS = 180.0
MODEL_ENV = "DESIGNER_CLAUDE_CODE_MODEL"  # optional alias for `--model` (e.g. "sonnet"); default is Claude Code's own

NOT_AVAILABLE = (
    "No AI provider is configured. Add an API key or a local model in Settings, or turn on Claude Code "
    "or another AI program there (they need no key)."
)


def available() -> bool:
    """An AI program is installed and the person turned it on."""
    return ai_program.available()


def preferred() -> bool:
    return ai_program.preferred()


def _render(content: Any) -> str:
    """One Anthropic-style message body (a string, or a list of text / tool_use / tool_result blocks) as plain text."""
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for b in content or []:
        if not isinstance(b, dict):
            continue
        t = b.get("type")
        if t == "text":
            parts.append(b.get("text", ""))
        elif t == "tool_use":
            parts.append(f"[you called {b.get('name')} with {json.dumps(b.get('input') or {})}]")
        elif t == "tool_result":
            inner = b.get("content")
            parts.append(f"[tool result: {_render(inner) if not isinstance(inner, str) else inner}]")
    return "\n".join(p for p in parts if p)


def transcript(messages: list[dict[str, Any]]) -> str:
    """The conversation so far, ending with what to answer. A single user message is passed through as it is."""
    msgs = [m for m in messages if m.get("role") in ("user", "assistant") and m.get("content")]
    if len(msgs) == 1 and msgs[0]["role"] == "user":
        return _render(msgs[0]["content"])
    lines = [f"{'User' if m['role'] == 'user' else 'Assistant'}: {_render(m['content'])}" for m in msgs]
    return "Conversation so far:\n\n" + "\n\n".join(lines) + "\n\nWrite the Assistant's next turn."


async def _run(prompt: str, *, system: str, schema: dict[str, Any] | None, model: str | None, timeout: float) -> dict[str, Any]:
    program = model if model in ai_program.OTHERS else ai_program.chosen()
    if program in ai_program.OTHERS:
        return await ai_program.answer(program, prompt, system=system, schema=schema, timeout=timeout)
    claude = claude_code_planner.find_claude_cli()
    if not claude:
        raise GenieError("Claude Code isn't installed. Install it from https://claude.com/claude-code, or add an API key in Settings.")
    cmd = [claude, "-p", prompt, "--output-format", "json", "--no-session-persistence", "--tools", ""]
    alias = model or os.getenv(MODEL_ENV, "").strip()
    if alias and alias != claude_code_planner.MODEL_ID:
        cmd[1:1] = ["--model", alias.split(":", 1)[1] if ":" in alias else alias]
    if system:
        cmd += ["--system-prompt", system]
    if schema:
        cmd += ["--json-schema", json.dumps(schema)]
    argv, said = claude_code_planner._prompt_to_stdin(cmd)
    proc = await asyncio.create_subprocess_exec(
        *argv, env=claude_code_planner.sign_in_env(), cwd=tempfile.gettempdir(), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, stdin=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(said), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        raise GenieError("Claude Code took too long to answer. Try again, or add an API key in Settings.")
    text = stdout.decode("utf-8", "replace").strip()
    if not text:
        raise GenieError(f"Claude Code produced no output. {stderr.decode('utf-8', 'replace')[:200]}".strip())
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        raise GenieError(f"Claude Code's answer wasn't readable: {text[:200]}")
    if isinstance(data, dict) and data.get("is_error"):
        raise GenieError(f"Claude Code reported an error: {str(data.get('result') or '')[:300]}")
    return data if isinstance(data, dict) else {"result": data}


async def complete(system: str, messages: list[dict[str, Any]], *, model: str | None = None, timeout: float = TIMEOUT_SECONDS) -> str:
    """A text reply to the conversation."""
    data = await _run(transcript(messages), system=system, schema=None, model=model, timeout=timeout)
    return str(data.get("result") or "")


def _tool_schema(tool_names: list[str], force: bool) -> dict[str, Any]:
    props: dict[str, Any] = {
        "calls": {
            "type": "array",
            "description": "Tools to call now (empty when you are answering instead).",
            "items": {
                "type": "object",
                "properties": {"tool": {"type": "string", "enum": tool_names}, "input": {"type": "object"}},
                "required": ["tool", "input"],
            },
        },
    }
    required = ["calls"]
    if not force:
        props["reply"] = {"type": "string", "description": "Your answer to the person, when no tool call is needed."}
        required.append("reply")
    return {"type": "object", "properties": props, "required": required}


def _tools_prompt(tools: list[dict[str, Any]], force: bool, program: str | None = None) -> str:
    listing = "\n".join(
        f"- {t['name']}: {t.get('description', '')}\n  input schema: {json.dumps(t.get('input_schema') or {})}" for t in tools
    )
    how = "You must call at least one tool." if force else "Call tools when you need them; otherwise put your answer in `reply` and leave `calls` empty."
    if program == "vibe":  # it takes "call a tool" for its own functions, which are switched off
        how = "Ask for at least one." if force else "Ask when you need it; otherwise put your answer in `reply` and leave `calls` empty."
        return (f"\n\nWhat the app can do for you. {how} Put each one in `calls` of your JSON reply, with its name as `tool` and an `input` that follows its input schema. "
                f"Every reply takes time, so ask for all you can already foresee in one reply: every file you want to read, every change you want to make.\n{listing}")
    return f"\n\nYou can call these tools. {how} Tool inputs must follow the input schema.\n{listing}"


async def done(talk: dict[str, Any]) -> None:
    if talk:
        from . import agy_session

        await agy_session.done(talk)


async def messages_response(body: dict[str, Any], *, model: str | None = None, timeout: float = TIMEOUT_SECONDS) -> dict[str, Any]:
    """Answer an Anthropic Messages request (`system`, `messages`, optional `tools`) and return the Messages response shape:
    {"content": [text | tool_use blocks], "stop_reason": ...}. A loop that asks again passes the same `talk` (an empty dict at first) each time
    and calls `done(talk)` at the end: Antigravity stays in one conversation for it. The others don't use it."""
    system = body.get("system") or ""
    if isinstance(system, list):
        system = "\n".join(b.get("text", "") for b in system if isinstance(b, dict))
    tools = body.get("tools") or []
    messages = body.get("messages") or []
    if not tools:
        return {"content": [{"type": "text", "text": await complete(system, messages, model=model, timeout=timeout)}], "stop_reason": "end_turn"}

    force = bool(body.get("tool_choice")) and (body["tool_choice"] if isinstance(body["tool_choice"], str) else body["tool_choice"].get("type")) in ("required", "any", "tool")
    names = [t["name"] for t in tools]
    if (model if model in ai_program.OTHERS else ai_program.chosen()) == "agy":
        from . import agy_session  # lazy: it needs this module's neighbours

        last = messages[-1]["content"] if messages else ""
        results = [b for b in last if b.get("type") == "tool_result"] if isinstance(last, list) else []
        how = "Work by calling your tools. Text alone does nothing." if force else "Call your tools when you need them; otherwise answer in plain text."
        return await agy_session.respond(f"{system}\n\n{how}\n\n---\n\n{transcript(messages)}", tools, results, body.get("talk"), timeout=timeout)
    data = await _run(transcript(messages), system=system + _tools_prompt(tools, force, model if model in ai_program.OTHERS else ai_program.chosen()), schema=_tool_schema(names, force), model=model, timeout=timeout)
    out = data.get("structured_output")
    if not isinstance(out, dict):
        raise GenieError(f"{ai_program.name(model if model in ai_program.OTHERS else None)} didn't return a usable answer. Try again.")
    blocks: list[dict[str, Any]] = []
    reply = (out.get("reply") or "").strip()
    if reply:
        blocks.append({"type": "text", "text": reply})
    for c in out.get("calls") or []:
        if isinstance(c, dict) and c.get("tool") in names:
            blocks.append({"type": "tool_use", "id": f"cc_{uuid.uuid4().hex[:12]}", "name": c["tool"], "input": c.get("input") or {}})
    has_call = any(b["type"] == "tool_use" for b in blocks)
    return {"content": blocks, "stop_reason": "tool_use" if has_call else "end_turn", "usage": data.get("usage") or {}}
