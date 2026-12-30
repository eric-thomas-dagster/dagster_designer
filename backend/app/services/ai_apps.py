"""The AI coding apps on this computer that can use Designer's tools, added with each app's own command so its other
settings stay as they are. What is connected is read from the app's settings file: asking the app takes seconds."""

import json
import os
import shutil
import subprocess
import tomllib
from pathlib import Path

NAME = "dagster-designer"


def _home(variable: str, folder: str) -> Path:
    return Path(os.environ.get(variable) or Path.home() / folder)


def _claude_url() -> str | None:
    place = os.environ.get("CLAUDE_CONFIG_DIR")
    file = (Path(place) if place else Path.home()) / ".claude.json"
    return json.loads(file.read_text(encoding="utf-8-sig")).get("mcpServers", {}).get(NAME, {}).get("url")


def _codex_url() -> str | None:
    file = _home("CODEX_HOME", ".codex") / "config.toml"
    return tomllib.loads(file.read_text(encoding="utf-8-sig")).get("mcp_servers", {}).get(NAME, {}).get("url")


def _vibe_url() -> str | None:
    file = _home("VIBE_HOME", ".vibe") / "config.toml"
    servers = tomllib.loads(file.read_text(encoding="utf-8-sig")).get("mcp_servers", [])
    return next((s.get("url") for s in servers if s.get("name") == NAME), None)


APPS = {
    "claude": {"name": "Claude Code", "url": _claude_url, "get": "https://claude.com/claude-code",
               "add": lambda at: ["mcp", "add", "--transport", "http", "--scope", "user", NAME, at],
               "remove": ["mcp", "remove", "--scope", "user", NAME]},
    "codex": {"name": "Codex", "url": _codex_url, "get": "https://developers.openai.com/codex/cli",
              "add": lambda at: ["mcp", "add", NAME, "--url", at],
              "remove": ["mcp", "remove", NAME]},
    # Vibe takes a server without a key for one to sign in to, unless told not to.
    "vibe": {"name": "Mistral Vibe", "url": _vibe_url, "get": "https://docs.mistral.ai/vibe/code/cli",
             "add": lambda at: ["mcp", "add", NAME, "--url", at, "--no-login"],
             "remove": ["mcp", "remove", NAME]},
    # Only for Designer's own AI so far (ai_program): these aren't offered under "Use from Claude or Codex", so they have no "add".
    "opencode": {"name": "OpenCode", "get": "https://opencode.ai/docs"},
    "agy": {"name": "Antigravity", "get": "https://antigravity.google/docs/install"},
    "pi": {"name": "Pi", "get": "https://pi.dev"},
}


def find(app: str) -> str | None:
    """The app's program. An app opened from the desktop doesn't get the terminal's PATH, so the usual places too."""
    if app == "claude":
        from .dagster_ai_service import find_claude_cli
        return find_claude_cli()
    home = Path.home()
    places = [home / ".local/bin", home / ".cargo/bin", home / ".bun/bin", home / ".npm-global/bin",
              Path(os.environ.get("APPDATA") or home) / "npm", Path("/opt/homebrew/bin"), Path("/usr/local/bin")]
    if app == "opencode":  # where its own installer puts it
        places.append(home / ".opencode/bin")
    if app == "codex":  # the ChatGPT app for the Mac brings Codex along
        places += [at / "ChatGPT.app/Contents/Resources/codex-cli/bin" for at in (Path("/Applications"), home / "Applications")]
    return shutil.which(app) or shutil.which(app, path=os.pathsep.join(map(str, places)))


def _connected_to(app: str) -> str | None:
    try:
        return APPS[app]["url"]()
    except (OSError, ValueError, AttributeError, TypeError):
        return None  # no settings yet, or not ones we can read


def listed(address: str) -> list[dict]:
    out = []
    for app, about in APPS.items():
        if "add" not in about:
            continue
        at = _connected_to(app)
        out.append({"id": app, "name": about["name"], "found": bool(find(app)), "get": about["get"],
                    "connected": at == address, "elsewhere": bool(at) and at != address,
                    "command": " ".join([app, *about["add"](address)])})
    return out


def _run(program: str, args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run([program, *args], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
                          stdin=subprocess.DEVNULL, cwd=str(Path.home()),
                          creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)


def change(app: str, address: str, connect: bool) -> None:
    """Add Designer to the app, or take it out. ValueError says why that didn't work."""
    about, program = APPS[app], find(app)
    if not program:
        raise ValueError(f"{about['name']} wasn't found on this computer.")
    try:
        if _connected_to(app):
            done = _run(program, about["remove"])
            if not connect:
                if done.returncode != 0:
                    raise ValueError((done.stderr or done.stdout).strip()[-300:] or f"{about['name']} didn't say why.")
                return
        if connect:
            done = _run(program, about["add"](address))
            if done.returncode != 0:
                raise ValueError((done.stderr or done.stdout).strip()[-300:] or f"{about['name']} didn't say why.")
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ValueError(f"{about['name']} didn't answer.") from e
    if connect and _connected_to(app) != address:
        raise ValueError(f"{about['name']} didn't save it. Update {about['name']} and try again, or use the command.")
