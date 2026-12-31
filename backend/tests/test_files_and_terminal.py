"""The file list and the terminal of a project."""
import asyncio
import os
import sys

import pytest
from fastapi.testclient import TestClient

from app.api import files
from app.main import app
from app.models.project import Project
from app.services.project_service import project_service


@pytest.fixture
def folder(tmp_path, monkeypatch):
    monkeypatch.setattr(files.file_service, "projects_dir", tmp_path)
    monkeypatch.setattr(project_service, "get_project", lambda pid: Project(id="p", name="Shop", directory_name="shop"))
    (tmp_path / "shop").mkdir()
    return tmp_path / "shop"


@pytest.fixture
def client(folder):
    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.skipif(sys.platform == "win32", reason="Windows stops it another way")
def test_stopping_a_command_stops_only_that_command(folder, monkeypatch):
    """The signal went to Designer's own group of processes, so Ctrl+C in the terminal stopped Designer."""
    (folder / "log.txt").write_text("started\n")
    stopped = []
    real = os.killpg
    monkeypatch.setattr(os, "killpg", lambda group, sig: stopped.append(group) or (group != os.getpgrp() and real(group, sig)))

    class Page:
        async def is_disconnected(self): return False

    async def go():
        stream = (await files.execute_command_stream("p", "tail -f log.txt", Page())).body_iterator
        assert "started" in await anext(stream)
        await stream.aclose()  # the page went away
    asyncio.run(go())
    assert stopped and os.getpgrp() not in stopped


@pytest.mark.skipif(sys.platform == "win32", reason="cat")
def test_quotes_work_in_the_terminal(client, folder):
    (folder / "My file.csv").write_text("a,b")
    assert client.post("/api/v1/files/execute/p", json={"command": 'cat "My file.csv"'}).json()["stdout"] == "a,b"
    assert "a,b" in client.get("/api/v1/files/execute-stream/p", params={"command": "cat 'My file.csv'"}).text
    for r in (client.post("/api/v1/files/execute/p", json={"command": 'cat "My file.csv'}), client.get("/api/v1/files/execute-stream/p", params={"command": "echo it's"})):
        assert r.status_code == 400 and "quotation mark" in r.json()["detail"]


def test_a_link_that_leads_nowhere_does_not_hide_the_other_files(client, folder, links):
    (folder / "orders.csv").write_text("a")
    (folder / "gone.csv").symlink_to(folder / "nowhere.csv")
    (folder / "round").symlink_to(folder)
    children = client.get("/api/v1/files/list/p").json()["tree"]["children"]
    assert [(c["name"], c.get("size"), c.get("children")) for c in children] == [("gone.csv", 0, None), ("orders.csv", 1, None), ("round", None, [])]


def test_only_the_capitals_of_a_name_can_change(client, folder):
    (folder / "Report.csv").write_text("a")
    (folder / "other.csv").write_text("b")
    rename = lambda new: client.post("/api/v1/files/rename/p/Report.csv", json={"new_path": new})  # noqa: E731
    assert rename("other.csv").status_code == 400
    assert rename("report.csv").status_code == 200
    assert sorted(f.name for f in folder.iterdir()) == ["other.csv", "report.csv"]


def test_the_whole_project_is_not_deleted_as_a_folder(client, folder):
    assert client.delete("/api/v1/files/rmdir/p/").status_code == 400
    assert folder.exists()
