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


def test_the_port_is_the_one_with_a_page_not_the_code_servers(monkeypatch, tmp_path):
    class Proc:
        def __init__(self, pid, cmdline, port):
            self.pid, self.info, self.line, self.port = pid, {"pid": pid}, cmdline, port
        def cmdline(self): return self.line.split()
        def cwd(self): return str(tmp_path)
        def net_connections(self):
            from types import SimpleNamespace as N
            return [N(status="LISTEN", laddr=N(port=self.port))]
    procs = {5: Proc(5, "python -m dagster api grpc --port 61778", 61778), 7: Proc(7, "python -m dagster_webserver --port 3002", 3002)}
    monkeypatch.setattr(d, "_candidate_processes", lambda: list(procs.values()))
    monkeypatch.setattr(d, "_cmdline", lambda p: p.line)
    monkeypatch.setattr(d.psutil, "Process", lambda pid: procs[pid])
    assert d.check_dagster_webserver(project_path=tmp_path) == (True, 7, 3002)
    monkeypatch.setattr(d, "find_all_designer_dev_servers", lambda: [(p.pid, p.port, str(tmp_path)) for p in procs.values()])
    assert d.existing_dev_server_for(tmp_path) == (5, 3002)
