"""The AI coding apps on this computer that can use Designer's tools, added with each app's own command so its other
settings stay as they are. What is connected is read from the app's settings file: asking the app takes seconds."""

import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

import yaml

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


def _save_if(file: Path, versions, want: dict, name: str = NAME) -> None:
    """Saves the first version of the file that says exactly what is wanted, so comments and everything else stay."""
    for text in versions:
        try:
            right = _relaxed(text.lstrip("\ufeff")) == want
        except ValueError:
            continue
        if right:
            with file.open("w", encoding="utf-8", newline="") as f:
                f.write(text)
            return
    raise ValueError(f"Designer couldn't change {file} safely. Add or take out \"{name}\" there yourself.")


def _text(file: Path) -> str:
    with file.open(encoding="utf-8", newline="") as f:
        return f.read()


def _settings(file: Path, text: str) -> dict:
    try:
        return _relaxed(text.lstrip("\ufeff"))
    except ValueError as e:
        raise ValueError(f"Designer couldn't read {file}. Is something missing in it?") from e


def _take_out(files: list[Path], servers_in, name: str = NAME) -> None:
    for file in files:
        text = _text(file)
        want = _settings(file, text)
        if servers_in(want).pop(name, None) is None:
            continue
        # The entry holds nothing nested deeper than its headers.
        entry = rf'"{name}"\s*:\s*\{{(?:{_STRING}|[^{{}}"]|\{{(?:{_STRING}|[^{{}}"])*\}})*\}}'
        cuts = (rf"\s*{entry}\s*,", rf",\s*{entry}", rf"\s*{entry}")
        _save_if(file, (text[:at.start()] + text[at.end():] for cut in cuts for at in re.finditer(cut, text)), want, name)


def _put_in(file: Path, key: str, server: dict, name: str = NAME) -> None:
    text = _text(file) if file.is_file() else ""
    if not text.strip("\ufeff \r\n\t"):
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(json.dumps({key: {name: server}}, indent=2) + "\n", encoding="utf-8")
        return
    want = _settings(file, text)
    there = key in want
    beside = want.setdefault(key, {})
    if name in beside:
        _take_out([file], lambda settings: settings[key], name)
        return _put_in(file, key, server, name)
    entry, comma = f'"{name}": {json.dumps(server)}', "," if (beside if there else len(want) > 1) else ""
    beside[name] = server
    opens, new = (rf'"{key}"\s*:\s*\{{', f"\n    {entry}{comma}") if there else (r"\{", f'\n  "{key}": {{\n    {entry}\n  }}{comma}')
    _save_if(file, (text[:at.end()] + new + text[at.end():] for at in re.finditer(opens, text)), want, name)


def _vscode_file() -> Path:
    if sys.platform == "darwin":
        at = Path.home() / "Library/Application Support"
    else:
        at = Path(os.environ.get("APPDATA") or Path.home() / "AppData/Roaming") if os.name == "nt" else _home("XDG_CONFIG_HOME", ".config")
    return at / "Code/User/mcp.json"


def _vscode_url() -> str | None:
    return _relaxed(_vscode_file().read_text(encoding="utf-8-sig")).get("servers", {}).get(NAME, {}).get("url")


def _cursor_file() -> Path:
    return Path.home() / ".cursor/mcp.json"  # Cursor became Grok Build on 2026-11-30 and kept this; its terminal version reads it too


def _cursor_url() -> str | None:
    return _relaxed(_cursor_file().read_text(encoding="utf-8-sig")).get("mcpServers", {}).get(NAME, {}).get("url")


def _agy_url() -> str | None:
    file = Path.home() / ".gemini/config/mcp_config.json"
    server = json.loads(file.read_text(encoding="utf-8-sig")).get("mcpServers", {}).get(NAME, {})
    return None if server.get("disabled") else server.get("serverUrl")


def _pi_url() -> str | None:
    file = _home("PI_CODING_AGENT_DIR", ".pi/agent") / "mcp.json"
    return json.loads(file.read_text(encoding="utf-8-sig")).get("mcpServers", {}).get(NAME, {}).get("url")


def _hermes_servers(also_off: bool = False) -> dict:
    home = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "hermes" if os.name == "nt" else Path.home() / ".hermes"
    try:
        settings = yaml.safe_load((Path(os.environ.get("HERMES_HOME") or home).expanduser() / "config.yaml").read_text(encoding="utf-8-sig"))
    except yaml.YAMLError as e:
        raise ValueError("Designer couldn't read Hermes' settings.") from e
    return {k: s for k, s in ((settings or {}).get("mcp_servers") or {}).items() if also_off or s.get("enabled", True)}


def _hermes_url() -> str | None:
    return _hermes_servers().get(NAME, {}).get("url")


def hermes_put(name: str, args: list[str], answers: str) -> None:
    """Its command asks whether to sign in and which tools to turn on. When it can't connect it offers to save the server turned off, which
    is of no use to anybody, and the next time it would ask whether to replace that one."""
    program = find("hermes") or "hermes"

    def there() -> bool:
        try:
            return name in _hermes_servers(also_off=True)
        except FileNotFoundError:
            return False
    if there():
        _run(program, ["mcp", "remove", name])
    done = _run(program, ["mcp", "add", name, *args], answers)
    if there() and name not in _hermes_servers():
        _run(program, ["mcp", "remove", name])
        why = re.search(r"Failed to connect:\s*([^\n\x1b;]+)", done.stdout)
        raise ValueError(f"Hermes couldn't reach it{f': {why[1].strip()}' if why else ''}.")
    if done.returncode != 0:
        raise ValueError((done.stderr or done.stdout).strip()[-300:] or "Hermes didn't say why.")


