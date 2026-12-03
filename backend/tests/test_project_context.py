import asyncio
import json
import sqlite3
import sys
from pathlib import Path

import pytest

from app.services import project_context as pc


def test_notes_roundtrip_dedupes_and_strips_prefix(tmp_path):
    assert pc.load_notes(tmp_path) == []
    notes = pc.add_note(tmp_path, "Assumption:  Cancelled means status = 'cancelled'. ")
    assert [n["text"] for n in notes] == ["Cancelled means status = 'cancelled'."]
    assert len(pc.add_note(tmp_path, "cancelled means status = 'cancelled'.")) == 1  # same fact, any case
    assert pc.add_note(tmp_path, "   ") == notes
    assert pc.notes_block(tmp_path) == "- Cancelled means status = 'cancelled'."
    assert pc.delete_note(tmp_path, notes[0]["id"]) == []
    assert pc.notes_block(tmp_path) == ""


def test_format_profile_shows_ranges_values_and_truncates():
    tables = [{"table": "main.orders", "rows": 1200, "columns": [
        {"name": "status", "type": "VARCHAR", "values": [["paid", 7], ["cancelled", 3]]},
        {"name": "total", "type": "DOUBLE", "min": "1.0", "max": "9.0", "nulls": 2},
        {"name": "id", "type": "VARCHAR", "distinct": 1200},
    ]}]
    text = pc.format_profile(tables)
    assert "main.orders (1,200 rows)" in text
    assert "status VARCHAR | values: paid (7), cancelled (3)" in text
    assert "total DOUBLE | 1.0 .. 9.0 | 2 nulls" in text and "1200 distinct" in text
    assert "truncated" in pc.format_profile(tables * 50, limit=300)


def test_wants_run_history():
    assert pc.wants_run_history("why is customers so slow?")
    assert pc.wants_run_history("the daily job keeps failing")
    assert not pc.wants_run_history("rank customers by total payments")


def test_run_summary_reads_runs_and_failure_text(tmp_path):
    hist = tmp_path / ".designer_dagster_home" / "history"
    (hist / "runs").mkdir(parents=True)
    con = sqlite3.connect(hist / "runs.db")
    con.execute("create table runs (id integer primary key, run_id text, status text, pipeline_name text, start_time real, end_time real)")
    con.execute("insert into runs (run_id, status, pipeline_name, start_time, end_time) values ('a','SUCCESS','daily_job',1700000000,1700000030)")
    con.execute("insert into runs (run_id, status, pipeline_name, start_time, end_time) values ('b','FAILURE','daily_job',1700001000,1700001010)")
    con.commit(); con.close()
    ev = sqlite3.connect(hist / "runs" / "b.db")
    ev.execute("create table event_logs (id integer primary key, event text, dagster_event_type text)")
    ev.execute("insert into event_logs (event, dagster_event_type) values (?, 'STEP_FAILURE')", (json.dumps({"dagster_event": {"event_specific_data": {"error": {"message": "Table orders not found"}}}}),))
    ev.commit(); ev.close()
    out = pc.run_summary(tmp_path)
    assert out.splitlines()[0].endswith("daily_job FAILURE, 10s — Table orders not found")
    assert out.splitlines()[1].endswith("daily_job SUCCESS, 30s")
    assert pc.run_summary(None) == "" and pc.run_summary(tmp_path / "nope") == ""


def test_data_profile_runs_in_the_project_python(tmp_path):
    duckdb = pytest.importorskip("duckdb")
    proj = tmp_path / "proj"
    (proj / ".venv" / "bin").mkdir(parents=True)
    wrapper = proj / ".venv" / "bin" / "python"  # a wrapper, not a symlink: a bare symlink loses this venv's site-packages
    wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
    wrapper.chmod(0o755)
    (proj / "data").mkdir()
    con = duckdb.connect(str(proj / "data" / "shop.duckdb"))
    con.execute("create table orders as select * from (values ('a','paid',10.0,'x@y.com'), ('b','cancelled',5.0,'z@y.com')) t(id, status, total, email)")
    con.close()
    text = asyncio.run(pc.data_profile(proj))
    assert "main.orders (2 rows)" in text
    assert "status VARCHAR | values:" in text and "paid (1)" in text
    assert "total DECIMAL(3,1) | 5.0 .. 10.0" in text
    assert "x@y.com" not in text and "email VARCHAR | 2 distinct" in text  # sensitive-looking columns never show values
    assert asyncio.run(pc.data_profile(tmp_path / "empty")) == ""
