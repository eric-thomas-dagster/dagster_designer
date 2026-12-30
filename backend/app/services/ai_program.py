"""The AI program Designer's own AI uses instead of an API key: Claude Code, Codex or Mistral Vibe. One saved choice.

Claude Code keeps its own modules (claude_code_planner, claude_code_llm). This starts the other two and returns what they say in the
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
OTHERS = ("codex", "vibe")
# These would change what Vibe may do in a run of ours.
_VIBE_ENV = ("VIBE_ENABLED_TOOLS", "VIBE_DISABLED_TOOLS", "VIBE_DEFAULT_AGENT", "VIBE_DEFAULT_APPROVAL_POLICY", "VIBE_CWD", "VIBE_SESSION")
_LINE_LIMIT = 16 * 1024 * 1024  # one line can hold a whole answer


def chosen() -> str | None:
    """"claude", "codex", "vibe", or None when the person chose none. Claude Code's older switch still counts."""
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
    """Codex or Vibe, when that is what the person chose to work on files with. Otherwise Claude Code does, as it always did."""
    program = chosen()
    return program if program in OTHERS else None


def cannot_work(program: str) -> str | None:
    """Why it can't start, in words for the person."""
    if not ai_apps.find(program):
        return f"{name(program)} isn't on this computer. Get it from {ai_apps.APPS[program]['get']}, or choose another AI in Settings."
    if signed_in(program) is False:
        return f"{name(program)} isn't signed in on this computer. Sign in under Settings, or choose another AI there."
    return None


def preferred() -> bool:
    """One is chosen, here and not known to be signed out, so it answers before any API key does."""
    program = chosen()
    if program == "claude":
        return claude_code_planner.preferred()
    return available() and signed_in(program) is not False


# --- signing in ---

_SIGNED_IN: dict[str, tuple[float, bool | None]] = {}
_SIGNED_IN_TTL = 60.0


def signed_in(program: str, refresh: bool = False) -> bool | None:
    """None when it can't be told: Vibe may keep its sign-in in the computer's keychain, and only a real question shows it."""
    known = _SIGNED_IN.get(program)
    if known and not refresh and time.monotonic() - known[0] < _SIGNED_IN_TTL:
        return known[1]
    answer = _codex_signed_in() if program == "codex" else _vibe_signed_in()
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


_signing_in: Any = None


