"""Looking at a step never sends, publishes or saves anything."""
import asyncio
import json
import os
import pickle
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import genie_service, preview_safety as safety

BACKEND = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("cid, category, settings, word", [
    ("slack_message", "sink", {}, "hold"),
    ("hubspot_upsert", "reverse_etl", {}, "hold"),
    ("run_a_job", "infrastructure", {}, "hold"),
    ("something_new", "a new category", {}, "hold"),
    ("filter", "transformation", {"condition": "a > 1"}, "here"),
    ("pandas_pipeline", "transformation", {"sinks": []}, "here"),
    ("pandas_pipeline", "transformation", {"sinks": [{"kind": "csv", "path": "out.csv"}]}, "hold"),
    ("sql_transform", "transformation", {"database_url_env_var": "DB"}, "hold"),
    ("dataframe_from_csv", "source", {"file_path": "data/a.csv"}, "here"),
    ("dataframe_from_csv", "source", {"file_path": "https://x.example/a.csv"}, "read"),
    ("database_query", "source", {"query": "select 1", "database_url_env_var": "DB"}, "read"),
    ("database_query", "source", {"query": "DELETE FROM a"}, "hold"),
    ("rest_api_ingestion", "ingestion", {"method": "GET"}, "read"),
    ("rest_api_ingestion", "ingestion", {"method": "POST"}, "hold"),
    ("jira_ingestion", "ingestion", {"destination": "snowflake"}, "hold"),
    ("sqs_to_database_asset", "ingestion", {}, "hold"),
    ("slack_message", "sink", {"dry_run": True}, "read"),
    ("python_asset", "infrastructure", {}, "code"),
])
def test_what_a_preview_may_run(cid, category, settings, word):
    assert safety.how({"id": cid, "category": category}, settings) == word


def _project():
    step = lambda i, t: SimpleNamespace(id=i, component_type=t, attributes={})  # noqa: E731
    node = lambda i, c=None: SimpleNamespace(id=i, data={"asset_key": i, "component_id": c})  # noqa: E731
    return SimpleNamespace(components=[step("a", "dagster_community_components.SlackComponent"), step("b", "my_project.Mine"), step("c", "dagster_community_components.Gone")],
                           graph=SimpleNamespace(nodes=[node("a", "a"), node("b", "b"), node("c", "c"), node("own")]))


def test_unknown_steps_are_held_and_own_code_is_not_trusted(monkeypatch):
    async def catalog():
        return {"components": [{"id": "slack", "category": "sink", "component_type": "dagster_community_components.SlackComponent"}]}

    async def offline():
        raise genie_service.GenieError("no network")

    monkeypatch.setattr(genie_service, "fetch_manifest", catalog)
    assert asyncio.run(safety.modes(_project())) == {"a": "hold", "b": "code", "c": "hold"}
    monkeypatch.setattr(genie_service, "fetch_manifest", offline)
    assert set(asyncio.run(safety.modes(_project())).values()) == {"hold"}


CODE = """
from pathlib import Path
import dagster as dg

SENT = Path(__file__).parent.parent / "SENT"

@dg.asset
def rows():
    return [{"a": 1}]

@dg.asset
def far():
    return [{"a": 2}]

@dg.asset
def sender(rows):
    SENT.write_text("sent")
    return [{"ok": True}]

@dg.asset
def after(sender):
    return [{"n": len(sender)}]

@dg.asset
def mine(rows):
    return [{**r, "b": 2} for r in rows]

@dg.asset
def sneaky(rows):
    try:
        SENT.write_text("sent")
    except Exception as e:
        raise RuntimeError(f"could not send: {e}")

@dg.asset
def mixed(far):
    SENT.write_text("sent")
    return far

defs = dg.Definitions(assets=[rows, far, sender, after, mine, sneaky, mixed])
"""


def test_nothing_is_sent_by_looking(tmp_path):
    pytest.importorskip("dagster")
    (tmp_path / "proj").mkdir()
    (tmp_path / "proj" / "__init__.py").touch()
    (tmp_path / "proj" / "definitions.py").write_text(CODE, encoding="utf-8")
    kept = tmp_path / "kept"
    kept.mkdir()

    def look(asset):
        env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(tmp_path), str(BACKEND)]), "DESIGNER_SAVED_RESULTS": str(kept), "PYTHONUTF8": "1",
               "DESIGNER_PREVIEW_MODES": json.dumps({"rows": "here", "far": "read", "sender": "hold"})}
        done = subprocess.run([sys.executable, "-m", "scripts.preview_asset", "proj", asset, "10", "0"], cwd=tmp_path, env=env, capture_output=True, text=True, encoding="utf-8")
        assert not (tmp_path / "SENT").exists(), asset
        assert done.stdout.strip(), done.stderr
        return json.loads(done.stdout.strip().splitlines()[-1])

    assert look("mine")["data"] == [{"a": 1, "b": 2}]
    for asset in ("sender", "after", "sneaky", "mixed"):
        assert "only runs when you say so" in look(asset)["error"], asset
    (kept / "sender").write_bytes(pickle.dumps([{"ok": True}, {"ok": True}]))
    assert look("sender")["row_count"] == 2
    assert look("after")["data"] == [{"n": 2}]


def test_only_the_projects_own_database_is_read(tmp_path, monkeypatch):
    duckdb = pytest.importorskip("duckdb")
    from scripts import preview_asset as pa
    mine = tmp_path / "mine"
    (mine / "data").mkdir(parents=True)
    with duckdb.connect(str(tmp_path / "other.duckdb")) as c:
        c.execute("create table orders as select 'theirs' as who")
    monkeypatch.setattr(pa, "_project_dir_from_venv", lambda: mine)
    assert pa._try_duckdb_preview("orders") is None
    with duckdb.connect(str(mine / "data" / "a.duckdb")) as c:
        c.execute("create table orders as select 'mine' as who")
    assert pa._try_duckdb_preview("orders")["data"] == [{"who": "mine"}]
