"""Signing in to Gmail, Google Calendar and Google Drive, with a client the person made at Google."""
import json
import sys
from types import SimpleNamespace as NS

import pytest
from fastapi import HTTPException

from app.api import connections as api
from app.services import agent_tools, google_app, key_help, server_sign_in

ID = "made-up.apps.googleusercontent.com"
FORM = agent_tools.FORMS["gmail_sign_in"]


@pytest.fixture
def kept(tmp_path, monkeypatch):
    monkeypatch.setattr(server_sign_in, "KEPT", str(tmp_path / "sign-ins"))
    monkeypatch.delenv("DESIGNER_GOOGLE_CLIENT", raising=False)
    monkeypatch.setattr(google_app, "OWN", str(tmp_path / "google-client.json"))
    monkeypatch.setattr(google_app, "SHIPPED", tmp_path / "none.json")

    def keep(job, client_id=ID, scopes=None, endpoint="https://oauth2.googleapis.com/token"):
        folder = tmp_path / "sign-ins" / job
        folder.mkdir(parents=True)
        (folder / "client_info.json").write_text(json.dumps({"client_id": client_id, "client_secret": "s-" + job, "token_endpoint": endpoint}), encoding="utf-8")
        if scopes:
            (folder / "asked.json").write_text(json.dumps({"scopes": scopes}), encoding="utf-8")
        return NS(attributes={"oauth_dir": str(folder)})
    return keep


def ask(step=None, **typed):
    return api._google_client(FORM, api.SignInRequest(form="gmail_sign_in", **typed), step)


def test_the_first_one_needs_a_client(kept):
    for typed in ({}, {"client_id": ID}, {"client_id": "me@example.com", "client_secret": "x"}):
        with pytest.raises(HTTPException) as e:
            ask(**typed)
        assert e.value.status_code == 400
    assert ask(client_id=ID, client_secret="x") == {"client_id": ID, "client_secret": "x", "scopes": FORM["scopes"][agent_tools.LOOK]}


def test_the_next_one_uses_the_same_client_and_only_looks_unless_told(kept):
    kept("linear", client_id="other", endpoint="https://linear.app/token")
    assert server_sign_in.google_client() == {}
    kept("mail", scopes=FORM["scopes"][agent_tools.CHANGE])
    assert ask() == {"client_id": ID, "client_secret": "s-mail", "scopes": FORM["scopes"][agent_tools.LOOK]}
    assert ask(access=agent_tools.CHANGE)["scopes"] == FORM["scopes"][agent_tools.CHANGE]


def test_signing_in_again_asks_for_what_it_had(kept):
    step = kept("mail", scopes=FORM["scopes"][agent_tools.CHANGE])
    assert ask(step)["scopes"] == FORM["scopes"][agent_tools.CHANGE]
    assert ask(step, access=agent_tools.LOOK)["scopes"] == FORM["scopes"][agent_tools.LOOK]


def test_only_looking_never_asks_to_change_anything():
    for form in ("gmail_sign_in", "google_calendar_sign_in", "google_drive_sign_in"):
        looking, changing = (agent_tools.FORMS[form]["scopes"][k] for k in (agent_tools.LOOK, agent_tools.CHANGE))
        assert all(s.endswith((".readonly", ".freebusy")) for s in looking)
        assert set(looking) < set(changing)


def test_other_services_need_no_client(kept):
    assert api._google_client(agent_tools.FORMS["notion_sign_in"], api.SignInRequest(form="notion_sign_in"), None) is None


def test_the_help_says_to_mark_the_client_as_an_agent():
    assert any("AI-powered agent" in s for s in key_help.google("Gmail", "https://gmailmcp.googleapis.com/mcp/v1", 47821)["steps"])


def test_the_help_names_the_address_google_goes_back_to():
    for form in ("gmail_sign_in", "google_calendar_sign_in", "google_drive_sign_in"):
        about = agent_tools.FORMS[form]
        said = key_help.google(about["name"], about["sign_in"], server_sign_in.GOOGLE_PORT)
        assert any(f"http://localhost:{server_sign_in.GOOGLE_PORT}/callback" in s for s in said["steps"])


