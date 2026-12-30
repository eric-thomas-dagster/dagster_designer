"""Google's Antigravity CLI (`agy`) as Designer's own AI.

Its terms let another program start it, and give it an agent and tools of its own (MCP), but not use it as a bare model that is asked again
for every step. So one piece of work is one conversation: `agy` runs it, and gets Designer's tools over MCP. A call of one waits here until
the loop that does the work (program_worker, program_planner, the Dagster+ chat) has done it, so those loops stay as they are.

The agent has none of agy's own tools: no files, no shell, no web. What is left (`manage_task`, and reading what our server offers) reaches nothing."""

import asyncio
import json
import os
import re
import secrets
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from .genie_service import GenieError
from .mcp_protocol import McpServer, _text

_NAME = "dagster-designer"
_SERVER = "designer"
_ASK_CHARS = 150_000  # it cuts a message off at about 190,000 bytes, without saying so
_ANSWER_BYTES = 8_000  # and a tool's answer at about 10,000
_LINE_LIMIT = 16 * 1024 * 1024
_RULE = "You answer an app. The app's instructions are in its message. Use only the app's own tools, and only when it lists some. Think briefly."
_MORE = {"name": "rest_of_answer", "description": "The next part of an answer that was too long, by the number it ended with.",
         "input_schema": {"type": "object", "properties": {"number": {"type": "integer"}}, "required": ["number"]}}


class _Offered:
    def __init__(self, tool: dict[str, Any]):
        self.name, self.tool = tool["name"], tool

    def listing(self) -> dict[str, Any]:
        return {"name": self.name, "description": self.tool.get("description", ""), "inputSchema": self.tool.get("input_schema") or {"type": "object", "properties": {}}}


class _Bridge(McpServer):
    """Hands each call to the session and waits for its answer."""

    def __init__(self, session: "Session", tools: list[dict[str, Any]]):
        super().__init__(_SERVER, "Dagster Designer", "1", "", [])
        self.session, self.tools = session, {t["name"]: _Offered(t) for t in tools}  # type: ignore[assignment]

    async def _call(self, tool: Any, args: dict[str, Any]) -> dict[str, Any]:
        return _text(await self.session._called(tool.name, args))


def agent_file(tools: list[dict[str, Any]], address: str, secret: str, instructions: str = _RULE) -> str:
    about: dict[str, Any] = {"name": _NAME, "description": "Answers Dagster Designer.", "mainAgent": True, "subagent": False, "tools": [],
                             # Without these it would get agy's own tools, the person's rules and the servers connected to their agy.
                             "excludeDefaultComponents": True, "inheritCustomizations": False, "inheritMcp": False}
    if tools:
        about["mcpServers"] = [{"name": _SERVER, "serverUrl": address, "timeoutSeconds": 3600, "headers": {"Authorization": f"Bearer {secret}"},
                                "tools": {t["name"]: {"eager": True} for t in tools}}]
    # A line that starts with "# " would become a section of its own, also a comment in code.
    body = re.sub(r"(?m)^(#+ )", r"\\\1", instructions)
    return "---\n" + "".join(f"{k}: {json.dumps(v)}\n" for k, v in about.items()) + f"---\n\n# Instructions\n\n{body}\n"


def _pieces(text: str) -> list[str]:
    out, part, size = [], [], 0
    for char in text:
        n = len(char.encode("utf-8", "replace"))
        if size + n > _ANSWER_BYTES:
            out.append("".join(part))
            part, size = [], 0
        part.append(char)
        size += n
    return [*out, "".join(part)]


