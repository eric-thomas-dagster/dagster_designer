"""Puts a finished sign-in where a Dagster+ deployment can read and renew it, with dg's own uploader.

Runs in the project's own Python. The request comes in as JSON on standard input ({url, token, organization, deployment, folder,
key, server}), so no token is ever on a command line. It prints DONE with {} or {error}.
"""
import json
import sys
import tempfile
import uuid
from pathlib import Path

DONE = "@@DONE "


def keep(request):
    from dagster_dg_cli.utils.plus.defs_state_storage import DagsterPlusCliDefsStateStorage
    from dagster_rest_resources.gql_client import DagsterPlusGraphQLClient

    folder = Path(request["folder"])
    blob = {"mcp_url": request["server"]}
    for name in ("client_info.json", "tokens.json"):
        blob.update(json.loads((folder / name).read_text(encoding="utf-8")))
    if not blob.get("refresh_token"):
        raise RuntimeError("This service's sign-in can't be renewed, so it would stop working on Dagster+ within hours.")
    to = {k: request[k] for k in ("url", "organization", "deployment")} | {"api_token": request["token"]}
    storage = DagsterPlusCliDefsStateStorage(graphql_client=DagsterPlusGraphQLClient(**to), **to)
    with tempfile.TemporaryDirectory() as tmp:
        file = Path(tmp) / "sign_in.json"
        file.write_text(json.dumps(blob), encoding="utf-8")
        storage.upload_state_from_path(request["key"], str(uuid.uuid4()), file)


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    try:
        keep(request)
        answer = {}
    except Exception as e:  # noqa: BLE001 -- said on the form
        status = 401 if type(e).__name__ == "DagsterPlusUnauthorizedError" else getattr(getattr(e, "response", None), "status_code", None)
        answer = {"error": (str(e) or type(e).__name__).replace(request["token"], "***")[:500], "status": status}
    sys.__stdout__.write(DONE + json.dumps(answer) + "\n")


if __name__ == "__main__":
    main()
