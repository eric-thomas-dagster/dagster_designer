"""What happens when Run is pressed: a project that isn't installed says so, and a pipeline's run gets the tags typed for it."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.models.project import Project
from app.services.project_service import project_service

SCRIPT = Path(__file__).parents[1] / "scripts" / "launch_with_tags.py"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(project_service, "projects_dir", tmp_path)
    monkeypatch.setattr(project_service, "get_project", lambda pid: Project(id="p", name="Shop", directory_name="shop"))
    (tmp_path / "shop").mkdir()
    return TestClient(app, raise_server_exceptions=False)


def test_a_project_without_its_environment_says_so(client):
    r = client.post("/api/v1/projects/p/materialize", json={"asset_keys": ["orders"]})
    assert "environment not found" in r.json()["detail"]  # the page offers to set it up when it reads this


@pytest.mark.parametrize("config", [None, {"ops": {}}])
def test_a_pipeline_started_with_tags_runs_with_them(client, tmp_path, monkeypatch, config):
    dg = tmp_path / "shop" / ".venv" / ("Scripts/dg.exe" if os.name == "nt" else "bin/dg")
    dg.parent.mkdir(parents=True)
    dg.touch()
    ran = []

    def run(cmd, env, **_):
        settings = [Path(a).read_text() for a, before in zip(cmd[1:], cmd) if before == "--config"]
        ran.append((cmd, env, settings))
        return subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(subprocess, "run", run)
    assert client.post("/api/v1/pipelines/p/nightly/launch", json={"tags": {"team": "sales"}, "config": config}).json()["success"]
    [(cmd, env, settings)] = ran
    assert cmd[1] == str(SCRIPT) and cmd[2:5] == ["launch", "--job", "nightly"]
    assert json.loads(env["DESIGNER_RUN_TAGS"]) == {"team": "sales"}
    assert "tags" not in "".join(settings)  # Dagster refuses settings it doesn't know


def test_the_tags_are_on_a_pipelines_run(tmp_path):
    """The script around `dg`, with Dagster itself and a stand-in for dg that calls it the way dg does."""
    (tmp_path / "dagster_dg_cli").mkdir()
    (tmp_path / "dagster_dg_cli" / "__init__.py").touch()
    (tmp_path / "dagster_dg_cli" / "cli.py").write_text(
        "def main():\n    from dagster._cli.job import job_execute_command_impl as run\n"
        "    run(tags=None, config=(), config_json=None, partition=None, partition_range=None, op_selection=None, repository=None, job_name='nightly', python_file='defs.py')\n")
    (tmp_path / "defs.py").write_text("import dagster as dg\n@dg.op\ndef one(): pass\n@dg.job\ndef nightly(): one()\ndefs = dg.Definitions(jobs=[nightly])\n")
    (tmp_path / "home").mkdir()
    env = {**os.environ, "PYTHONPATH": str(tmp_path), "DAGSTER_HOME": str(tmp_path / "home"), "DESIGNER_RUN_TAGS": '{"team": "sales"}'}
    done = subprocess.run([sys.executable, str(SCRIPT)], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=90)
    assert done.returncode == 0, done.stderr[-2000:]
    from dagster import DagsterInstance
    with DagsterInstance.from_config(str(tmp_path / "home")) as instance:
        assert [r.tags["team"] for r in instance.get_runs()] == ["sales"]