class Session:
    """One conversation with agy. `next` gives what it wants now, in the Anthropic Messages shape."""

    def __init__(self) -> None:
        self.happened: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()
        self.waiting: dict[str, asyncio.Future] = {}
        self.usage: dict[str, int] = {}
        self.rest: list[tuple[str, bool]] = []  # a piece of a long answer, and whether another follows
        self.offered: set[str] = set()
        self.proc: asyncio.subprocess.Process | None = None
        self.server: asyncio.Server | None = None
        self.folder: tempfile.TemporaryDirectory | None = None
        self.reader: asyncio.Task | None = None
        self.secret = secrets.token_urlsafe(24)

    async def start(self, command: list[str], prompt: str, tools: list[dict[str, Any]], env: dict[str, str]) -> None:
        tools = [*tools, _MORE] if tools else []
        self.bridge = _Bridge(self, tools)
        address = ""
        if tools:
            self.server = await asyncio.start_server(self._serve, "127.0.0.1", 0, limit=_LINE_LIMIT)
            address = f"http://127.0.0.1:{self.server.sockets[0].getsockname()[1]}/mcp"
        self.folder = tempfile.TemporaryDirectory(prefix="designer_ai_", ignore_cleanup_errors=True)
        agents = Path(self.folder.name) / ".agents" / "agents"
        agents.mkdir(parents=True)
        long = len(prompt.encode("utf-8", "replace")) > _ASK_CHARS
        file = agents / f"{_NAME}.md"
        file.write_text(agent_file(tools, address, self.secret, f"{_RULE}\n\nThe app's message:\n\n{prompt}" if long else _RULE), encoding="utf-8")
        file.chmod(0o600)
        said = "Do what the app's message in your instructions asks." if long else prompt
        # Only these tools may run without asking. Nothing here approves anything else.
        settings = {"permissions": {"allow": [f"mcp({_SERVER}/*)"] if tools else [], "deny": ["command(*)", "write_file(*)", "read_file(*)", "read_url(*)", "execute_url(*)"]}}
        self.proc = await asyncio.create_subprocess_exec(
            *command, "--no-server", "--disable-slash-commands", "--agent", _NAME, "--settings", json.dumps(settings),
            "--input-format", "stream-json", "--output-format", "stream-json", cwd=self.folder.name, env=env, limit=_LINE_LIMIT,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        self.reader = asyncio.create_task(self._read())
        assert self.proc.stdin
        try:
            self.proc.stdin.write((json.dumps({"event": "user", "message": {"content": said}}) + "\n").encode("utf-8"))
            await self.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass  # it stopped at once, and `_read` says why

    async def _read(self) -> None:
        assert self.proc and self.proc.stdout and self.proc.stderr
        complaints = asyncio.create_task(self.proc.stderr.read())
        ended = False
        async for raw in self.proc.stdout:
            try:
                event = json.loads(raw)
            except ValueError:
                continue
            step, result = event.get("step_update") or {}, event.get("result")
            if step.get("usage"):
                used = step["usage"]
                cached = int(used.get("cache_read_tokens") or 0)
                for key, count in (("input_tokens", int(used.get("input_tokens") or 0)), ("cache_read_input_tokens", cached),
                                   ("output_tokens", int(used.get("output_tokens") or 0) + int(used.get("thinking_tokens") or 0))):
                    self.usage[key] = self.usage.get(key, 0) + count
            if isinstance(result, dict) and not ended:
                ended = True
                ok = result.get("status") == "SUCCESS"
                self.happened.put_nowait(("said", str(result.get("response") or "").strip()) if ok else ("failed", str(result.get("error") or result.get("status"))))
        said = (await complaints).decode("utf-8", "replace").strip()
        if not ended:
            self.happened.put_nowait(("failed", said[-300:] or "it stopped without an answer"))

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """Just enough HTTP for agy on this computer. The secret keeps every other program out."""
        try:
            while line := await reader.readline():
                method = line.split(b" ", 1)[0]
                headers: dict[str, str] = {}
                while (line := await reader.readline()).strip():
                    key, _, value = line.decode("latin-1").partition(":")
                    headers[key.strip().lower()] = value.strip()
                body = await reader.readexactly(int(headers.get("content-length") or 0))
                if not secrets.compare_digest(headers.get("authorization", "").encode(), f"Bearer {self.secret}".encode()):
                    status, answer = 401, None
                elif method != b"POST":
                    status, answer = 405, None
                else:
                    reply = await self.bridge.handle(body, headers)
                    status, answer = reply.status, reply.body
                data = b"" if answer is None else json.dumps(answer).encode("utf-8")
                writer.write(f"HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n".encode() + data)
                await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError, ValueError):
            pass
        finally:
            writer.close()

    async def _called(self, name: str, args: dict[str, Any]) -> str:
        if name == _MORE["name"]:
            number = args.get("number")
            return self._part(number) if isinstance(number, int) and 0 <= number < len(self.rest) else "There is no such part."
        if name not in self.offered:
            return f"That can't be used now. Use {' or '.join(sorted(self.offered))}."
        id_ = f"agy_{secrets.token_hex(6)}"
        self.waiting[id_] = asyncio.get_running_loop().create_future()
        self.happened.put_nowait(("call", {"type": "tool_use", "id": id_, "name": name, "input": args}))
        first, *more = _pieces(await self.waiting[id_])
        if not more:
            return first
        at = len(self.rest)
        self.rest += [(text, n < len(more)) for n, text in enumerate(more, 1)]
        return first + self._goes_on(at)

    def _goes_on(self, number: int) -> str:
        return f"\n(this answer goes on: call {_MORE['name']} with number {number})"

    def _part(self, number: int) -> str:
        text, goes_on = self.rest[number]
        return text + (self._goes_on(number + 1) if goes_on else "")

    def answer(self, results: list[dict[str, Any]]) -> None:
        for r in results:
            future = self.waiting.get(r.get("tool_use_id") or "")
            if future and not future.done():
                future.set_result(str(r.get("content") or ""))

    async def next(self, offered: set[str], timeout: float) -> tuple[str, Any]:
        self.offered = offered
        return await asyncio.wait_for(self.happened.get(), timeout)

    def used(self) -> dict[str, int]:
        """Since the last time it was asked."""
        now, self.usage = self.usage, {}
        return now

    async def close(self) -> None:
        for future in self.waiting.values():
            if not future.done():
                future.set_result("The work was stopped.")
        if self.server:
            self.server.close()
        if self.proc and self.proc.returncode is None:
            self.proc.terminate()
            try:
                await asyncio.wait_for(self.proc.wait(), 3)
            except asyncio.TimeoutError:
                self.proc.kill()
                await self.proc.wait()
        if self.reader:
            self.reader.cancel()
        if self.folder:
            self.folder.cleanup()


