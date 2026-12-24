"""Connects Claude Desktop (which starts a program and talks over its input and output) to the running Dagster Designer.

Designer copies this file into its data folder and points Claude Desktop at it: `python mcp_bridge.py <address>`.
Standard library only, so any Python runs it. It holds no state: each line in is one request to Designer, each answer is
one line out, and requests run side by side so a slow one doesn't hold up the rest.
"""

import json
import sys
import threading
import urllib.error
import urllib.request

NOT_RUNNING = "Dagster Designer isn't running. Open it, then try again."
_out = threading.Lock()


def headers_for(msg: dict) -> dict:
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
    version = (params.get("_meta") or {}).get("io.modelcontextprotocol/protocolVersion")
    if version:
        headers["MCP-Protocol-Version"] = version
        headers["Mcp-Method"] = msg.get("method", "")
        if params.get("name"):
            headers["Mcp-Name"] = params["name"]
    return headers


def answer(url: str, line: str) -> "str | None":
    """Designer's reply to one message, as one line (None when there is nothing to send back)."""
    try:
        msg = json.loads(line)
    except ValueError:
        return json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Not valid JSON"}})
    request = urllib.request.Request(url, data=line.encode("utf-8"), headers=headers_for(msg), method="POST")
    try:
        with urllib.request.urlopen(request, timeout=600) as r:
            body = r.read()
    except urllib.error.HTTPError as e:
        body = e.read()
    except OSError:
        body = json.dumps({"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32000, "message": NOT_RUNNING}}).encode()
    if "id" not in msg or not body:
        return None
    try:
        return json.dumps(json.loads(body))
    except ValueError:
        return json.dumps({"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32000, "message": "Designer gave an unreadable answer"}})


def main() -> None:
    url = sys.argv[1]
    # Pipes are cp1252 on Windows unless told otherwise.
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")

    def one(line: str) -> None:
        reply = answer(url, line)
        if reply is not None:
            with _out:
                sys.stdout.write(reply + "\n")
                sys.stdout.flush()

    for line in sys.stdin:
        if line.strip():
            threading.Thread(target=one, args=(line,)).start()


if __name__ == "__main__":
    main()
