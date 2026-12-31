"""The Model Context Protocol over HTTP, for a server that only offers tools. No dependency and no state.

One endpoint answers both kinds of client:
- current ones (2026-07-28): every request says its version in `_meta` and in headers, and `server/discover` replaces the
  handshake;
- earlier ones (2025-03-26 to 2025-11-25), which start with `initialize`.

A tool that fails answers with `isError` and a sentence the model can act on, never a protocol error.
"""

import json
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from .made_files import WithPictures

MODERN = "2026-07-28"
LEGACY = ("2025-11-25", "2025-06-18", "2025-03-26")
SUPPORTED = (MODERN, *LEGACY)
_VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
_LIST_TTL_MS = 300_000

PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND, INVALID_PARAMS = -32700, -32600, -32601, -32602
HEADER_MISMATCH, UNSUPPORTED_VERSION = -32020, -32022


class ToolError(Exception):
    """Something the caller can fix, said plainly."""


@dataclass
class Tool:
    name: str
    title: str
    description: str
    run: Callable[..., Awaitable[Any]]
    properties: dict[str, Any] = field(default_factory=dict)
    required: tuple[str, ...] = ()
    read_only: bool = False
    destructive: bool = False
    open_world: bool = False

    def listing(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "title": self.title,
            "description": self.description,
            "inputSchema": {
                "type": "object",
                "properties": self.properties,
                "required": list(self.required),
                "additionalProperties": False,
            },
            "annotations": {
                "title": self.title,
                "readOnlyHint": self.read_only,
                "destructiveHint": self.destructive,
                "openWorldHint": self.open_world,
            },
        }


@dataclass
class Reply:
    status: int
    body: dict[str, Any] | None = None  # None: no body (a notification was accepted)


def _error(rid: Any, code: int, message: str, status: int = 200, data: Any = None) -> Reply:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return Reply(status, {"jsonrpc": "2.0", "id": rid, "error": err})


_JSON_TYPES: dict[str, tuple[type, ...]] = {
    "string": (str,), "integer": (int,), "number": (int, float), "boolean": (bool,), "array": (list,), "object": (dict,),
}


def argument_problems(tool: Tool, args: dict[str, Any]) -> list[str]:
    """Missing, unknown or wrongly typed arguments, in words."""
    out = [f"'{k}' is required" for k in tool.required if args.get(k) in (None, "")]
    for k, v in args.items():
        spec = tool.properties.get(k)
        if spec is None:
            out.append(f"'{k}' isn't an argument of {tool.name} (it takes: {', '.join(tool.properties) or 'none'})")
            continue
        if spec.get("enum") and v not in spec["enum"]:
            out.append(f"'{k}' must be one of {', '.join(map(str, spec['enum']))}")
            continue
        want = _JSON_TYPES.get(spec.get("type", ""))
        if v is None or want is None:
            continue
        if not isinstance(v, want) or (isinstance(v, bool) and bool not in want):
            out.append(f"'{k}' must be {'an' if spec['type'][0] in 'aeiou' else 'a'} {spec['type']}")
            continue
        inside = (spec.get("items") or {}).get("type", "") if isinstance(v, list) else ""
        if inside in _JSON_TYPES and not all(isinstance(x, _JSON_TYPES[inside]) for x in v):
            out.append(f"'{k}' must be a list of {inside}s")
    return out