async def respond(prompt: str, tools: list[dict[str, Any]], results: list[dict[str, Any]], talk: dict[str, Any] | None, *, timeout: float) -> dict[str, Any]:
    """The next thing agy says or asks for. `talk` keeps the conversation between two calls; whoever passes it calls `done` with it."""
    from . import ai_program

    started, kept = time.monotonic(), talk if talk is not None else {}
    session: Session | None = kept.get("session")
    offered = {t["name"] for t in tools}
    keep = False
    try:
        if session:
            session.answer(results)
        else:
            session = kept["session"] = Session()
            await session.start(ai_program.command("agy"), prompt, tools, ai_program._environment("agy"))
        try:
            kind, what = await session.next(offered, max(timeout - (time.monotonic() - started), 1.0))
        except asyncio.TimeoutError:
            keep = talk is not None  # asked again, it goes on waiting for the same answer
            raise ai_program.TooSlow(f"{ai_program.name('agy')} took too long to answer. Try again, or choose another AI in Settings.")
        if kind == "failed":
            raise ai_program.trouble("agy", what)
        ai_program._SIGNED_IN["agy"] = (time.monotonic(), True)
        keep = talk is not None and kind == "call"
        content = [what] if kind == "call" else [{"type": "text", "text": what}] if what else []
        return {"content": content, "stop_reason": "tool_use" if kind == "call" else "end_turn", "usage": session.used()}
    finally:
        if not keep:
            await done(kept)


async def done(talk: dict[str, Any]) -> None:
    session = talk.pop("session", None)
    if session:
        await session.close()