def start_sign_in(program: str) -> None:
    """Open the program's own sign-in page in the browser. It keeps the sign-in itself: Designer never sees it."""
    global _signing_in
    if program != "codex":
        raise GenieError(f"{name(program)} signs in from a terminal. Run `vibe --setup` there.")
    argv = command(program)
    if _signing_in and _signing_in.poll() is None:  # a page still waiting from an earlier click
        _signing_in.kill()
    _signing_in = subprocess.Popen([*argv, "login"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def status(refresh: bool = False) -> list[dict[str, Any]]:
    """Codex and Vibe for Settings. Claude Code has its own fields there."""
    out = []
    for program in OTHERS:
        found = bool(ai_apps.find(program))
        out.append({"id": program, "name": name(program), "found": found, "get": ai_apps.APPS[program]["get"], "on": chosen() == program,
                    "signed_in": signed_in(program, refresh) if found else None})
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
    # A key saved in Designer is for Designer's own calls. Signed in to Codex means the person's ChatGPT plan.
    return {k: v for k, v in env.items() if k.upper() != "OPENAI_API_KEY"}


def _codex_answer(model: str | None) -> list[str]:
    argv = [*command("codex"), "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "--web-search", "disabled",
            "-c", 'approval_policy="never"', "--ignore-user-config", "--ignore-rules", "--disable", "shell_tool", "--disable", "unified_exec"]
    if os.name == "nt":
        argv += ["-c", 'windows.sandbox="unelevated"']  # the other kind waits for an administrator
    return [*argv, *(["--model", model] if model else []), "-"]


def _vibe_answer(model: str | None, folder: str) -> list[str]:
    # Without a name after --enabled-tools every tool would be allowed.
    return [*command("vibe"), "-p", "--output", "streaming", "--output-dir", folder, "--auto-approve", "--enabled-tools", "nothing_at_all", *(["--model", model] if model else [])]


def read_event(program: str, event: dict[str, Any], seen: dict[str, Any]) -> None:
    """Take in one line of what the program prints."""
    kind = event.get("type")
    if program == "vibe":
        if kind == "message" and event.get("role") == "assistant" and (event.get("outcome") or {}).get("type") != "discarded":
            text = "\n\n".join(str(c.get("text") or "") for c in event.get("content") or [] if isinstance(c, dict) and c.get("type") == "text")
            if text.strip():
                seen["result"] = text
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


def _read_vibe_report(folder: str, seen: dict[str, Any]) -> None:
    try:
        said = json.loads((Path(folder) / "export.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    used = said.get("usage") or {}
    seen["usage"] = {"input_tokens": int(used.get("input_tokens") or 0), "output_tokens": int(used.get("output_tokens") or 0)}
    seen["ended"] = said.get("outcome") == "finished"
    if not seen["ended"]:
        seen["problem"] = (said.get("error") or {}).get("message") or f"it stopped early ({said.get('outcome')})"


def _plain(problem: str) -> str:
    """Codex passes on the service's own answer as JSON."""
    try:
        said = json.loads(problem)
        return str((said.get("error") or {}).get("message") or problem)
    except (ValueError, AttributeError):
        return problem


async def _ask(program: str, prompt: str, *, system: str, model: str | None, timeout: float) -> dict[str, Any]:
    """One question, answered without tools in an empty folder."""
    seen: dict[str, Any] = {}
    with tempfile.TemporaryDirectory(prefix="designer_ai_", ignore_cleanup_errors=True) as folder:
        work, report = Path(folder) / "work", Path(folder) / "report"
        work.mkdir()
        report.mkdir()
        argv = _codex_answer(model) if program == "codex" else _vibe_answer(model, str(report))
        said = f"{system}\n\n---\n\n{prompt}" if system else prompt
        proc = await asyncio.create_subprocess_exec(
            *argv, cwd=str(work), env=_environment(program), limit=_LINE_LIMIT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(said.encode("utf-8")), timeout=timeout)
        except asyncio.TimeoutError:
            raise GenieError(f"{name(program)} took too long to answer. Try again, or choose another AI in Settings.")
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
            _read_vibe_report(str(report), seen)
    trouble = stderr.decode("utf-8", "replace").strip()
    if seen.get("result") and not seen.get("problem") and (seen.get("ended") or proc.returncode == 0):
        _SIGNED_IN[program] = (time.monotonic(), True)
        return seen
    problem = _plain(str(seen.get("problem") or seen.get("last_error") or trouble[-300:] or "it didn't say why"))
    if "MISTRAL_API_KEY" in problem or "MISTRAL_API_KEY" in trouble or "401" in problem or "not logged in" in problem.lower():
        _SIGNED_IN[program] = (time.monotonic(), False)
        raise GenieError(f"{name(program)} isn't signed in on this computer. Sign in under Settings, or choose another AI there.")
    raise GenieError(f"{name(program)} couldn't answer: {problem[:300]}")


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
    for _ in range(2):
        again = f"\n\nYour last reply couldn't be used: {wrong}. Reply again with only the JSON object." if wrong else ""
        data = await _ask(program, prompt + how + again, system=system, model=model, timeout=max(ends - time.monotonic(), 1.0))
        found = _first_object(data["result"])
        wrong = mismatch(found, schema) if found is not None else "it wasn't a JSON object"
        if not wrong:
            return {**data, "structured_output": found}
    raise GenieError(f"{name(program)} didn't return a usable answer. Try again.")
