"""Run-history reads and the Add data catalog answer fast: a warm query worker, a list-runs cache keyed on the runs.db
files, and a stale-while-revalidate catalog."""
import asyncio
import json
import sqlite3
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.api import runs as runs_api
from app.api import templates_registry as tr
from app.services import local_runs_worker

BACKEND = Path(__file__).resolve().parents[1]


def _fake_worker_script(tmp_path: Path, body: str) -> Path:
    """A stand-in for `python -m scripts.query_local_runs <home> --serve`: a package dir with that module."""
    pkg = tmp_path / "cwd" / "scripts"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "query_local_runs.py").write_text(body, encoding="utf-8")
    return tmp_path / "cwd"


ECHO_WORKER = '''
import json, sys
print("noise from a library import")
print("@@QLR " + json.dumps({"ready": True}), flush=True)
n = 0
for line in sys.stdin:
    n += 1
    req = json.loads(line)
    print("@@QLR " + json.dumps({"mode": req["mode"], "args": req["args"], "n": n}), flush=True)
'''


@pytest.fixture(autouse=True)
def _clean_workers():
    yield
    local_runs_worker.stop_all()


def test_worker_answers_many_requests_from_one_process(tmp_path):
    cwd = _fake_worker_script(tmp_path, ECHO_WORKER)
    home = tmp_path / "home"
    home.mkdir()
    first = local_runs_worker.query(Path(sys.executable), home, cwd, "list_runs", {"limit": 3})
    second = local_runs_worker.query(Path(sys.executable), home, cwd, "tag_keys", {})
    assert first == {"mode": "list_runs", "args": {"limit": 3}, "n": 1}
    assert second["n"] == 2  # same process: its counter kept going


def test_worker_restarts_after_it_dies(tmp_path):
    cwd = _fake_worker_script(tmp_path, ECHO_WORKER)
    home = tmp_path / "home"
    home.mkdir()
    local_runs_worker.query(Path(sys.executable), home, cwd, "list_runs", {})
    local_runs_worker._workers[str(home)].proc.kill()
    time.sleep(0.2)
    again = local_runs_worker.query(Path(sys.executable), home, cwd, "list_runs", {})
    assert again["n"] == 1  # a fresh process


def test_worker_timeout_raises_and_recovers(tmp_path, monkeypatch):
    cwd = _fake_worker_script(tmp_path, '''
import json, sys, time
print("@@QLR " + json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    time.sleep(30)
''')
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(local_runs_worker, "REQUEST_TIMEOUT", 1.0)
    with pytest.raises(local_runs_worker.WorkerError, match="no answer"):
        local_runs_worker.query(Path(sys.executable), home, cwd, "list_runs", {})
    assert local_runs_worker._workers[str(home)].proc is None


def test_real_script_serves_requests(tmp_path, monkeypatch):
    """The real query_local_runs --serve, against an empty instance, when this env has dagster."""
    pytest.importorskip("dagster")
    monkeypatch.setattr(local_runs_worker, "START_TIMEOUT", 300.0)  # a cold dagster import on a busy CI box
    home = tmp_path / "home"
    home.mkdir()
    out = local_runs_worker.query(Path(sys.executable), home, BACKEND, "list_runs", {"limit": 5})
    assert out["runs"] == []
    bad = local_runs_worker.query(Path(sys.executable), home, BACKEND, "no_such_mode", {})
    assert "Unknown mode" in bad["error"]


def _project(tmp_path, monkeypatch):
    project_dir = tmp_path / "proj"
    (project_dir / ".designer_dagster_home").mkdir(parents=True)
    monkeypatch.setattr(runs_api.project_service, "_get_project_dir", lambda p: project_dir)
    return SimpleNamespace(id="p1"), project_dir / ".designer_dagster_home"


