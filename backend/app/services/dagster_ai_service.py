"""Routes "Ask Dagster AI" to the best thing actually available, instead
of the third-party `<scout-copilot>` widget (an external SaaS embed,
unrelated to the user's own Claude/OpenAI setup, and the thing users
reported as flaky).

Three tiers, cheapest-best first:
  1. Claude Code CLI installed, with the official `dagster-expert` skill
     (dagster-io/skills marketplace) -- shell out to it headlessly. Best
     answers: dg CLI awareness, 40+ tool integrations, maintained by
     Dagster Labs independently of this app.
  2. No CLI, but the user has an OpenAI/Anthropic key configured in
     Designer's own Settings (the same store genie_service.py uses) --
     fall back to a direct API call with a Dagster-focused system
     prompt. Not as capable as the real skill, but self-contained and
     far more reliable than an external widget.
  3. Neither -- caller shows a "set up AI" prompt.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any, AsyncIterator

import httpx

from .genie_service import _openai_modern_params
from . import llm_endpoints as _endpoints
from . import ai_apps, community_skill_service

CLAUDE_BIN_NAME = "claude"
DAGSTER_SKILLS_MARKETPLACE = "dagster-io/skills"
DAGSTER_EXPERT_PLUGIN = "dagster-expert@dagster"

FALLBACK_SYSTEM_PROMPT = (
    "You are a helpful expert on Dagster, the open-source data orchestration "
    "framework, and Dagster+, its managed cloud offering. Answer questions about "
    "software-defined assets, components, resources, schedules, sensors, "
    "partitions, the `dg` CLI, and Dagster+ deployment/CI-CD concepts. Be "
    "concise and concrete — prefer a short code snippet over a long "
    "explanation when one would help. If you're not sure of exact current API "
    "names, say so rather than inventing plausible-looking ones."
)

_skill_files_cache: dict[str, str] | None = None
_skill_files_loaded = False

# Total on-disk content is ~220KB / ~55K tokens across 173 files -- fits
# in a single request in *theory* (well under even gpt-4o's 128K context),
# but blowing the whole budget on system-prompt content isn't safe in
# practice: hit a real 429 from an org-level OpenAI rate limit of 30K
# tokens/minute on the very first live test, well below what the model's
# context window alone would suggest is fine. So this is relevance-
# filtered per question instead, mirroring genie_service.py's own
# _keyword_prefilter pattern for the same kind of problem (a big catalog,
# a specific task, pick what's actually relevant).
_REFERENCE_CHAR_BUDGET = 20_000  # ~5K tokens of reference content, leaves headroom under a 30K TPM cap


def _find_dagster_expert_skill_dir() -> "os.PathLike[str] | None":
    """Locate the dagster-expert skill's files on disk, if the user has
    it installed via Claude Code — regardless of whether we're routing
    through the CLI (Tier 1) or not, this content is just markdown and
    reusable as context for a direct API call too. Checked in the
    two places `claude plugin install` and the marketplace's own
    checkout actually put it; picks the highest version under `cache/`
    if more than one is present."""
    import glob as _glob
    from pathlib import Path as _Path

    cache_hits = sorted(_glob.glob(
        str(_Path.home() / ".claude/plugins/cache/*/dagster-expert/*/skills/dagster-expert/SKILL.md")
    ))
    if cache_hits:
        return _Path(cache_hits[-1]).parent

    marketplace_hits = _glob.glob(
        str(_Path.home() / ".claude/plugins/marketplaces/*/skills/dagster-expert/SKILL.md")
    )
    if marketplace_hits:
        return _Path(marketplace_hits[0]).parent
    return None


def _load_dagster_expert_files() -> dict[str, str] | None:
    """{relative_path: content} for SKILL.md + every reference doc.
    Loaded once and cached for the process lifetime -- the skill's
    on-disk content doesn't change mid-session."""
    global _skill_files_cache, _skill_files_loaded
    if _skill_files_loaded:
        return _skill_files_cache

    _skill_files_loaded = True
    skill_dir = _find_dagster_expert_skill_dir()
    if not skill_dir:
        return None

    from pathlib import Path as _Path
    skill_dir = _Path(skill_dir)
    files: dict[str, str] = {}
    skill_md = skill_dir / "SKILL.md"
    if skill_md.exists():
        files["SKILL.md"] = skill_md.read_text(errors="replace")
    for md_file in sorted((skill_dir / "references").rglob("*.md")):
        rel = str(md_file.relative_to(skill_dir))
        files[rel] = md_file.read_text(errors="replace")

    if not files:
        return None
    _skill_files_cache = files
    return _skill_files_cache


