"""What a test run lets through, going back to before a change, and stopping a run."""
import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.api import runs
from app.services import mcp_tools, project_history, test_run as safe
from app.services.mcp_protocol import ToolError

BACKEND = Path(__file__).resolve().parents[1]
ROWS = {"id": "filter", "category": "transformation"}


@pytest.mark.parametrize("entry, schema, settings, runs_for_real", [
    (ROWS, {}, {"upstream_asset_key": "orders", "condition": "amount > 1"}, True),
    ({"id": "dataframe_from_csv", "category": "source"}, {}, {"file_path": "{{ project_root }}/data/a.csv"}, True),
    ({"id": "dataframe_from_csv", "category": "source"}, {}, {"file_path": "s3://bucket/a.csv"}, False),
    ({"id": "slack_message_send", "category": "sink"}, {}, {}, False),
    ({"id": "slack_message_send", "category": "sink"}, {}, {"dry_run": True}, True),
    ({"id": "brand_new", "category": "something_new"}, {}, {}, False),
    (ROWS, {}, {"steps": [{"source": {"resource_key": "warehouse"}}]}, False),
    (ROWS, {}, {"api_key_env_var": "K"}, False),
    (ROWS, {"attributes": {"api_key_env_var": {"default": "OPENAI_API_KEY"}}}, {}, False),
    (ROWS, {"attributes": {"api_key_env_var": {"default": None}}}, {}, True),
    (None, None, {}, False),
])
def test_only_steps_known_to_be_local_really_run(entry, schema, settings, runs_for_real):
    assert (safe.held_back(entry, schema if entry is None else schema or {"attributes": {}}, settings) is None) is runs_for_real


ESCAPES = {
    "web": "import urllib.request; urllib.request.urlopen('http://example.com', timeout=3)",
    "this computer": "import socket; socket.create_connection(('127.0.0.1', PORT), 2)",
    "file": "open(OUT, 'w')",
    "delete": "import os; os.remove(__file__)",
    "database file": "import sqlite3; sqlite3.connect(OUT)",
    "program": "import subprocess; subprocess.run(['cmd', '/c', 'echo'])",
    "python with flags": "import subprocess, sys; subprocess.run([sys.executable, '-I', __file__])",
    "key": "import os; os.environ['MY_API_KEY']",
    "named key": "import os; os.environ['PLAIN_NAME']",
}


def test_the_guard_holds_here_and_in_a_program_a_step_starts(tmp_path):
    import socket
    listening = socket.create_server(("127.0.0.1", 0))
    out = tmp_path / "outside.txt"
    (tmp_path / "scratch").mkdir()
    attempts = f"OUT = {str(out)!r}\nPORT = {listening.getsockname()[1]}\ngot = {{}}\nfor name, code in {ESCAPES!r}.items():\n" \
               "    try:\n        exec(code); got[name] = 'got out'\n    except BaseException as e:\n        got[name] = type(e).__name__ + str(e)\n"
    child = tmp_path / "child.py"
    child.write_text(attempts + "import json; print(json.dumps(got))", encoding="utf-8")
    main = tmp_path / "main.py"
    main.write_text(
        "import json, os, subprocess, sys, tempfile\nfrom pathlib import Path\nfrom scripts.test_run import Guard\n"
        f"g = Guard(Path({str(tmp_path / 'scratch')!r})); g.start(['PLAIN_NAME'])\n{attempts}"
        f"child = json.loads(subprocess.run([sys.executable, {str(child)!r}], capture_output=True, text=True, encoding='utf-8').stdout)\n"
        "import asyncio; asyncio.run(asyncio.sleep(0))\n"  # needs a local socket pair on Windows
        f"open({str(tmp_path / 'scratch' / 'fine.txt')!r}, 'w').close()\nprint(json.dumps([got, child]))", encoding="utf-8")
    import os
    done = subprocess.run([sys.executable, str(main)], capture_output=True, text=True, encoding="utf-8",
                          env={**os.environ, "PYTHONPATH": str(BACKEND), "MY_API_KEY": "x", "PLAIN_NAME": "y"})
    listening.close()
    assert done.returncode == 0, done.stderr
    for got in json.loads(done.stdout.splitlines()[-1]):
        assert not [k for k, v in got.items() if v == "got out"], got
    assert not out.exists() and child.exists()


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(project_history, "settings", SimpleNamespace(data_dir=tmp_path / "data"))
    folder = tmp_path / "project"
    write(folder, "orders", "asset_name: orders")
    (folder / ".env").write_text("KEY=secret", encoding="utf-8")
    return folder


