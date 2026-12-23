"""A dev server that is still starting (not listening yet) must count as running, so no second one is spawned."""
from pathlib import Path

from app.api import dagster_webserver as d


def test_existing_dev_server_found_while_still_starting(monkeypatch, tmp_path):
    proj = tmp_path / "project_a"
    proj.mkdir()
    monkeypatch.setattr(d, "find_all_designer_dev_servers", lambda: [(101, 0, str(proj)), (102, 0, str(proj))])
    assert d.existing_dev_server_for(proj) == (101, 0)


def test_existing_dev_server_reports_listening_port_and_ignores_other_projects(monkeypatch, tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    a.mkdir(); b.mkdir()
    monkeypatch.setattr(d, "find_all_designer_dev_servers", lambda: [(201, 0, str(b)), (101, 0, str(a)), (103, 3005, str(a) + "\\\\")])
    assert d.existing_dev_server_for(a) == (101, 3005)
    monkeypatch.setattr(d, "find_all_designer_dev_servers", lambda: [(201, 0, str(b))])
    assert d.existing_dev_server_for(a) is None


def test_port_accepting_false_for_closed_port():
    assert d._port_accepting(1) is False


def test_stopping_ends_the_whole_family_of_that_project_only(monkeypatch, tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    a.mkdir(); b.mkdir()
    killed = []

    class Proc:
        def __init__(self, pid): self.pid = pid
        def kill(self): killed.append(self.pid)

    monkeypatch.setattr(d, "find_all_designer_dev_servers", lambda: [(1, 0, str(a)), (2, 3000, str(a)), (3, 3001, str(b))])
    monkeypatch.setattr(d.psutil, "Process", Proc)
    monkeypatch.setattr(d.psutil, "wait_procs", lambda procs, timeout: (procs, []))
    assert d.stop_dev_server_family(a) == [1, 2]
    assert killed == [1, 2]