def test_list_runs_empty_instance_skips_the_query(tmp_path, monkeypatch):
    project, _home = _project(tmp_path, monkeypatch)

    async def boom(*a, **k):
        raise AssertionError("no runs.db: nothing to query")

    monkeypatch.setattr(runs_api, "_query_local_uncached", boom)
    assert asyncio.run(runs_api._query_local(project, "list_runs", {"limit": 5})) == {"runs": [], "next_cursor": None}


def test_list_runs_cached_until_runs_db_changes(tmp_path, monkeypatch):
    project, home = _project(tmp_path, monkeypatch)
    db = home / "history" / "runs.db"
    db.parent.mkdir()
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE runs (id INTEGER)")
    con.execute("INSERT INTO runs VALUES (1)")
    con.commit()
    con.close()
    runs_api._LIST_RUNS_CACHE.clear()
    calls = []

    async def fake(project, mode, args=None):
        calls.append(mode)
        return {"runs": [{"run_id": str(len(calls))}], "next_cursor": None}

    monkeypatch.setattr(runs_api, "_query_local_uncached", fake)
    a = asyncio.run(runs_api._query_local(project, "list_runs", {"limit": 5}))
    b = asyncio.run(runs_api._query_local(project, "list_runs", {"limit": 5}))
    assert a == b and len(calls) == 1
    time.sleep(0.05)
    con = sqlite3.connect(db)
    con.execute("INSERT INTO runs VALUES (2)")
    con.commit()
    con.close()
    c = asyncio.run(runs_api._query_local(project, "list_runs", {"limit": 5}))
    assert len(calls) == 2 and c["runs"][0]["run_id"] == "2"


def test_catalog_serves_stale_copy_and_refreshes_in_background(monkeypatch):
    stale = tr.TemplateManifest(version="old", repository="", last_updated="", components=[])
    fresh = tr.TemplateManifest(version="new", repository="", last_updated="", components=[])
    monkeypatch.setattr(tr, "_manifest_cache", (0.0, stale))  # long expired
    monkeypatch.setattr(tr, "_manifest_refresh", None)

    async def slow_fetch():
        await asyncio.sleep(0.2)
        tr._manifest_cache = (time.time(), fresh)
        return fresh

    monkeypatch.setattr(tr, "_fetch_manifest_uncached", slow_fetch)

    async def scenario():
        t0 = time.monotonic()
        first = await tr.get_manifest()
        took = time.monotonic() - t0
        await tr._manifest_refresh
        return first, took, await tr.get_manifest()

    first, took, after = asyncio.run(scenario())
    assert first.version == "old" and took < 0.1
    assert after.version == "new"


def test_cold_catalog_callers_share_one_fetch(monkeypatch):
    fresh = tr.TemplateManifest(version="new", repository="", last_updated="", components=[])
    monkeypatch.setattr(tr, "_manifest_cache", None)
    monkeypatch.setattr(tr, "_manifest_refresh", None)
    calls = []

    async def fetch():
        calls.append(1)
        await asyncio.sleep(0.1)
        tr._manifest_cache = (time.time(), fresh)
        return fresh

    monkeypatch.setattr(tr, "_fetch_manifest_uncached", fetch)

    async def scenario():
        return await asyncio.gather(*(tr.get_manifest() for _ in range(4)))

    results = asyncio.run(scenario())
    assert len(calls) == 1 and all(r.version == "new" for r in results)


def test_stop_for_releases_the_project_folder(tmp_path):
    cwd = _fake_worker_script(tmp_path, '''
import json, sys
held = open(sys.argv[1] + "/held.db", "w")  # like the instance's open runs.db
print("@@QLR " + json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    print("@@QLR " + json.dumps({"ok": True}), flush=True)
''')
    home = tmp_path / "home"
    home.mkdir()
    local_runs_worker.query(Path(sys.executable), home, cwd, "list_runs", {})
    local_runs_worker.stop_for(home)
    import shutil
    shutil.rmtree(home)  # raises PermissionError on Windows while the worker still holds held.db
    assert not home.exists() and str(home) not in local_runs_worker._workers
