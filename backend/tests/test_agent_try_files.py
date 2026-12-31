"""Charts and files an agent makes while it is tried: kept with the try, and nothing else can be read through it."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace as C

from fastapi.testclient import TestClient

from app.main import app
from app.services import agent_try

sys.path.insert(0, str(agent_try.SCRIPT.parent))
import try_agent  # noqa: E402


def test_they_can_be_opened_and_nothing_else(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_try, "_files", {})
    monkeypatch.setattr(agent_try, "_tries", {})
    job = {"id": "j1", "state": "running", "steps": {}, "error": None, "process": None, "talks": {}, "kept": {}, "project": "p"}
    folder = Path(agent_try._folder_for_files(job)) / "run1"
    folder.mkdir()
    (folder / "a_sales.png").write_bytes(b"png")
    (folder / "b_page.html").write_text("<script>")
    (tmp_path / "secret").write_text("no")
    entry = lambda i, name, kind, path: {"file_id": i, "name": name, "media_type": kind, "path": str(path)}  # noqa: E731
    (folder / "manifest.json").write_text(json.dumps([entry("a", "sales.png", "image/png", folder / "a_sales.png"), entry("b", "page.html", "text/html", folder / "b_page.html"),
                                                      entry("c", "secret", "text/plain", tmp_path / "secret")]))
    agent_try.take(job, {"finished": True, "ok": True})
    assert job["files"] == [{"id": "a", "name": "sales.png", "type": "image/png"}, {"id": "b", "name": "page.html", "type": "text/html"}]
    web = TestClient(app)
    shown, saved = (web.get(f"/api/v1/agents/try/j1/files/{i}") for i in "ab")
    assert shown.content == b"png" and shown.headers["content-disposition"].startswith("inline")
    assert saved.headers["content-disposition"].startswith("attachment")
    assert web.get("/api/v1/agents/try/j1/files/c").status_code == 404
    agent_try._forget_all()
    assert not folder.exists() and web.get("/api/v1/agents/try/j1/files/a").status_code == 404


def test_what_a_try_draws_goes_with_the_try(monkeypatch, tmp_path):
    made = {}

    class Tool:
        model_fields = {"files_dir": 1, "name": 1}

        def __init__(self, **given):
            made.update(given)

        def build_defs(self, here):
            return C(resources={"files": self})

    monkeypatch.setattr(try_agent, "library_class", lambda name: Tool)
    component = {"key": "files", "type": "x.Tool", "attributes": {"files_dir": "~/.dagster_agent_files", "name": "n"}}
    assert set(try_agent.resources_for({"files"}, [component], str(tmp_path))) == {"files"} and made == {"files_dir": str(tmp_path), "name": "n"}
    try_agent.resources_for({"files"}, [component])
    assert made["files_dir"] == "~/.dagster_agent_files"


def test_a_new_agent_can_look_at_the_runs_before_it_is_added():
    asks = {"steps": [{"id": "answer", "mcp_servers": [{"name": "runs_lookup", "server_resource_key": "runs_lookup"}]}]}
    [tool] = agent_try.runs_tool(C(root_module="shop"), asks, set())
    assert tool["key"] == "runs_lookup" and tool["attributes"]["definitions_module"] == "shop.definitions"
    assert "definitions_module" not in agent_try.runs_tool(C(root_module="shop", is_imported=True), asks, set())[0]["attributes"]
    assert agent_try.runs_tool(C(root_module="shop"), asks, {"runs_lookup"}) == [] == agent_try.runs_tool(C(), {"steps": []}, set())


def test_the_tool_that_looks_at_the_runs_finds_them(tmp_path):
    assert agent_try.env_of(tmp_path, {}).get("DAGSTER_HOME") != str(tmp_path / ".designer_dagster_home")
    (tmp_path / ".designer_dagster_home").mkdir()
    env = agent_try.env_of(tmp_path, {"KEY": "k"})
    assert env["DAGSTER_HOME"] == str(tmp_path / ".designer_dagster_home") and env["KEY"] == "k" and env["DESIGNER_RECEIPTS"] == ""
    assert agent_try.env_of(tmp_path, {"DAGSTER_HOME": "/theirs"})["DAGSTER_HOME"] == "/theirs"


def test_a_real_run_shows_its_own_and_an_ai_app_gets_the_charts(tmp_path, monkeypatch):
    import asyncio

    from app.api import agents
    from app.services import made_files
    from app.services.mcp_protocol import McpServer, Tool

    run, other = "e21d240d-9d1c-438d-a4fe-278e4d56346e", "f21d240d-9d1c-438d-a4fe-278e4d56346e"
    for r, name in ((run, "sales.png"), (other, "theirs.png")):
        at = tmp_path / "made" / r
        at.mkdir(parents=True)
        (at / name).write_bytes(b"png")
        (at / "manifest.json").write_text(json.dumps([{"file_id": "a", "name": name, "media_type": "image/png", "path": str(at / name)}]), encoding="utf-8")
    project = C(is_dagster_plus=False, components=[C(component_type="dagster_community_components.ReportToolsServerComponent", attributes={"files_dir": "made"})])
    monkeypatch.setattr(agents, "_project", lambda _id: (project, tmp_path))
    assert [f["name"] for f in made_files.of_run(project, tmp_path, run)] == ["sales.png"]
    assert made_files.of_run(project, tmp_path, "..") == [] and made_files.of_run(project, tmp_path, "0" * 32) == []
    web = TestClient(app)
    assert web.get(f"/api/v1/agents/p/runs/{run}/files/a").content == b"png"
    assert web.get(f"/api/v1/agents/p/runs/{run}/files/b").status_code == 404
    project.is_dagster_plus = True  # what was made there is not on this computer
    assert made_files.of_run(project, tmp_path, run) == []
    project.is_dagster_plus = False

    async def ask():
        return made_files.with_files({"ok": True}, made_files.of_run(project, tmp_path, run))

    server = McpServer.__new__(McpServer)
    said = asyncio.run(server._call(Tool("ask", "Ask", "", ask, {}), {}))
    assert [c["type"] for c in said["content"]] == ["text", "image"] and said["content"][1] == {"type": "image", "data": "cG5n", "mimeType": "image/png"}
    assert json.loads(said["content"][0]["text"])["files"][0]["name"] == "sales.png"