def _select_reference_context(question: str, budget_chars: int = _REFERENCE_CHAR_BUDGET) -> str | None:
    """Real dagster-expert content, filtered to what's relevant to this
    question rather than dumped in full (see _REFERENCE_CHAR_BUDGET's
    comment for why). SKILL.md's own core sections (everything before
    its generated reference index -- concepts, dg CLI basics) are always
    included since they're small and broadly useful; reference files are
    ranked by keyword overlap against the question and added greedily
    until the budget's spent, most relevant first.
    """
    files = _load_dagster_expert_files()
    if not files:
        return None

    skill_md = files.get("SKILL.md", "")
    core = skill_md.split("## Reference Index", 1)[0].strip()

    q_words = {w for w in re.findall(r"[a-z0-9]+", question.lower()) if len(w) > 2}

    scored: list[tuple[int, str]] = []
    for path, content in files.items():
        if path == "SKILL.md":
            continue
        haystack = f"{path} {content[:400]}".lower()
        h_words = set(re.findall(r"[a-z0-9]+", haystack))
        score = len(q_words & h_words)
        if score > 0:
            scored.append((score, path))
    scored.sort(key=lambda t: (-t[0], t[1]))

    parts = [f"# SKILL.md (core)\n\n{core}"]
    used = len(parts[0])
    for _, path in scored:
        content = files[path]
        if used + len(content) > budget_chars and used > len(parts[0]):
            break
        parts.append(f"# {path}\n\n{content}")
        used += len(content)

    return "\n\n---\n\n".join(parts)


