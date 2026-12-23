"""The waiting `dg list defs` process: used once, only while it still matches the project, and never in the way."""
import subprocess
import sys
from pathlib import Path

import pytest

from app.core import uv_binary
from app.services import warm_defs

# Stands in for the project's Python running warm_list_defs.py: waits for a line, then reads the project as it is now.
FAKE = """
import sys, pathlib
if not sys.stdin.readline(): sys.exit(75)
sys.stdout.write(pathlib.Path(sys.argv[1], "value.txt").read_text(encoding="utf-8"))
"""


@pytest.fixture
def project(tmp_path, monkeypatch):
    p = tmp_path / "proj"
    (p / ".venv" / "Lib" / "site-packages" / "pandas-2.0.dist-info").mkdir(parents=True)
    (p / "value.txt").write_text("old", encoding="utf-8")
    script = tmp_path / "scripts" / "fake.py"
    script.parent.mkdir()
    script.write_text(FAKE, encoding="utf-8")
    monkeypatch.setattr(warm_defs, "SCRIPT", script)
    monkeypatch.setattr(uv_binary, "venv_bin_path", lambda venv, name: Path(sys.executable))
    yield p.resolve()
    warm_defs.stop()


ENV = {**__import__("os").environ}


def test_reads_the_files_as_they_are_when_used_not_when_started(project):
    assert warm_defs.prepare(project, project, ENV)
    (project / "value.txt").write_text("new", encoding="utf-8")
    assert warm_defs.take(project, project, ENV).run(30).stdout == b"new"


def test_one_process_serves_one_load_and_the_next_is_started(project):
    warm_defs.prepare(project, project, ENV)
    first = warm_defs.take(project, project, ENV)
    assert warm_defs.take(project, project, ENV) is None
    first.run(30)
    second = warm_defs.take(project, project, ENV)
    assert second is not None and second.proc.pid != first.proc.pid
    second.stop()


def test_preparing_twice_keeps_the_same_process(project):
    warm_defs.prepare(project, project, ENV)
    pid = warm_defs._current.proc.pid
    warm_defs.prepare(project, project, ENV)
    assert warm_defs._current.proc.pid == pid


@pytest.mark.parametrize("change", ["package", "dotenv", "environment"])
def test_not_used_after_something_it_already_read_changed(project, change):
    warm_defs.prepare(project, project, ENV)
    proc, env = warm_defs._current.proc, ENV
    if change == "package":
        (project / ".venv" / "Lib" / "site-packages" / "polars-1.0.dist-info").mkdir()
    elif change == "dotenv":
        (project / ".env").write_text("A=1", encoding="utf-8")
    else:
        env = {**ENV, "SOMETHING": "1"}
    assert warm_defs.take(project, project, env) is None
    assert proc.poll() is not None


def test_stops_before_uv_can_touch_packages(project):
    warm_defs.prepare(project, project, ENV)
    proc = warm_defs._current.proc
    uv_binary.find_uv_binary("uv")
    assert proc.poll() is not None and warm_defs._current is None


def test_another_project_does_not_get_it(project, tmp_path):
    warm_defs.prepare(project, project, ENV)
    assert warm_defs.take(tmp_path / "other", tmp_path / "other", ENV) is None
    assert warm_defs._current is not None


def test_no_environment_yet_means_no_process(tmp_path):
    assert warm_defs.prepare(tmp_path, tmp_path, ENV) is False


def test_a_load_that_hangs_is_killed(project):
    warm_defs.SCRIPT.write_text("import time; time.sleep(60)", encoding="utf-8")
    warm_defs.prepare(project, project, ENV)
    warm = warm_defs.take(project, project, ENV)
    with pytest.raises(subprocess.TimeoutExpired):
        warm.run(1)
    assert warm.proc.poll() is not None


def _validate(project, monkeypatch, warm_result):
    """POST /validate with a waiting process that ends as `warm_result`; returns the response and how often dg itself ran."""
    from types import SimpleNamespace

    from fastapi.testclient import TestClient

    from app.api import projects
    from app.main import app

    dg = project / "dg.exe"
    dg.write_text("", encoding="utf-8")
    runs = []
    monkeypatch.setattr(projects, "venv_bin_path", lambda venv, name: dg)
    monkeypatch.setattr(projects.project_service, "get_project", lambda pid: SimpleNamespace(id=pid))
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda p: project)
    monkeypatch.setattr(warm_defs, "take", lambda *a: SimpleNamespace(run=lambda timeout: warm_result))
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: runs.append(a) or subprocess.CompletedProcess(a, 1, "", "ValidationError: bad value"))
    body = TestClient(app).post(f"/api/v1/projects/{project.parent.name}/validate").json()
    return body, len(runs)


def test_validate_uses_the_waiting_process(project, monkeypatch):
    body, runs = _validate(project, monkeypatch, subprocess.CompletedProcess("", 0, b'{"assets": []}', b""))
    assert body["valid"] is True and runs == 0


def test_a_broken_project_is_confirmed_by_dg_itself(project, monkeypatch):
    body, runs = _validate(project, monkeypatch, subprocess.CompletedProcess("", 1, b"", b"odd"))
    assert body["valid"] is False and runs == 1
    assert "bad value" in body["details"]["validation_error"]


def test_a_save_is_never_answered_with_the_check_of_the_one_before():
    from app.services import asset_introspection_service as ais

    ais.record_last_run_result("quick", True, None)
    assert ais.get_recent_run_result("quick") == (True, None)
    ais.note_project_changed("quick")
    assert ais.get_recent_run_result("quick") is None
    # A load that was already running when the save happened finishes afterwards.
    ais.record_last_run_result("quick", True, None, started=ais._changed_at["quick"] - 5)
    assert ais.get_recent_run_result("quick") is None
