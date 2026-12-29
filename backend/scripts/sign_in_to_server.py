"""Signs in to an online MCP server through the browser, using the component library's own sign-in, and lists its tools.

Runs in the project's own Python. The request comes in as JSON ({url, folder, port}, and for Google
{client_id, client_secret, scopes, built_in}). It prints LINK with the page to open,
SIGNED when the person is through,
then DONE with {tools} or {error}. Keys are written to the folder and never printed.
"""
import asyncio
import importlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
import webbrowser

LINK, SIGNED, DONE = "@@LINK ", "@@SIGNED ", "@@DONE "


def say(prefix, value):
    sys.__stdout__.write(prefix + json.dumps(value) + "\n")
    sys.__stdout__.flush()


def ask(url, key, method, params):
    """One question to the server: its HTTP status and its answer, also when the status says no."""
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8")
    request = urllib.request.Request(url, data=body, headers={
        "Authorization": "Bearer " + key, "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(request, timeout=20) as reply:
            return reply.status, json.loads(reply.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def googles_reason(url, folder):
    """Why Google said no. It lists its tools with a 403 and no reason; only using one of them tells."""
    try:
        with open(os.path.join(folder, "tokens.json"), encoding="utf-8") as f:
            key = json.load(f)["access_token"]
        status, answer = ask(url, key, "tools/list", {})
        if status < 400:
            return None
        if status == 401:  # the key is a minute old, so it's the app Google turns away and not the key
            return ("Google signed you in, but won't let this app use the account, because the app isn't marked as one for AI agents. "
                    "Its owner can fix that at https://console.cloud.google.com/auth/clients: open the client, "
                    "tick \"Use this client for an AI-powered agent\" and save. Then sign in again.")
        look = next(t["name"] for t in answer["result"]["tools"]
                    if (t.get("annotations") or {}).get("readOnlyHint") and not (t.get("inputSchema") or {}).get("required"))
        _, answer = ask(url, key, "tools/call", {"name": look, "arguments": {}})
        if not answer["result"].get("isError"):
            return None
        text = answer["result"]["content"][0]["text"]
    except Exception:  # noqa: BLE001 -- the first error is shown instead
        return None
    off = re.match(r"(.+?) has not been used in project (\S+) before or it is disabled", text)
    if off:
        api = re.search(r"/api/([\w.-]+)", text)
        page = f" at https://console.cloud.google.com/apis/library/{api[1]}?project={off[2]}" if api else ""
        return (f"You're signed in, but {off[1]} isn't turned on for the Google project this sign-in uses. "
                f"Its owner can turn it on{page}. Wait a few minutes after that, then sign in again.")
    return text


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    google = {k: request[k] for k in ("client_id", "client_secret", "scopes") if k in request}
    try:
        login = importlib.import_module("dagster_community_components.resources.mcp_oauth_login.__main__")
        opened = webbrowser.open

        def open_page(url, *a, **k):
            say(LINK, url)
            return opened(url, *a, **k)
        login.webbrowser.open = open_page
        about = login.sign_in(request["url"], request["folder"], redirect_port=request["port"], **google)
        say(SIGNED, True)
        if google:
            with open(os.path.join(request["folder"], "asked.json"), "w", encoding="utf-8") as f:
                json.dump({"scopes": google["scopes"], **({"built_in": True} if request.get("built_in") else {})}, f)
        try:
            tools = asyncio.run(login._hmo_list_tools_async(request["url"], request["folder"], about["metadata"]["token_endpoint"]))
        except Exception:
            reason = googles_reason(request["url"], request["folder"]) if google else None
            if not reason:
                raise
            raise RuntimeError(reason) from None
        with open(os.path.join(request["folder"], "tools.json"), "w", encoding="utf-8") as f:
            json.dump(sorted(tools), f)
        say(DONE, {"tools": sorted(tools)})
    except BaseException as e:  # noqa: BLE001 -- async code can raise groups that aren't Exceptions
        while getattr(e, "exceptions", None):
            e = e.exceptions[0]
        say(DONE, {"error": (str(e) or type(e).__name__)[:500]})
    os._exit(0)


if __name__ == "__main__":
    main()