class McpServer:
    def __init__(self, name: str, title: str, version: str, instructions: str, tools: list[Tool]):
        self.info = {"name": name, "title": title, "version": version}
        self.instructions = instructions
        self.tools = {t.name: t for t in tools}

    async def handle(self, raw: bytes, headers: Any) -> Reply:
        try:
            msg = json.loads(raw)
        except ValueError:
            return _error(None, PARSE_ERROR, "The request body isn't valid JSON", 400)
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
            return _error(None, INVALID_REQUEST, "Expected a single JSON-RPC 2.0 request", 400)
        if "id" not in msg:
            return Reply(202)
        rid, method = msg["id"], msg["method"]
        params = msg.get("params") or {}
        if not isinstance(params, dict):
            return _error(rid, INVALID_PARAMS, "params must be an object", 400)

        asked = (params.get("_meta") or {}).get(_VERSION_KEY)
        modern = asked is not None or method == "server/discover"
        if modern:
            bad = self._check_modern(rid, method, params, asked, headers)
            if bad:
                return bad

        if method == "initialize":
            want = params.get("protocolVersion")
            return self._ok(rid, {
                "protocolVersion": want if want in LEGACY else LEGACY[0],
                "capabilities": {"tools": {}},
                "serverInfo": self.info,
                "instructions": self.instructions,
            }, False)
        if method == "server/discover":
            return self._ok(rid, {
                "supportedVersions": list(SUPPORTED),
                "capabilities": {"tools": {}},
                "instructions": self.instructions,
                "ttlMs": _LIST_TTL_MS,
                "cacheScope": "public",
            }, True)
        if method == "ping":
            return self._ok(rid, {}, modern)
        if method == "tools/list":
            result: dict[str, Any] = {"tools": [t.listing() for t in self.tools.values()]}
            if modern:
                result |= {"ttlMs": _LIST_TTL_MS, "cacheScope": "public"}
            return self._ok(rid, result, modern)
        if method == "tools/call":
            tool = self.tools.get(params.get("name") or "")
            if tool is None:
                return _error(rid, INVALID_PARAMS, f"There is no tool called {params.get('name')!r}")
            args = params.get("arguments") or {}
            if not isinstance(args, dict):
                return _error(rid, INVALID_PARAMS, "arguments must be an object")
            return self._ok(rid, await self._call(tool, args), modern)
        return _error(rid, METHOD_NOT_FOUND, f"Method not found: {method}", 404 if modern else 200)

    def _check_modern(self, rid: Any, method: str, params: dict[str, Any], asked: Any, headers: Any) -> Reply | None:
        in_header = headers.get("mcp-protocol-version")
        if asked is None or in_header != asked:
            return _error(rid, HEADER_MISMATCH, f"MCP-Protocol-Version header {in_header!r} doesn't match the body's {asked!r}", 400)
        if asked != MODERN:
            return _error(rid, UNSUPPORTED_VERSION, "Unsupported protocol version", 400,
                          {"supported": list(SUPPORTED), "requested": asked})
        if headers.get("mcp-method") != method:
            return _error(rid, HEADER_MISMATCH, f"Mcp-Method header {headers.get('mcp-method')!r} doesn't match {method!r}", 400)
        if method == "tools/call" and headers.get("mcp-name") != params.get("name"):
            return _error(rid, HEADER_MISMATCH, f"Mcp-Name header {headers.get('mcp-name')!r} doesn't match {params.get('name')!r}", 400)
        return None

    def _ok(self, rid: Any, result: dict[str, Any], modern: bool) -> Reply:
        if modern:
            result = {"resultType": "complete", **result, "_meta": {"io.modelcontextprotocol/serverInfo": self.info}}
        return Reply(200, {"jsonrpc": "2.0", "id": rid, "result": result})

    async def _call(self, tool: Tool, args: dict[str, Any]) -> dict[str, Any]:
        problems = argument_problems(tool, args)
        if problems:
            return _text("; ".join(problems) + ".", True)
        try:
            out = await tool.run(**{k: v for k, v in args.items() if v is not None})
        except ToolError as e:
            return _text(str(e), True)
        except Exception as e:  # noqa: BLE001 -- the model gets a sentence, the log gets the rest
            import traceback
            detail = getattr(e, "detail", None)  # FastAPI's HTTPException, raised by the functions the tools reuse
            if detail is None:
                traceback.print_exc()
                detail = f"{tool.title} failed: {type(e).__name__}: {e}"
            elif not isinstance(detail, str):
                detail = detail.get("message") if isinstance(detail, dict) and detail.get("message") else json.dumps(detail)
            return _text(detail, True)
        pictures = []
        if isinstance(out, WithPictures):
            out, pictures = out.answer, out.pictures
        said = _text(out if isinstance(out, str) else json.dumps(out, ensure_ascii=False, indent=1, default=str))
        return {**said, "content": [*said["content"], *pictures]}


def _text(text: str, is_error: bool = False) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": text}], "isError": is_error}
