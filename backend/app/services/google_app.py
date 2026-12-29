"""Designer's own app at Google, so people can sign in without making a client there first.

Google has to approve an app for each kind of data. Until it has, people see a warning and only 100 can ever sign in, so
the one that ships covers only the services listed here. A client of the person's own on this computer does for all of them.

The client is the file Google offers for a "Desktop app" client. Google doesn't treat the secret in it as one: it ships
with the app (https://developers.google.com/identity/protocols/oauth2#installed). Add `"verified": true` to it once Google
has approved the app.
"""
import json
import os
from pathlib import Path
from typing import Any

SERVICES = {"google_calendar_sign_in"}
ALL = SERVICES | {"gmail_sign_in", "google_drive_sign_in"}
SHIPPED = Path(__file__).resolve().parents[1] / "google-client.json"
OWN = "~/.dagster-designer/google-client.json"  # for trying another one, and before it ships


def client(form: str) -> dict[str, Any] | None:
    """{client_id, client_secret, verified} for this sign-in, or None: then the person's own client is needed."""
    if form not in ALL:
        return None
    for file in (os.environ.get("DESIGNER_GOOGLE_CLIENT"), OWN, SHIPPED if form in SERVICES else None):
        try:
            kept = json.loads(Path(file).expanduser().read_text(encoding="utf-8")) if file else {}
            found = kept.get("installed") or kept.get("web") or {}
            if found.get("client_id") and found.get("client_secret"):
                return {"client_id": found["client_id"], "client_secret": found["client_secret"], "verified": kept.get("verified") is True}
        except (OSError, ValueError, AttributeError):
            continue
    return None