APPS = {
    # Settings lists them in this order: the most widely used first.
    # VS Code and Cursor are changed in their settings file: neither has a command to take a tool out.
    "vscode": {"name": "VS Code with GitHub Copilot", "url": _vscode_url, "get": "https://code.visualstudio.com",
               "put": lambda at: _put_in(_vscode_file(), "servers", {"type": "http", "url": at}),
               "remove": lambda: _take_out([_vscode_file()], lambda settings: settings["servers"])},
    "claude": {"name": "Claude Code", "url": _claude_url, "get": "https://claude.com/claude-code",
               "add": lambda at: ["mcp", "add", "--transport", "http", "--scope", "user", NAME, at],
               "remove": ["mcp", "remove", "--scope", "user", NAME]},
    "codex": {"name": "Codex", "url": _codex_url, "get": "https://developers.openai.com/codex/cli",
              "add": lambda at: ["mcp", "add", NAME, "--url", at],
              "remove": ["mcp", "remove", NAME]},
    "cursor": {"name": "Grok Build (Cursor)", "url": _cursor_url, "get": "https://cursor.com/downloads",
               "put": lambda at: _put_in(_cursor_file(), "mcpServers", {"url": at}),
               "remove": lambda: _take_out([_cursor_file()], lambda settings: settings["mcpServers"])},
    "hermes": {"name": "Hermes Agent", "url": _hermes_url, "get": "https://hermesagent.com",
               "add": lambda at: ["mcp", "add", NAME, "--url", at],
               "put": lambda at: hermes_put(NAME, ["--url", at], "n\ny\n"),
               "remove": ["mcp", "remove", NAME]},
    "opencode": {"name": "OpenCode", "url": _opencode_url, "get": "https://opencode.ai/docs",
                 "add": lambda at: ["mcp", "add", NAME, "--url", at, "--global"],
                 "remove": lambda: _take_out(_opencode_files(), _opencode_servers)},
    "agy": {"name": "Antigravity", "url": _agy_url, "get": "https://antigravity.google/docs/install",
            "add": lambda at: ["mcp", "add", NAME, at],
            "remove": ["mcp", "remove", NAME]},
    # Vibe takes a server without a key for one to sign in to, unless told not to.
    "vibe": {"name": "Mistral Vibe", "url": _vibe_url, "get": "https://docs.mistral.ai/vibe/code/cli",
             "add": lambda at: ["mcp", "add", NAME, "--url", at, "--no-login"],
             "remove": ["mcp", "remove", NAME]},
    "pi": {"name": "Pi", "url": _pi_url, "get": "https://pi.dev",
           "add": lambda at: ["mcp", "add", NAME, "--url", at],
           "remove": ["mcp", "remove", NAME]},
}

# Where an app with its own window is, and its command.
_WINDOWED = {
    "vscode": (("code",), ("Visual Studio Code.app",), "Microsoft VS Code/Code.exe"),
    "cursor": (("cursor", "grok"), ("Cursor.app", "Grok Build.app"), "cursor/Cursor.exe"),
}


def find(app: str) -> str | None:
    """The app's program. An app opened from the desktop doesn't get the terminal's PATH, so the usual places too."""
    if app == "claude":
        from .dagster_ai_service import find_claude_cli
        return find_claude_cli()
    home = Path.home()
    if app in _WINDOWED:
        commands, bundles, on_windows = _WINDOWED[app]
        at = [folder / b for b in bundles for folder in (Path("/Applications"), home / "Applications")]
        at += [Path(os.environ.get("LOCALAPPDATA") or home) / "Programs" / on_windows, Path(os.environ.get("PROGRAMFILES") or home) / on_windows]
        return next((str(p) for p in at if p.exists()), None) or next((p for c in commands if (p := shutil.which(c))), None)
    places = [home / ".local/bin", home / ".cargo/bin", home / ".bun/bin", home / ".npm-global/bin",
              Path(os.environ.get("APPDATA") or home) / "npm", Path("/opt/homebrew/bin"), Path("/usr/local/bin")]
    if app == "opencode":  # where its own installer puts it
        places.append(home / ".opencode/bin")
    if app == "hermes" and os.name == "nt":
        places.append(Path(os.environ.get("LOCALAPPDATA") or home) / "hermes/bin")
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
                    "command": " ".join([app, *about["add"](address)]) if "add" in about else None})
    return out


def _run(program: str, args: list[str], answers: str = "") -> subprocess.CompletedProcess:
    return subprocess.run([program, *args], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
                          input=answers, cwd=str(Path.home()),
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
        if connect and "put" in about:
            about["put"](address)
        elif connect:
            done = _run(program, about["add"](address))
            if done.returncode != 0:
                raise ValueError((done.stderr or done.stdout).strip()[-300:] or f"{about['name']} didn't say why.")
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ValueError(f"{about['name']} didn't answer.") from e
    if connect and _connected_to(app) != address:
        raise ValueError(f"{about['name']} didn't save it. Update {about['name']} and try again, or use the command.")
