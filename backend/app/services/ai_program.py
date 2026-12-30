"""The AI program Designer's own AI uses instead of an API key: Claude Code, Codex, Mistral Vibe, OpenCode, Google's Antigravity or Pi. One saved choice.

Claude Code keeps its own modules (claude_code_planner, claude_code_llm). This starts the others and returns what they say in the
shape `claude -p --output-format json` has ({"result", "structured_output", "usage"}), so the code that reads it stays as it is."""

import asyncio
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from . import ai_apps, claude_code_planner
from .genie_service import GenieError

CHOICE = "DESIGNER_AI_PROGRAM"
OTHERS = ("codex", "vibe", "opencode", "agy", "pi")
# These would change what Vibe may do in a run of ours.
_VIBE_ENV = ("VIBE_ENABLED_TOOLS", "VIBE_DISABLED_TOOLS", "VIBE_DEFAULT_AGENT", "VIBE_DEFAULT_APPROVAL_POLICY", "VIBE_CWD", "VIBE_SESSION")
# And these what OpenCode may do.
_OPENCODE_ENV = ("OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION")
_LINE_LIMIT = 16 * 1024 * 1024  # one line can hold a whole answer


def chosen() -> str | None:
    """The program's id, or None when the person chose none. Claude Code's older switch still counts."""
    if claude_code_planner.enabled():
        return "claude"
    program = os.getenv(CHOICE, "").strip().lower()
    return program if program in OTHERS else None


def settings_for(program: str | None) -> dict[str, str]:
    """What to save for this choice. Claude Code's switch goes off with it, so there is only ever one."""
    return {CHOICE: program or "", claude_code_planner.ENV_FLAG: "1" if program == "claude" else "0"}


def name(program: str | None = None) -> str:
    return ai_apps.APPS[program or chosen() or "claude"]["name"]


def available() -> bool:
    """One is chosen and on this computer."""
    program = chosen()
    if program == "claude":
        return bool(claude_code_planner.find_claude_cli())
    return bool(program and ai_apps.find(program))


def worker() -> str | None:
    """The program the person chose to work on files with, when it isn't Claude Code. Otherwise Claude Code does, as it always did."""
    program = chosen()
    return program if program in OTHERS else None


def cannot_work(program: str) -> str | None:
    """Why it can't start, in words for the person."""
    if not ai_apps.find(program):
        return f"{name(program)} isn't on this computer. Get it from {ai_apps.APPS[program]['get']}, or choose another AI in Settings."
    if signed_in(program) is False:
        return _not_ready(program)
    return None


def _not_ready(program: str) -> str:
    if only_free(program):
        return (f"You're signed in to {name(program)}, but only with its free models. Designer doesn't use those, because some train on what they are sent. "
                "Connect a provider to it under Settings, or choose another AI there.")
    return f"{name(program)} isn't signed in on this computer. Sign in under Settings, or choose another AI there."


def preferred() -> bool:
    """One is chosen, here and not known to be signed out, so it answers before any API key does."""
    program = chosen()
    if program == "claude":
        return claude_code_planner.preferred()
    return available() and signed_in(program) is not False


# --- signing in ---

_SIGNED_IN: dict[str, tuple[float, bool | None]] = {}
_SIGNED_IN_TTL = 60.0
_ONLY_FREE: set[str] = set()  # signed in, but without a model Designer may use


def signed_in(program: str, refresh: bool = False) -> bool | None:
    """None when it can't be told: Vibe may keep its sign-in in the computer's keychain, and only a real question shows it."""
    known = _SIGNED_IN.get(program)
    if known and not refresh and time.monotonic() - known[0] < _SIGNED_IN_TTL:
        return known[1]
    answer = {"codex": _codex_signed_in, "vibe": _vibe_signed_in, "opencode": _opencode_signed_in, "agy": _agy_signed_in, "pi": _pi_signed_in}[program]()
    _SIGNED_IN[program] = (time.monotonic(), answer)
    return answer


