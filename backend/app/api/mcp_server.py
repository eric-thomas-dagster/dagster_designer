"""Lets an AI app build in Designer over the Model Context Protocol (see services/mcp_tools.py for what it can do).

- POST /mcp                          the MCP endpoint, for programs on this computer only
- GET  /mcp/connection               what the "Use from Claude or Codex" screen shows
- POST /mcp/connect-claude-desktop   adds Designer to Claude Desktop's settings, when the user presses the button
- PUT  /mcp/apps/{app}               adds Designer to Claude Code, Codex or Mistral Vibe, or takes it out
"""

import asyncio
import json
import os
import shutil
import sys
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from ..core.config import settings
from ..services import ai_apps, mcp_bridge
from ..services.mcp_tools import server

router = APIRouter(prefix="/mcp", tags=["mcp"])

_LOCAL = {"localhost", "127.0.0.1", "::1"}
NAME = ai_apps.NAME


def _host(value: str) -> str | None:
    try:
        return urlsplit(value if "://" in value else f"//{value}").hostname
    except ValueError:
        return None


def require_local(request: Request) -> None:
    """Refuse anything a web page could send. A site the user visits can reach localhost from their browser, either straight
    away (it then says who it is in Origin) or by pointing its own name at 127.0.0.1 (that name then shows up in Host)."""
    origin = request.headers.get("origin")
    if _host(request.headers.get("host", "")) not in _LOCAL or (
        origin and origin not in settings.cors_origins and _host(origin) not in _LOCAL
    ):
        raise HTTPException(status_code=403, detail="Only programs on this computer can connect")


@router.post("")
async def mcp(request: Request):
    require_local(request)
    reply = await server.handle(await request.body(), request.headers)
    return Response(status_code=reply.status) if reply.body is None else JSONResponse(reply.body, status_code=reply.status)


@router.get("")
async def mcp_stream():
    """Earlier clients may ask for a stream of messages from the server; there is none."""
    return Response(status_code=405, headers={"Allow": "POST"})


def _address(request: Request) -> str:
    return f"http://127.0.0.1:{request.url.port or 80}{settings.api_prefix}/mcp"


def _desktop_entry(request: Request) -> dict:
    """What Claude Desktop runs. The bridge is copied to the data folder: the app's own folder can move between versions."""
    script = (settings.data_dir / "mcp_bridge.py").resolve()
    source = Path(mcp_bridge.__file__).read_text(encoding="utf-8")
    if not script.exists() or script.read_text(encoding="utf-8") != source:
        script.write_text(source, encoding="utf-8")
    return {"command": sys.executable, "args": [str(script), _address(request)]}


def claude_desktop_folders() -> list[Path]:
    """Where Claude Desktop keeps its settings on this computer (the Microsoft Store kind has its own place)."""
    home = Path.home()
    if sys.platform == "win32":
        local = Path(os.environ.get("LOCALAPPDATA") or home / "AppData/Local")
        found = sorted(local.glob("Packages/Claude_*/LocalCache/Roaming/Claude"))
        found.append(Path(os.environ.get("APPDATA") or home / "AppData/Roaming") / "Claude")
    elif sys.platform == "darwin":
        found = [home / "Library/Application Support/Claude"]
    else:
        found = [Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "Claude"]
    return [f for f in found if f.is_dir()]


def _read_config(path: Path) -> dict:
    if not path.exists():
        return {}
    text = path.read_text(encoding="utf-8-sig").strip()
    config = json.loads(text) if text else {}
    if not isinstance(config, dict) or not isinstance(config.get("mcpServers", {}), dict):
        raise ValueError("unexpected contents")
    return config


@router.get("/connection")
async def connection(request: Request):
    require_local(request)
    entry = _desktop_entry(request)
    folders = claude_desktop_folders()

    def added(folder: Path) -> bool:
        try:
            return _read_config(folder / "claude_desktop_config.json").get("mcpServers", {}).get(NAME) == entry
        except (OSError, ValueError):
            return False

    return {
        "address": _address(request),
        "apps": ai_apps.listed(_address(request)),
        "claude_desktop_config": json.dumps({"mcpServers": {NAME: entry}}, indent=2),
        "claude_desktop_found": bool(folders),
        "claude_desktop_connected": bool(folders) and all(added(f) for f in folders),
        "tools": [{"title": t.title, "description": t.description} for t in server.tools.values() if t.name != "check_job"],
    }


class AppChange(BaseModel):
    connect: bool


@router.put("/apps/{app}")
async def change_app(app: str, body: AppChange, request: Request):
    require_local(request)
    if "add" not in ai_apps.APPS.get(app, {}):
        raise HTTPException(status_code=404, detail="Designer doesn't know that app.")
    try:
        await asyncio.to_thread(ai_apps.change, app, _address(request), body.connect)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"apps": ai_apps.listed(_address(request))}


@router.post("/connect-claude-desktop")
async def connect_claude_desktop(request: Request):
    require_local(request)
    folders = claude_desktop_folders()
    if not folders:
        raise HTTPException(status_code=404, detail="Claude Desktop isn't installed on this computer, or hasn't been opened yet.")
    entry = _desktop_entry(request)
    for folder in folders:
        path = folder / "claude_desktop_config.json"
        try:
            config = _read_config(path)
        except (OSError, ValueError):
            raise HTTPException(status_code=409, detail=f"Claude Desktop's settings file couldn't be read, so it was left alone: {path}")
        config.setdefault("mcpServers", {})[NAME] = entry
        if path.exists():
            shutil.copy2(path, path.with_name(path.name + ".before-designer"))
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps(config, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    return {"connected": True, "message": "Added. Quit Claude Desktop completely and open it again to use it."}
