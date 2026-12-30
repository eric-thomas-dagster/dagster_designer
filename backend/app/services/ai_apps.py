"""The AI coding apps on this computer that can use Designer's tools, added with each app's own command so its other
settings stay as they are. What is connected is read from the app's settings file: asking the app takes seconds."""

import json
import os
import re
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


def _opencode_files() -> list[Path]:
    folder = Path(os.environ.get("OPENCODE_CONFIG_DIR") or _home("XDG_CONFIG_HOME", ".config") / "opencode")
    return [f for f in (folder / "opencode.jsonc", folder / "opencode.json") if f.is_file()]


_STRING = r'"(?:[^"\\]|\\.)*"'


def _relaxed(text: str) -> dict:
    """JSON that may have comments and commas before a closing bracket, as OpenCode's settings do."""
    text = re.sub(rf"({_STRING})|//[^\n]*|/\*.*?\*/", lambda m: m[1] or " ", text, flags=re.S)
    return json.loads(re.sub(rf"({_STRING})|,(?=\s*[}}\]])", lambda m: m[1] or "", text))


def _opencode_servers(settings: dict) -> dict:
    mcp = settings.get("mcp") or {}
    return mcp["servers"] if isinstance(mcp.get("servers"), dict) else mcp  # older versions list them right under "mcp"


def _opencode_url() -> str | None:
    found = (_opencode_servers(_relaxed(f.read_text(encoding="utf-8-sig"))).get(NAME) for f in _opencode_files())
    return next((s.get("url") for s in found if s and s.get("enabled", True)), None)


def _opencode_remove() -> None:
    """OpenCode has no command for this. Only Designer's entry is cut out, so comments and everything else stay."""
    for file in _opencode_files():
        with file.open(encoding="utf-8", newline="") as f:
            text = f.read()
        want = _relaxed(text.lstrip("\ufeff"))
        if _opencode_servers(want).pop(NAME, None) is None:
            continue
        # The entry holds nothing nested deeper than its headers.
        entry = rf'"{NAME}"\s*:\s*\{{(?:{_STRING}|[^{{}}"]|\{{(?:{_STRING}|[^{{}}"])*\}})*\}}'
        for cut in (rf"\s*{entry}\s*,", rf",\s*{entry}", rf"\s*{entry}"):
            for at in re.finditer(cut, text):
                left = text[:at.start()] + text[at.end():]
                try:
                    if _relaxed(left.lstrip("\ufeff")) == want:
                        with file.open("w", encoding="utf-8", newline="") as f:
                            f.write(left)
                        break
                except ValueError:
                    continue
            else:
                continue
            break
        else:
            raise ValueError(f"Take \"{NAME}\" out of {file} yourself: OpenCode has no command for it, and Designer couldn't do it safely.")


def _agy_url() -> str | None:
    file = Path.home() / ".gemini/config/mcp_config.json"
    server = json.loads(file.read_text(encoding="utf-8-sig")).get("mcpServers", {}).get(NAME, {})
    return None if server.get("disabled") else server.get("serverUrl")


def _pi_url() -> str | None:
    file = _home("PI_CODING_AGENT_DIR", ".pi/agent") / "mcp.json"
    return json.loads(file.read_text(encoding="utf-8-sig")).get("mcpServers", {}).get(NAME, {}).get("url")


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
    "opencode": {"name": "OpenCode", "url": _opencode_url, "get": "https://opencode.ai/docs",
                 "add": lambda at: ["mcp", "add", NAME, "--url", at, "--global"],
                 "remove": _opencode_remove},
    "agy": {"name": "Antigravity", "url": _agy_url, "get": "https://antigravity.google/docs/install",
            "add": lambda at: ["mcp", "add", NAME, at],
            "remove": ["mcp", "remove", NAME]},
    "pi": {"name": "Pi", "url": _pi_url, "get": "https://pi.dev",
           "add": lambda at: ["mcp", "add", NAME, "--url", at],
           "remove": ["mcp", "remove", NAME]},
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
            if callable(about["remove"]):
                about["remove"]()
            else:
                done = _run(program, about["remove"])
                if done.returncode != 0 and not connect:
                    raise ValueError((done.stderr or done.stdout).strip()[-300:] or f"{about['name']} didn't say why.")
        if connect:
            done = _run(program, about["add"](address))
            if done.returncode != 0:
                raise ValueError((done.stderr or done.stdout).strip()[-300:] or f"{about['name']} didn't say why.")
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ValueError(f"{about['name']} didn't answer.") from e
    if connect and _connected_to(app) != address:
        raise ValueError(f"{about['name']} didn't save it. Update {about['name']} and try again, or use the command.")
