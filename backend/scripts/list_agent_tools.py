"""Starts an MCP server the way the project's agents would, and lists the tools it offers.

Runs once, in the project's own Python: the server's settings come in as JSON, and the answer is the line that starts with
PREFIX, so what libraries and servers print is never taken for it.
"""
import asyncio
import importlib
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request
from contextlib import AsyncExitStack
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
from read_knowledge_base import fill_env, library_class  # noqa: E402

PREFIX = "@@TOOLS "
TIMEOUT = 75.0  # the first start of an npx or uvx server downloads it


def server_settings(component_type, attributes, key, defs=None):
    """What the agent gets for this server: name, type, command or url, env and headers."""
    try:
        cls = library_class(component_type)
    except AttributeError:
        module, _, name = component_type.rpartition(".")
        cls = getattr(importlib.import_module(module), name)
    given = {k: v for k, v in fill_env(attributes).items() if k in cls.model_fields and k != "defs_state"
             and (v not in (None, "") or (v == "" and cls.model_fields[k].default))}  # empty is a choice where the default isn't
    made = cls(**given)
    if not hasattr(made, "build_defs_from_state"):
        # A server that uses a saved connection looks it up in the project's own folder.
        return made.build_defs(SimpleNamespace(path=Path(defs)) if defs else None).resources[key].model_dump()
    # What it reads from elsewhere is normally kept with the project. Here it is only needed this once.
    with tempfile.TemporaryDirectory() as folder:
        state = Path(folder) / "state"
        made.write_state_to_path(state)
        found = made.build_defs_from_state(None, state).resources or {}
    if key not in found:
        raise ValueError("Its description couldn't be read. Check that the web address still works.")
    return found[key].model_dump()


def missing_keys(server):
    return sorted({v for v in (server.get("headers_env") or {}).values() if not os.environ.get(v)})


def headers_of(server):
    headers = dict(server.get("headers") or {})
    headers.update({name: os.environ[v] for name, v in (server.get("headers_env") or {}).items() if os.environ.get(v)})
    return headers


def turned_away(server):
    """Whether a server on the web says no to the key. The mcp library doesn't pass that on."""
    if server.get("type") not in ("http", "sse"):
        return False
    ask = urllib.request.Request(server["url"], data=b"{}" if server["type"] == "http" else None,
                                 headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream", **headers_of(server)})
    try:
        urllib.request.urlopen(ask, timeout=10).close()
    except urllib.error.HTTPError as e:
        return e.code in (401, 403)
    except Exception:  # noqa: BLE001 -- only here to explain an error we already have
        pass
    return False


async def _streams(stack, server):
    if server.get("type", "stdio") == "stdio":
        from mcp import StdioServerParameters
        from mcp.client.stdio import stdio_client
        command = server.get("command") or []
        if not command:
            raise ValueError("Say which program to start.")
        env = {**os.environ, **{k: str(v) for k, v in (server.get("env") or {}).items()}}
        return await stack.enter_async_context(stdio_client(StdioServerParameters(command=command[0], args=list(command[1:]), env=env)))
    headers = headers_of(server)
    if server["type"] == "sse":
        from mcp.client.sse import sse_client
        return await stack.enter_async_context(sse_client(server["url"], headers=headers or None))
    try:
        from mcp.client.streamable_http import streamable_http_client
    except ImportError:  # an older mcp
        from mcp.client.streamable_http import streamablehttp_client
        return (await stack.enter_async_context(streamablehttp_client(server["url"], headers=headers or None)))[:2]
    client = None
    if headers:
        from mcp.shared._httpx_utils import create_mcp_http_client
        client = await stack.enter_async_context(create_mcp_http_client(headers=headers))
    return (await stack.enter_async_context(streamable_http_client(server["url"], http_client=client)))[:2]


def _says(tool, *names):
    """A yes or no the server gives about a tool. mcp 1 and 2 spell the names differently."""
    about = getattr(tool, "annotations", None)
    return next((v for n in names if (v := getattr(about, n, None)) is not None), None)


async def list_tools(server):
    from mcp import ClientSession
    async with AsyncExitStack() as stack:
        read, write = await _streams(stack, server)
        session = await stack.enter_async_context(ClientSession(read, write))
        await session.initialize()
        tools = (await session.list_tools()).tools
    return [{"name": t.name, "description": (t.description or "").strip(), "read_only": _says(t, "readOnlyHint", "read_only_hint"),
             "inputs": getattr(t, "inputSchema", None) or getattr(t, "input_schema", None) or {}} for t in tools]


def reason(e):
    """The first real problem inside the groups that async code wraps errors in."""
    while getattr(e, "exceptions", None):
        e = e.exceptions[0]
    if isinstance(e, (TimeoutError, asyncio.TimeoutError)):
        return "It didn't answer in time."
    if isinstance(e, FileNotFoundError):
        return "The program that runs it isn't on this computer."
    return f"{type(e).__name__}: {e}"[:500]


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    server = {}
    try:
        server = server_settings(request["type"], request["attributes"], request["key"], request.get("defs"))
        answer = {"server": server} if request.get("only") == "server" else {"name": server["name"], "tools": asyncio.run(asyncio.wait_for(list_tools(server), TIMEOUT))}
    except BaseException as e:  # noqa: BLE001 -- async code can raise groups that aren't Exceptions
        missing = missing_keys(server)
        answer = {"error": f"{', '.join(missing)} is still empty." if missing
                  else ("It didn't accept the key. Check that the key is right and may do this." if server.get("headers_env") else "It needs a key.") if turned_away(server) else reason(e)}
    sys.__stdout__.write(PREFIX + json.dumps(answer) + "\n")
    sys.__stdout__.flush()
    os._exit(0)  # a server that won't stop must not keep this process


if __name__ == "__main__":
    main()