def test_the_client_reaches_the_library_and_the_secret_is_not_told(tmp_path, monkeypatch, kept):
    """The real script, against a stand-in for the library's sign-in."""
    package = tmp_path / "lib" / "dagster_community_components" / "resources" / "mcp_oauth_login"
    package.mkdir(parents=True)
    for folder in (package, package.parent, package.parent.parent):
        (folder / "__init__.py").write_text("", encoding="utf-8")
    (package / "__main__.py").write_text(
        "import json, os, webbrowser\n"
        "def sign_in(url, folder, redirect_port, **google):\n"
        "    os.makedirs(folder)\n"
        "    json.dump({'port': redirect_port, **google}, open(os.path.join(folder, 'got.json'), 'w'))\n"
        "    return {'metadata': {'token_endpoint': 't'}}\n"
        "async def _hmo_list_tools_async(*a): return ['search']\n", encoding="utf-8")
    import os
    import time
    monkeypatch.setattr(server_sign_in, "project_subprocess_env", lambda folder: {**os.environ, "PYTHONPATH": str(tmp_path / "lib")})
    google = {"client_id": ID, "client_secret": "very-secret", "scopes": ["a"]}
    job = server_sign_in.start(sys.executable, tmp_path, FORM["sign_in"], lambda: None, google)
    for _ in range(100):
        now = server_sign_in.status(job)
        if now["state"] in ("done", "error"):
            break
        time.sleep(0.1)
    assert now["state"] == "done", now
    assert "very-secret" not in json.dumps(now)
    folder = tmp_path / "sign-ins" / job
    assert json.loads((folder / "got.json").read_text(encoding="utf-8")) == {"port": server_sign_in.GOOGLE_PORT, **google}
    assert json.loads((folder / "asked.json").read_text(encoding="utf-8")) == {"scopes": ["a"]}


def test_every_sign_in_asks_for_a_name_of_its_own():
    for form, about in agent_tools.FORMS.items():
        if "sign_in" in about or form == "github_server":
            name = next(f for f in about["fields"] if f["name"] == "resource_key")
            assert name["required"] and not name["more"], form


def test_a_sign_in_that_may_only_look_is_known(kept):
    for form in ("gmail_sign_in", "google_calendar_sign_in", "google_drive_sign_in"):
        scopes = agent_tools.FORMS[form]["scopes"]
        assert agent_tools._may_change(form, kept(form + "_look", scopes=scopes[agent_tools.LOOK]).attributes) is False
        assert agent_tools._may_change(form, kept(form + "_change", scopes=scopes[agent_tools.CHANGE]).attributes) is True
    assert agent_tools._may_change("gmail_sign_in", kept("older").attributes) is None
    assert agent_tools._may_change("notion_sign_in", kept("wiki", scopes=["x"]).attributes) is None


CALENDAR = agent_tools.FORMS["google_calendar_sign_in"]


def calendar(step=None, **typed):
    return api._google_client(CALENDAR, api.SignInRequest(form="google_calendar_sign_in", **typed), step)


def ours(tmp_path, client_id="designer.apps.googleusercontent.com", **more):
    (tmp_path / "google-client.json").write_text(json.dumps({"installed": {"client_id": client_id, "client_secret": "d"}, **more}), encoding="utf-8")


def built_in(kept, tmp_path, job):
    step = kept(job, client_id="designer.apps.googleusercontent.com")
    (tmp_path / "sign-ins" / job / "asked.json").write_text(json.dumps({"scopes": CALENDAR["scopes"][agent_tools.LOOK], "built_in": True}), encoding="utf-8")
    return step