def write(folder, step, settings):
    path = folder / "src/p/defs" / step / "defs.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"type: x.Y\nattributes:\n  {settings}\n", encoding="utf-8")


def change(folder, what, do):
    cid = project_history.begin("p1", folder, what)
    do()
    project_history.finish("p1", folder, cid)
    return cid


def test_going_back_undoes_later_changes_and_can_be_undone(project):
    first = change(project, "Added clean", lambda: write(project, "clean", "asset_name: clean"))
    change(project, "Changed orders", lambda: write(project, "orders", "asset_name: sales"))
    change(project, "Nothing", lambda: None)
    assert [c["what"] for c in project_history.changes("p1")] == ["Changed orders", "Added clean"]
    assert project_history.differences("p1", project, first) == {
        "steps_added": ["clean"], "steps_changed": {"orders": {"asset_name": {"before": "orders", "now": "sales"}}}}

    back = change(project, "Went back", lambda: project_history.restore("p1", project, first))
    assert not (project / "src/p/defs/clean").exists() and "orders" in (project / "src/p/defs/orders/defs.yaml").read_text(encoding="utf-8")
    project_history.restore("p1", project, back)
    assert (project / "src/p/defs/clean/defs.yaml").exists() and "sales" in (project / "src/p/defs/orders/defs.yaml").read_text(encoding="utf-8")
    assert not list((project_history._root("p1")).rglob(".env"))


def test_someone_elses_edit_is_noticed(project):
    cid = change(project, "Added clean", lambda: write(project, "clean", "asset_name: clean"))
    assert not project_history.changed_elsewhere("p1", project, cid)
    write(project, "orders", "asset_name: mine")
    assert project_history.changed_elsewhere("p1", project, cid)
    later = change(project, "Added more", lambda: write(project, "more", "asset_name: more"))
    assert project_history.changed_elsewhere("p1", project, cid) and not project_history.changed_elsewhere("p1", project, later)


@pytest.mark.parametrize("bad", ["../x", "", "20261224T164035924438-5c5g"])
def test_a_made_up_change_id_is_refused(project, bad):
    with pytest.raises(LookupError):
        project_history.differences("p1", project, bad)


def test_only_the_runs_own_process_is_ended():
    other = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    dagster = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)", "dg.exe"])
    try:
        import time
        now = time.time() + 1
        assert not runs._end_process(other.pid, now) and other.poll() is None
        assert not runs._end_process(dagster.pid, now - 3600) and dagster.poll() is None  # began after the run: a later program
        assert runs._end_process(dagster.pid, now) and dagster.wait(5) is not None
    finally:
        other.kill()
        dagster.kill()


def test_rows_are_asked_for_before_anything_runs(monkeypatch):
    import asyncio
    step = SimpleNamespace(id="pay", component_type="lib.Pay", attributes={"asset_name": "pay"})
    clean = SimpleNamespace(id="clean", component_type="lib.Clean", attributes={"asset_name": "clean"})
    monkeypatch.setattr(mcp_tools, "_project", lambda _r: SimpleNamespace(id="p1", components=[step, clean]))
    monkeypatch.setattr(mcp_tools, "_assets", lambda _p: [{"asset": "pay", "step": "pay"}, {"asset": "clean", "step": "clean", "reads_from": ["pay"]}])
    catalog = {"pay": {"id": "pay", "category": "ingestion", "component_type": "lib.Pay"}, "clean": {**ROWS, "id": "clean", "component_type": "lib.Clean"}}

    async def found():
        return catalog

    async def component(cid):
        return catalog[cid], {"attributes": {"asset_name": {}}}

    monkeypatch.setattr(mcp_tools, "_catalog", found)
    monkeypatch.setattr(mcp_tools, "_component", component)
    monkeypatch.setattr(safe, "saved_rows", lambda *_a: None)
    asked = asyncio.run(mcp_tools.test_project("p"))
    assert asked["ok"] is None and [(n["asset"], n["read_by"]) for n in asked["needs_samples"]] == [("pay", ["clean"])]
    with pytest.raises(ToolError, match="sample for pay"):
        asyncio.run(mcp_tools.test_project("p", samples={"pay": {"columns": [{"name": "a", "kind": "nonsense"}]}}))