def _codex_signed_in() -> bool | None:
    if os.getenv("CODEX_API_KEY"):
        return True
    try:
        out = subprocess.run([*command("codex"), "login", "status"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10,
                             stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (GenieError, OSError, subprocess.SubprocessError):
        return None
    said = (out.stdout + out.stderr).lower()
    return False if "not logged in" in said else True if "logged in" in said else None


def _vibe_signed_in() -> bool | None:
    if os.getenv("MISTRAL_API_KEY"):
        return True
    try:
        kept = (Path(os.environ.get("VIBE_HOME") or Path.home() / ".vibe") / ".env").read_text(encoding="utf-8-sig")
    except (OSError, ValueError):
        return None
    return True if any(line.strip().startswith("MISTRAL_API_KEY=") for line in kept.splitlines()) else None


def _agy_signed_in() -> bool | None:
    try:
        out = subprocess.run([*command("agy"), "login", "--status"], capture_output=True, timeout=15, stdin=subprocess.DEVNULL, cwd=tempfile.gettempdir(),
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (GenieError, OSError, subprocess.SubprocessError):
        return None
    return {0: True, 1: False}.get(out.returncode)


def _pi_signed_in() -> bool | None:
    """It lists the models it can use: a line of headings and one for each, or a sentence when there are none."""
    try:
        out = subprocess.run([*command("pi"), *_PI_OFF, "--list-models"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15,
                             stdin=subprocess.DEVNULL, env=_environment("pi"), cwd=tempfile.gettempdir(), creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (GenieError, OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    return out.stdout.lstrip().startswith("provider ")


def _opencode_signed_in() -> bool | None:
    """It has a model to use: from a sign-in, a key, or a model server the person set up in it. `auth list` leaves out the last."""
    try:
        # Without --standalone it would leave a server of its own running.
        out = subprocess.run([*command("opencode"), "models", "--standalone"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20,
                             stdin=subprocess.DEVNULL, env=_environment("opencode"), cwd=tempfile.gettempdir(), creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (GenieError, OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    ready = bool(out.stdout.strip())
    (_ONLY_FREE.discard if ready or not _opencode_has_account() else _ONLY_FREE.add)("opencode")
    return ready


def _opencode_has_account() -> bool:
    try:
        out = subprocess.run([*command("opencode"), "auth", "list", "--standalone", "--format", "json"], capture_output=True, text=True, encoding="utf-8", errors="replace",
                             timeout=20, stdin=subprocess.DEVNULL, env=_environment("opencode"), cwd=tempfile.gettempdir(), creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return bool(json.loads(out.stdout))
    except (GenieError, OSError, ValueError, subprocess.SubprocessError):
        return False


def only_free(program: str) -> bool:
    """Signed in, but its account has only the free models, which Designer leaves off: some train on what they are sent."""
    return program in _ONLY_FREE


_SIGN_IN = {"vibe": "vibe --setup", "opencode": "opencode auth login", "pi": "pi"}  # in a terminal; Codex and Antigravity open a page themselves
_signing_in: Any = None


def start_sign_in(program: str) -> None:
    """Open the program's own sign-in page in the browser. It keeps the sign-in itself: Designer never sees it."""
    global _signing_in
    if program in _SIGN_IN:
        raise GenieError(f"{name(program)} signs in from a terminal. Run `{_SIGN_IN[program]}` there{', then type /login' if program == 'pi' else ''}.")
    argv = command(program)
    if _signing_in and _signing_in.poll() is None:  # a page still waiting from an earlier click
        _signing_in.kill()
    _signing_in = subprocess.Popen([*argv, "login"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def status(refresh: bool = False) -> list[dict[str, Any]]:
    """The programs other than Claude Code, for Settings. Claude Code has its own fields there."""
    out = []
    for program in OTHERS:
        found = bool(ai_apps.find(program))
        out.append({"id": program, "name": name(program), "found": found, "get": ai_apps.APPS[program]["get"], "on": chosen() == program,
                    "signed_in": signed_in(program, refresh) if found else None, "only_free": found and only_free(program)})
    return out


# --- asking ---

def command(program: str) -> list[str]:
    """How it is started here. npm's codex.cmd garbles quotes on Windows, so its script is started with Node instead."""
    found = ai_apps.find(program)
    if not found:
        raise GenieError(f"{name(program)} isn't on this computer. Get it from {ai_apps.APPS[program]['get']}, or choose another AI in Settings.")
    if program == "codex" and found.lower().endswith((".cmd", ".bat", ".ps1")):
        script, node = Path(found).parent / "node_modules" / "@openai" / "codex" / "bin" / "codex.js", shutil.which("node")
        if node and script.is_file():
            return [node, str(script)]
    return [found]


def _environment(program: str) -> dict[str, str]:
    env = dict(os.environ)
    if program == "vibe":
        return {**{k: v for k, v in env.items() if k.upper() not in _VIBE_ENV}, "VIBE_MCP_SERVERS": "[]"}
    if program == "agy":  # it takes a Gemini key only when the person told it to
        return env
    if program == "pi":
        # Keys saved in Designer are for Designer's own calls, and Anthropic doesn't let other programs use a Claude plan's sign-in.
        return {k: v for k, v in env.items() if k.upper() not in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN")}
    if program == "opencode":
        # Signed out it would answer with free models of its own, which the person never chose to send their project to.
        kept = {k: v for k, v in env.items() if k.upper() not in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", *_OPENCODE_ENV)}
        return {"OPENCODE_DISABLE_FREE_MODELS": "1", **kept, "OPENCODE_DISABLE_PROJECT_CONFIG": "1", "OPENCODE_DISABLE_CLAUDE_CODE": "1"}
    # A key saved in Designer is for Designer's own calls. Signed in to Codex means the person's ChatGPT plan.
    return {k: v for k, v in env.items() if k.upper() != "OPENAI_API_KEY"}


def _codex_answer(model: str | None) -> list[str]:
    argv = [*command("codex"), "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "--web-search", "disabled",
            "-c", 'approval_policy="never"', "--ignore-user-config", "--ignore-rules", "--disable", "shell_tool", "--disable", "unified_exec"]
    if os.name == "nt":
        argv += ["-c", 'windows.sandbox="unelevated"']  # the other kind waits for an administrator
    return [*argv, *(["--model", model] if model else []), "-"]


def _opencode_answer() -> list[str]:
    return [*command("opencode"), "run", "--standalone", "--format", "json", "--title", "Dagster Designer", "--archived", "--agent", _OPENCODE_AGENT]


# Pi never asks before it runs a tool, so all of them are off, and everything that could bring one along.
_PI_OFF = ("--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-approve", "--offline")


def _pi_answer(instructions: str) -> list[str]:
    # Some models think for minutes otherwise: Grok took 187 seconds for one step of a plan.
    return [*command("pi"), "--mode", "json", "--no-session", "--thinking", "low", *_PI_OFF, "--system-prompt", instructions]


_OPENCODE_AGENT = "dagster-designer-answers"


def _opencode_settings(instructions: str) -> str:
    """An agent without tools: they are refused, and its model isn't shown them. An agent's rules go after the person's own, so these win."""
    return json.dumps({"agents": {_OPENCODE_AGENT: {"mode": "primary", "system": instructions or "Answer the question.",
                                                    "permissions": [{"action": "*", "resource": "*", "effect": "deny"}]}}})


# Vibe always shows its model its own tools, also those that may not run, and some have the names of Designer's. Told nothing, the model calls
# them, is refused, and thinks again, up to twenty times a question.
_VIBE_RULE = ("You answer an app, in one reply of plain text. Your own functions (read_file, write_file, edit, bash, run_typescript, search_tool_functions and "
              "the rest) are switched off: using one is refused and ends the conversation. What the app can do for you is listed below by name. You ask for it by "
              "writing its name and input as JSON text in your reply, in the form described at the end. It isn't among your functions, so don't look for it there. Think briefly.")


def _vibe_answer(model: str | None, folder: str, instructions: str, thinking: str | None = "low", turns: int = 6) -> list[str]:
    # Without a name after --enabled-tools every tool would be allowed. The instructions take the place of Vibe's own, which are about coding in a terminal.
    return [*command("vibe"), "-p", "--output", "streaming", "--output-dir", folder, "--system-prompt-file", instructions,
            "--auto-approve", "--enabled-tools", "nothing_at_all", "--max-turns", str(turns), *(["--model", model] if model else []), *(["--thinking", thinking] if thinking else [])]


# Vibe's own tools that are the same as one of Designer's, and what their fields are called there.
_VIBE_SAME = {"read_file": "read_file", "write_file": "write_file", "edit_file": "edit_file", "edit": "edit_file"}
_VIBE_FIELDS = {"filePath": "path", "file_path": "path", "path": "path", "content": "content", "oldString": "old", "old_string": "old",
                "newString": "new", "new_string": "new", "offset": "from_line"}


def _vibe_wanted(event: dict[str, Any]) -> dict[str, Any] | None:
    """What Vibe tried to do itself, and was refused, as a call of Designer's tool."""
    detail = event.get("detail") or {}
    called, given = str(detail.get("toolName") or "").rsplit(".", 1)[-1], detail.get("input")
    if not isinstance(given, dict):
        return None
    tool = _VIBE_SAME.get(called)
    if not tool:  # `answer` keeps only what was on offer
        return {"tool": called, "input": given}
    return {"tool": tool, "input": {_VIBE_FIELDS[k]: v for k, v in given.items() if k in _VIBE_FIELDS and v is not None}}


def read_event(program: str, event: dict[str, Any], seen: dict[str, Any]) -> None:
    """Take in one line of what the program prints."""
    kind = event.get("type")
    if program == "vibe":
        if kind == "effect" and (wanted := _vibe_wanted(event)):
            seen.setdefault("wanted", []).append(wanted)
        if kind == "message" and event.get("role") == "assistant" and (event.get("outcome") or {}).get("type") != "discarded":
            text = "\n\n".join(str(c.get("text") or "") for c in event.get("content") or [] if isinstance(c, dict) and c.get("type") == "text")
            if text.strip():
                seen["result"] = text
        return
    if program == "pi":
        said = event.get("message") or {}
        if kind == "message_end" and said.get("role") == "assistant":
            if said.get("stopReason") == "error":  # it may try again by itself
                seen["problem"] = str(said.get("errorMessage") or "it didn't say why")
                return
            seen.pop("problem", None)
            seen["result"] = "\n\n".join(str(c.get("text") or "") for c in said.get("content") or [] if c.get("type") == "text")
            used = said.get("usage") or {}
            seen["usage"] = {"input_tokens": int(used.get("input") or 0), "cache_read_input_tokens": int(used.get("cacheRead") or 0), "output_tokens": int(used.get("output") or 0)}
        elif kind == "agent_settled":
            seen["ended"] = True
        return
    if program == "opencode":
        part = event.get("part") or {}
        if kind == "step_start":  # what it said before trying a tool isn't the answer
            seen["result"] = ""
        elif kind == "text":
            seen["result"] = "\n\n".join(t for t in (seen.get("result"), str(part.get("text") or "")) if t)
        elif kind == "step_finish":
            used, before = part.get("tokens") or {}, seen.get("usage") or {}
            now = {"input_tokens": used.get("input"), "cache_read_input_tokens": (used.get("cache") or {}).get("read"),
                   "output_tokens": int(used.get("output") or 0) + int(used.get("reasoning") or 0)}
            seen["usage"] = {k: before.get(k, 0) + int(v or 0) for k, v in now.items()}
        elif kind == "error":
            seen["problem"] = str((event.get("error") or {}).get("message") or event.get("error"))
        return
    item = event.get("item") or {}
    if kind == "turn.completed":
        used = event.get("usage") or {}
        cached = int(used.get("cached_input_tokens") or 0)
        seen["usage"] = {"input_tokens": max(int(used.get("input_tokens") or 0) - cached, 0), "cache_read_input_tokens": cached, "output_tokens": int(used.get("output_tokens") or 0)}
        seen["ended"] = True
    elif kind == "turn.failed":
        seen["problem"] = str((event.get("error") or {}).get("message") or event.get("error"))
    elif kind == "error":  # also said of a hiccup it gets over by itself
        seen["last_error"] = str(event.get("message"))
    elif kind == "item.completed" and item.get("type") == "agent_message":
        seen["result"] = str(item.get("text") or "")


def _read_vibe_report(folder: str, seen: dict[str, Any], one_turn: bool) -> None:
    try:
        said = json.loads((Path(folder) / "export.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    used = said.get("usage") or {}
    seen["usage"] = {"input_tokens": int(used.get("input_tokens") or 0), "output_tokens": int(used.get("output_tokens") or 0)}
    seen["ended"] = said.get("outcome") == "finished"
    if said.get("outcome") == "turn_limit" and one_turn:  # what it said or wanted by then is its answer
        seen["ended"] = True
        seen.setdefault("result", "")
    if not seen["ended"]:
        seen["problem"] = (said.get("error") or {}).get("message") or f"it stopped early ({said.get('outcome')})"


def _plain(problem: str) -> str:
    """Codex and Pi pass on the service's own answer as JSON, Pi with another one inside."""
    try:
        said = json.loads(problem)
        inner = str((said.get("error") or {}).get("message") or "")
        return _plain(inner) if inner else problem
    except (ValueError, AttributeError):
        return problem


_SIGNED_OUT = ("mistral_api_key", "401", "not logged in", "not signed in", "authentication required", "no model is available", "api key not valid", "no api key found")


def trouble(program: str, problem: str, signed_out: bool = False) -> GenieError:
    """What went wrong, in words for the person. Remembers it when only the sign-in is missing."""
    if signed_out or any(s in problem.lower() for s in _SIGNED_OUT):
        _SIGNED_IN[program] = (time.monotonic(), False)
        return GenieError(_not_ready(program))
    return GenieError(f"{name(program)} couldn't answer: {problem[:300]}")


class TooSlow(GenieError):
    """No answer in time. Asked again, it often comes."""


async def _ask(program: str, prompt: str, *, system: str, model: str | None, timeout: float, thinking: str | None = "low",
               turns: int = 6) -> dict[str, Any]:
    """One question, answered without tools in an empty folder. `thinking` is Vibe's: its small model thinks for minutes on "high", its default."""
    if program == "agy":
        from . import agy_session  # lazy: it imports this module

        said = await agy_session.respond(f"{system}\n\n---\n\n{prompt}" if system else prompt, [], [], None, timeout=timeout)
        return {"result": "\n".join(b["text"] for b in said["content"]), "usage": said["usage"]}
    seen: dict[str, Any] = {}
    ends = time.monotonic() + timeout
    with tempfile.TemporaryDirectory(prefix="designer_ai_", ignore_cleanup_errors=True) as folder:
        work, report = Path(folder) / "work", Path(folder) / "report"
        work.mkdir()
        report.mkdir()
        env = _environment(program)
        if program == "vibe":
            instructions = Path(folder) / "instructions.md"
            instructions.write_text(f"{_VIBE_RULE}\n\n{system}".strip(), encoding="utf-8")
            argv, said = _vibe_answer(model, str(report), str(instructions), thinking, turns), prompt
        elif program == "pi":
            instructions = Path(folder) / "instructions.md"
            instructions.write_text(system or "Answer the question.", encoding="utf-8")
            argv, said = _pi_answer(str(instructions)), prompt
        elif program == "opencode":
            argv, said = _opencode_answer(), prompt
            env["OPENCODE_CONFIG_CONTENT"] = _opencode_settings(system)
        else:
            argv, said = _codex_answer(model), f"{system}\n\n---\n\n{prompt}" if system else prompt
        proc = await asyncio.create_subprocess_exec(
            *argv, cwd=str(work), env=env, limit=_LINE_LIMIT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(said.encode("utf-8")), timeout=timeout)
        except asyncio.TimeoutError:
            raise TooSlow(f"{name(program)} took too long to answer. Try again, or choose another AI in Settings.")
        finally:
            if proc.returncode is None:  # also when the person closed the page
                proc.kill()
                await proc.wait()
        for line in stdout.decode("utf-8", "replace").splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                read_event(program, event, seen)
        if program == "vibe":
            _read_vibe_report(str(report), seen, turns == 1)
    complaint = stderr.decode("utf-8", "replace").strip()
    if (seen.get("result") or (turns == 1 and seen.get("ended"))) and not seen.get("problem") and (seen.get("ended") or proc.returncode == 0):
        _SIGNED_IN[program] = (time.monotonic(), True)
        return seen
    problem = _plain(str(seen.get("problem") or seen.get("last_error") or complaint[-300:] or "it didn't say why"))
    if program == "vibe" and thinking and ("reasoning_effort" in problem or "thinking" in problem.lower()):
        # Not every model knows the level: then as the person has it set up.
        return await _ask(program, prompt, system=system, model=model, timeout=max(ends - time.monotonic(), 1.0), thinking=None, turns=turns)
    # Pi says it first, and then where to read more, at length.
    raise trouble(program, problem, "MISTRAL_API_KEY" in complaint or "No API key found" in complaint)


def _first_object(text: str) -> dict[str, Any] | None:
    """The first JSON object in a reply, also when it stands in a code block or after a sentence."""
    at = text.find("{")
    while at >= 0:
        try:
            value, _ = json.JSONDecoder().raw_decode(text[at:])
            if isinstance(value, dict):
                return value
        except ValueError:
            pass
        at = text.find("{", at + 1)
    return None


_KINDS = {"object": dict, "array": list, "string": str, "boolean": bool, "integer": int, "number": (int, float), "null": type(None)}


def mismatch(value: Any, schema: dict[str, Any], where: str = "the answer") -> str | None:
    """What is wrong with an answer, or None. Covers what Designer's own schemas use."""
    kinds = schema.get("type")
    kinds = [kinds] if isinstance(kinds, str) else kinds or []
    if kinds and not any(isinstance(value, _KINDS[k]) and (k in ("boolean",) or not isinstance(value, bool)) for k in kinds):
        return f"{where} must be {' or '.join(kinds)}"
    if "enum" in schema and value not in schema["enum"]:
        return f"{where} must be one of {schema['enum']}"
    if isinstance(value, dict):
        for key in schema.get("required") or []:
            if key not in value:
                return f"{where} lacks `{key}`"
        for key, part in (schema.get("properties") or {}).items():
            if key in value and (wrong := mismatch(value[key], part, f"`{key}`")):
                return wrong
    if isinstance(value, list) and schema.get("items"):
        return next((wrong for v in value if (wrong := mismatch(v, schema["items"], f"an item of {where}"))), None)
    return None


async def answer(program: str, prompt: str, *, system: str = "", schema: dict[str, Any] | None = None, model: str | None = None, timeout: float = 180.0) -> dict[str, Any]:
    """An answer in the shape Claude Code gives. With a schema the reply is checked, and asked for once more if it doesn't fit: Codex's own
    schema option refuses free-form objects, and Vibe has none."""
    if not schema:
        return await _ask(program, prompt, system=system, model=model, timeout=timeout)
    ends = time.monotonic() + timeout
    how = f"\n\nReply with ONE JSON object and nothing else. It must follow this JSON schema:\n{json.dumps(schema)}"
    wrong = None
    try:
        offered = set(schema["properties"]["calls"]["items"]["properties"]["tool"]["enum"])
    except (KeyError, TypeError):
        offered = set()
    for again in (False, True):
        told = f"\n\nYour last reply couldn't be used: {wrong}. Reply again with only the JSON object." if wrong else ""
        data = await _ask(program, prompt + how + told, system=system, model=model, timeout=max(ends - time.monotonic(), 1.0), turns=1 if offered and not again else 6)
        found = _first_object(data.get("result") or "")
        wanted = [w for w in data.get("wanted") or [] if w["tool"] in offered]
        if wanted and (found is None or mismatch(found, schema)):
            found = {"calls": wanted, "reply": ""}
        wrong = mismatch(found, schema) if found is not None else "it wasn't a JSON object"
        if not wrong:
            return {**data, "structured_output": found}
    raise GenieError(f"{name(program)} didn't return a usable answer. Try again.")