def test_designers_own_app_needs_nothing_from_the_person(kept, tmp_path):
    with pytest.raises(HTTPException):
        calendar()
    ours(tmp_path)
    assert calendar() == {"client_id": "designer.apps.googleusercontent.com", "client_secret": "d", "scopes": CALENDAR["scopes"][agent_tools.LOOK], "built_in": True}
    assert google_app.client("google_calendar_sign_in")["verified"] is False
    ours(tmp_path, verified=True)
    assert google_app.client("google_calendar_sign_in")["verified"] is True


def test_an_app_of_the_persons_own_does_for_every_google_service(kept, tmp_path):
    ours(tmp_path)
    assert all(google_app.client(f"{s}_sign_in") for s in ("gmail", "google_drive", "google_calendar")) and google_app.client("notion_sign_in") is None


def test_designers_own_app_is_never_used_for_mail(kept, tmp_path):
    ours(tmp_path)
    (tmp_path / "google-client.json").rename(tmp_path / "none.json")  # the one that ships
    built_in(kept, tmp_path, "cal")  # an earlier calendar sign-in must not lend its client to Gmail
    assert google_app.client("gmail_sign_in") is None and server_sign_in.google_client() == {}
    with pytest.raises(HTTPException):
        ask()


def test_a_client_of_ones_own_still_works(kept, tmp_path):
    ours(tmp_path)
    assert calendar(client_id=ID, client_secret="x") == {"client_id": ID, "client_secret": "x", "scopes": CALENDAR["scopes"][agent_tools.LOOK]}
    with pytest.raises(HTTPException):
        calendar(own_client=True)
    step = kept("mail", scopes=CALENDAR["scopes"][agent_tools.LOOK])
    assert calendar(own_client=True)["client_id"] == ID
    assert "built_in" not in calendar(step) and calendar(step)["client_id"] == ID  # signing in again keeps its client


def test_signing_in_again_takes_todays_app(kept, tmp_path):
    step = built_in(kept, tmp_path, "cal")
    ours(tmp_path, client_id="newer.apps.googleusercontent.com")
    assert calendar(step)["client_id"] == "newer.apps.googleusercontent.com"
    (tmp_path / "google-client.json").write_text("not json", encoding="utf-8")
    assert calendar(step)["client_id"] == "designer.apps.googleusercontent.com"


def test_an_api_that_is_off_is_named(tmp_path, monkeypatch):
    import importlib.util
    from pathlib import Path
    spec = importlib.util.spec_from_file_location("sign_in_script", Path(server_sign_in.__file__).parents[2] / "scripts" / "sign_in_to_server.py")
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    (tmp_path / "tokens.json").write_text('{"access_token": "k"}', encoding="utf-8")
    tools = [{"name": "create_event", "inputSchema": {"required": ["start"]}}, {"name": "list_calendars", "annotations": {"readOnlyHint": True}}]
    off = ("Calendar MCP API has not been used in project 123 before or it is disabled. Enable it by visiting "
           "https://console.developers.google.com/apis/api/calendarmcp.googleapis.com/overview?project=123 then retry.")
    said = {"text": off, "status": 403}

    def ask(url, key, method, params):
        if method == "tools/list":
            return said["status"], {"result": {"tools": tools}}
        assert params["name"] == "list_calendars"
        return 403, {"result": {"isError": True, "content": [{"text": said["text"]}]}}
    monkeypatch.setattr(script, "ask", ask)
    reason = script.googles_reason("https://x", str(tmp_path))
    assert "Calendar MCP API isn't turned on" in reason
    assert "https://console.cloud.google.com/apis/library/calendarmcp.googleapis.com?project=123" in reason
    said["status"] = 401
    assert "Use this client for an AI-powered agent" in script.googles_reason("https://x", str(tmp_path))
    said["status"] = 403
    said["text"] = "Something else"
    assert script.googles_reason("https://x", str(tmp_path)) == "Something else"
    said["status"] = 200
    assert script.googles_reason("https://x", str(tmp_path)) is None
    assert script.googles_reason("https://x", str(tmp_path / "gone")) is None