def find_claude_cli() -> str | None:
    """Locate the Claude Code CLI. `shutil.which` alone isn't enough: a
    GUI-launched app (the packaged desktop build) inherits a minimal PATH that
    doesn't include where Claude Code installs itself (~/.local/bin, ~/.claude/
    local, npm/homebrew prefixes), so it would report "not installed" for a
    user who has it working fine in their terminal."""
    found = shutil.which(CLAUDE_BIN_NAME)
    if found:
        return _itself(found)
    home = os.path.expanduser("~")
    for d in (
        os.path.join(home, ".local", "bin"),
        os.path.join(home, ".claude", "local"),
        os.path.join(home, ".npm-global", "bin"),
        os.path.join(home, ".bun", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ):
        if candidate := shutil.which(CLAUDE_BIN_NAME, path=d):  # finds claude.exe too
            return _itself(candidate)
    return None


def _itself(path: str) -> str:
    """npm on Windows puts a claude.cmd in front of the program. A .cmd only gets the first line of what it is given, so the
    program is started directly."""
    if not path.lower().endswith((".cmd", ".bat")):
        return path
    program = Path(path).parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
    return str(program) if program.is_file() else path


def prompt_to_stdin(cmd: list[str]) -> tuple[list[str], bytes]:
    """`claude -p <prompt> ...` as (argv without the prompt, prompt bytes for stdin). Windows caps a command line at 32k
    characters, and a .cmd drops everything after the first line."""
    i = cmd.index("-p") + 1
    return cmd[:i] + cmd[i + 1:], cmd[i].encode("utf-8")


async def send_prompt(proc: Any, prompt: bytes) -> None:
    try:
        proc.stdin.write(prompt)
        await proc.stdin.drain()
        proc.stdin.close()
    except (BrokenPipeError, ConnectionResetError):  # it exited early; its own error is reported from its output
        pass


def sign_in_env(env: dict[str, str] | None = None) -> dict[str, str]:
    """The environment to start Claude Code in. It puts a key from the environment before its own sign-in, so with a key saved in
    Designer it would bill that key and leave out the person's connectors. Someone who is signed in means their Claude plan."""
    from .claude_code_planner import signed_in

    env = dict(os.environ if env is None else env)
    path = find_claude_cli()
    return without_keys(env) if path and signed_in(path) else env


def without_keys(env: dict[str, str]) -> dict[str, str]:
    return {k: v for k, v in env.items() if k.upper() not in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")}


async def _run(cmd: list[str], timeout: float = 30.0) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        raise RuntimeError(f"{cmd[0]} timed out after {timeout}s")
    return proc.returncode or 0, stdout.decode(errors="replace"), stderr.decode(errors="replace")


SKILL_NAME = "dagster-expert"
_SKILL_LEAD = f"/{SKILL_NAME} "
_skill_cmd_cache: dict[str, tuple[float, str | None]] = {}


def pick_skill_command(slash_commands: list[str]) -> str | None:
    """The slash command the CLI actually registered for the dagster-expert skill, from its init event's command list.

    Plugin skills are namespaced by their plugin (`dagster-expert:dagster-expert`), and which spelling a given Claude Code
    version accepts has changed, so ask the CLI instead of hard-coding one.
    """
    names = [c.lstrip("/") for c in slash_commands if isinstance(c, str)]
    for want in (f"{SKILL_NAME}:{SKILL_NAME}", SKILL_NAME):
        if want in names:
            return want
    return next((n for n in names if n.endswith(f":{SKILL_NAME}")), None)


async def _probe_slash_commands(claude_bin: str, timeout: float = 25.0) -> list[str]:
    """Start a throwaway headless session just long enough to read its init event, which lists every slash command."""
    proc = await asyncio.create_subprocess_exec(
        claude_bin, "-p", "x", "--output-format", "stream-json", "--verbose",
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=8 * 1024 * 1024,
    )
    assert proc.stdout is not None
    try:
        async with asyncio.timeout(timeout):
            for _ in range(40):
                line = await proc.stdout.readline()
                if not line:
                    break
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if ev.get("type") == "system" and ev.get("subtype") == "init":
                    return [str(c) for c in ev.get("slash_commands", [])]
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.wait()
    return []


async def skill_command(claude_bin: str) -> str | None:
    """The working slash command for the skill, or None when this Claude Code has no such skill. Cached briefly.

    Raises nothing: when the probe itself fails the answer is unknown, reported as the plain name so behaviour is unchanged.
    """
    import time
    hit = _skill_cmd_cache.get(claude_bin)
    if hit and time.monotonic() - hit[0] < (3600 if hit[1] else 60):
        return hit[1]
    try:
        cmds = await _probe_slash_commands(claude_bin)
    except Exception:
        return SKILL_NAME
    if not cmds:  # no init event: can't tell, so don't claim the skill is missing
        return SKILL_NAME
    found = pick_skill_command(cmds)
    _skill_cmd_cache[claude_bin] = (time.monotonic(), found)
    return found


def apply_skill_command(prompt: str, command: str | None) -> str:
    """Rewrite a prompt that starts with the bare `/dagster-expert ` for what this CLI accepts.

    Without the command registered at all, ask for the skill in words instead of sending a slash command that errors with
    "Unknown command".
    """
    if not prompt.startswith(_SKILL_LEAD):
        return prompt
    body = prompt[len(_SKILL_LEAD):]
    if command:
        return f"/{command} {body}"
    return f"Use the {SKILL_NAME} skill if you have it. {body}"


async def dagster_expert_installed(claude_bin: str) -> bool:
    # What counts is whether this CLI registered the skill's command: the plugin list can say "enabled" for a plugin whose
    # slash command then isn't recognised ("Unknown command: /dagster-expert").
    if await skill_command(claude_bin) is None:
        return False
    try:
        code, stdout, _ = await _run([claude_bin, "plugin", "list", "--json"], timeout=15.0)
    except Exception:
        return False
    if code != 0:
        return False
    try:
        plugins = json.loads(stdout)
    except json.JSONDecodeError:
        return False
    return any(
        p.get("enabled") and str(p.get("id", "")).startswith("dagster-expert@")
        for p in plugins
        if isinstance(p, dict)
    )


def _other_program() -> str | None:
    """Codex, Vibe or OpenCode, when that is what the person chose and it can answer."""
    from . import ai_program  # lazy: it imports this module

    program = ai_program.chosen()
    return program if program in ai_program.OTHERS and ai_program.preferred() else None


async def status() -> dict:
    claude_bin = find_claude_cli()
    other = await asyncio.to_thread(_other_program)
    installed = await dagster_expert_installed(claude_bin) if claude_bin else False
    return {
        "cli_available": bool(claude_bin),
        # Codex, Vibe or OpenCode answers instead of Claude Code, with the reference docs in its question and no skill to install.
        "other_program": ai_apps.APPS[other]["name"] if other else None,
        "dagster_expert_installed": installed,
        "community_skill_installed": community_skill_service.installed(),
        "openai_available": bool(os.getenv("OPENAI_API_KEY")),
        "anthropic_available": bool(os.getenv("ANTHROPIC_API_KEY")),
        "local_available": _endpoints.local_available(),
        # Whether Tier 2 (direct API fallback) will use the real
        # dagster-expert reference docs as its system prompt, vs. the
        # generic one -- found independently of dagster_expert_installed
        # since that check is scoped to the CLI's OWN plugin list, not a
        # filesystem scan; a plugin can be present on disk (e.g. via the
        # marketplace checkout) without `claude` being on PATH at all.
        "reference_docs_available": _find_dagster_expert_skill_dir() is not None,
    }


async def ensure_dagster_expert_installed() -> dict:
    """Best-effort auto-install: add the marketplace (no-op if already
    added -- `marketplace add` on an existing one just fails harmlessly,
    which we swallow), then install the plugin non-interactively. Real,
    scriptable Claude Code CLI commands -- verified against `--help`
    before wiring this up, not guessed."""
    claude_bin = find_claude_cli()
    if not claude_bin:
        raise RuntimeError("Claude Code CLI not found on PATH")

    if await dagster_expert_installed(claude_bin):
        return {"already_installed": True}

    # Best-effort -- if the marketplace is already added this errors,
    # which is fine, we only care that it ends up present.
    try:
        await _run([claude_bin, "plugin", "marketplace", "add", DAGSTER_SKILLS_MARKETPLACE], timeout=30.0)
    except Exception:
        pass

    code, stdout, stderr = await _run(
        [claude_bin, "plugin", "install", DAGSTER_EXPERT_PLUGIN, "-y", "--json"], timeout=60.0,
    )
    if code != 0:
        raise RuntimeError(f"claude plugin install failed: {(stderr or stdout).strip()[:400]}")
    _skill_cmd_cache.clear()  # a "not registered" answer from before the install is stale now
    if await skill_command(claude_bin) is None:
        raise RuntimeError(
            "The skill was installed but this Claude Code doesn't list it yet. Restart Claude Code (or this app) and try again."
        )
    return {"already_installed": False, "install_output": stdout.strip()}


async def stream_cli_chat(question: str, history: list[dict] | None = None) -> AsyncIterator[str]:
    """Yield raw stream-json lines from a headless `claude -p
    "/dagster-expert <question>"` invocation as they arrive. Caller
    (the API endpoint) forwards each line straight to the client --
    parsing into displayable text happens on the frontend, which
    already needs to distinguish event types (assistant text vs. the
    final result vs. rate-limit info)."""
    if other := await asyncio.to_thread(_other_program):
        from . import claude_code_llm
        from .genie_service import GenieError

        said = [{"role": h["role"], "content": h["content"]} for h in (history or [])]
        try:
            text = await claude_code_llm.complete(_select_reference_context(question) or FALLBACK_SYSTEM_PROMPT, [*said, {"role": "user", "content": question}], model=other)
        except GenieError as e:
            raise RuntimeError(str(e)) from e
        yield json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}})
        return
    claude_bin = find_claude_cli()
    if not claude_bin:
        raise RuntimeError("Claude Code CLI not found on PATH")

    prompt = apply_skill_command(f"{_SKILL_LEAD}{question}", await skill_command(claude_bin))
    argv, said = prompt_to_stdin([claude_bin, "-p", prompt, "--output-format", "stream-json", "--verbose"])
    proc = await asyncio.create_subprocess_exec(
        *argv, env=sign_in_env(),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert proc.stdout is not None
    try:
        await send_prompt(proc, said)
        async for line in proc.stdout:
            decoded = line.decode(errors="replace").rstrip("\n")
            if decoded:
                yield decoded
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.wait()


async def fallback_chat(question: str, history: list[dict] | None = None) -> str:
    """Direct API call, no CLI/skill involved -- Tier 2. Prefers
    Anthropic when both keys are set, matching the existing AI bar's
    model-preference ordering.

    Uses real dagster-expert reference content (see
    _select_reference_context), filtered to what's relevant to this
    question, as the system prompt when the skill is found on disk --
    regardless of which provider ends up answering, so an OpenAI user
    with no Claude Code installed still gets Dagster Labs' actual
    material, just without the live `dg` CLI tool access Tier 1 has.
    Falls back to the generic prompt when the skill isn't installed
    locally at all.
    """
    anthropic_key = os.getenv("ANTHROPIC_API_KEY")
    openai_key = os.getenv("OPENAI_API_KEY")
    # A local server is used when it's the only thing configured, or when the user asked to prefer it (Settings).
    use_local = _endpoints.local_available() and (_endpoints.prefers_local() or not (anthropic_key or openai_key))
    if not anthropic_key and not openai_key and not use_local:
        raise RuntimeError("No AI provider configured — add a key or a local model in Settings.")

    system_prompt = _select_reference_context(question) or FALLBACK_SYSTEM_PROMPT

    messages = [{"role": h["role"], "content": h["content"]} for h in (history or [])]
    messages.append({"role": "user", "content": question})

    async with httpx.AsyncClient(timeout=180.0 if use_local else 120.0) as client:
        if use_local:
            try:
                target = _endpoints.resolve_chat_target(_endpoints.LOCAL_PREFIX)
            except _endpoints.EndpointNotConfigured as e:
                raise RuntimeError(str(e)) from e
            try:
                r = await client.post(
                    target.url,
                    headers=target.headers,
                    json={"model": target.model, "messages": [{"role": "system", "content": system_prompt}, *messages]},
                )
            except httpx.TransportError as e:
                raise RuntimeError(_endpoints.unreachable_message(target, e)) from e
            if r.status_code != 200:
                raise RuntimeError(f"Local model error {r.status_code}: {r.text[:400]}")
            data = r.json()
            return (data.get("choices") or [{}])[0].get("message", {}).get("content", "")
        elif anthropic_key:
            headers = {
                "x-api-key": anthropic_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            }
            workspace_id = os.getenv("ANTHROPIC_WORKSPACE_ID")
            if workspace_id:
                headers["anthropic-workspace-id"] = workspace_id
            r = await client.post(
                "https://api.anthropic.com/v1/messages",
                headers=headers,
                json={
                    "model": "claude-sonnet-5-6",
                    "max_tokens": 16000,
                    "system": system_prompt,
                    "messages": messages,
                },
            )
            if r.status_code != 200:
                raise RuntimeError(f"Anthropic error {r.status_code}: {r.text[:400]}")
            data = r.json()
            blocks = data.get("content") or []
            return next((b.get("text", "") for b in blocks if b.get("type") == "text"), "")
        else:
            r = await client.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": f"Bearer {openai_key}", "Content-Type": "application/json"},
                json=_openai_modern_params("https://api.openai.com", {
                    "model": "gpt-5.4-mini",
                    "messages": [{"role": "system", "content": system_prompt}, *messages],
                }),
            )
            if r.status_code != 200:
                raise RuntimeError(f"OpenAI error {r.status_code}: {r.text[:400]}")
            data = r.json()
            return (data.get("choices") or [{}])[0].get("message", {}).get("content", "")
