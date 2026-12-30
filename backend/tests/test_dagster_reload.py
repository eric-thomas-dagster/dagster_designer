"""After a save, the running Dagster is reloaded in the background: once, only for real changes, never under a run."""
import json
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import pytest

from app.api import dagster_webserver as web
from app.services import dagster_reload as reload


@pytest.fixture
def dagster(tmp_path, monkeypatch):
    """A project folder and a stand-in for its running Dagster that counts reloads."""
    state = {"reloads": 0, "active": [], "dir": tmp_path / "proj"}
    (state["dir"] / "defs").mkdir(parents=True)
    (state["dir"] / "defs" / "defs.yaml").write_text("a: 1", encoding="utf-8")

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["query"]
            if "reloadRepositoryLocation" in q:
                state["reloads"] += 1
                data = {}
            elif "runsOrError" in q:
                data = {"runsOrError": {"results": state["active"]}}
            else:
                data = {"workspaceOrError": {"locationEntries": [{"name": "loc", "loadStatus": "LOADED"}]}}
            body = json.dumps({"data": data}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setattr(web, "_project_path_for_id", lambda pid: state["dir"])
    # Only for "p": a reload another test left waiting would be counted here too.
    monkeypatch.setattr(web, "resolve_local_graphql_port", lambda pid: server.server_port if pid == "p" else 0)
    monkeypatch.setattr(reload, "QUIET_SECONDS", 0.2)
    monkeypatch.setattr(reload, "BUSY_SECONDS", 0.1)
    reload.note_started("p", reload.fingerprint(state["dir"]))
    yield state
    state["active"] = []
    settle()
    server.shutdown()
    reload._loaded.clear()


def settle():
    end = time.time() + 10
    while "p" in reload._last_asked and time.time() < end:
        time.sleep(0.02)
    assert "p" not in reload._last_asked


def edit(state, text):
    (state["dir"] / "defs" / "defs.yaml").write_text(text, encoding="utf-8")


def test_quick_saves_become_one_reload(dagster):
    for i in range(4):
        edit(dagster, f"a: {i + 2}")
        reload.project_checked("p")
    settle()
    assert dagster["reloads"] == 1


def test_nothing_changed_means_no_reload(dagster):
    edit(dagster, "a: 1")  # written again, same content
    (dagster["dir"] / "defs" / ".local_defs_state").mkdir()
    (dagster["dir"] / "defs" / ".local_defs_state" / "x.json").write_text("{}", encoding="utf-8")
    reload.project_checked("p")
    settle()
    assert dagster["reloads"] == 0


def test_a_removed_step_counts_as_a_change(dagster):
    (dagster["dir"] / "defs" / "defs.yaml").unlink()
    reload.project_checked("p")
    settle()
    assert dagster["reloads"] == 1


def test_waits_for_a_run_to_finish(dagster):
    dagster["active"] = [{"runId": "r"}]
    edit(dagster, "a: 2")
    reload.project_checked("p")
    time.sleep(0.8)
    assert dagster["reloads"] == 0
    dagster["active"] = []
    settle()
    assert dagster["reloads"] == 1


def test_dagster_not_running_is_left_alone(dagster, monkeypatch):
    monkeypatch.setattr(web, "resolve_local_graphql_port", lambda pid: 0)
    edit(dagster, "a: 2")
    reload.project_checked("p")
    settle()
    assert dagster["reloads"] == 0


def test_only_a_check_that_passed_triggers_it(monkeypatch):
    from app.services import asset_introspection_service as ais

    asked = []
    monkeypatch.setattr(reload, "project_checked", asked.append)
    ais.record_last_run_result("p", False, "broken")
    assert asked == []
    ais.record_last_run_result("p", True, None)
    assert asked == ["p"]
