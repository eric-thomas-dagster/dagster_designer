"""Signs in to an online MCP server through the browser, using the component library's own sign-in, and lists its tools.

Runs in the project's own Python. The request comes in as JSON ({url, folder, port}, and for Google
{client_id, client_secret, scopes, built_in}). It prints LINK with the page to open,
then DONE with {tools} or {error}. Keys are written to the folder and never printed.
"""
import asyncio
import importlib
import json
import os
import sys
import webbrowser

LINK, DONE = "@@LINK ", "@@DONE "


def say(prefix, value):
    sys.__stdout__.write(prefix + json.dumps(value) + "\n")
    sys.__stdout__.flush()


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
        if google:
            with open(os.path.join(request["folder"], "asked.json"), "w", encoding="utf-8") as f:
                json.dump({"scopes": google["scopes"], **({"built_in": True} if request.get("built_in") else {})}, f)
        tools = asyncio.run(login._hmo_list_tools_async(request["url"], request["folder"], about["metadata"]["token_endpoint"]))
        say(DONE, {"tools": sorted(tools)})
    except BaseException as e:  # noqa: BLE001 -- async code can raise groups that aren't Exceptions
        while getattr(e, "exceptions", None):
            e = e.exceptions[0]
        say(DONE, {"error": (str(e) or type(e).__name__)[:500]})
    os._exit(0)


if __name__ == "__main__":
    main()
