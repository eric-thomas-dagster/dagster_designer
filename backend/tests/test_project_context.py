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


def test_profile_rows_computes_from_a_sample_and_hides_sensitive_values():
    rows = [{"status": "paid", "total": 10.0, "email": "a@x.com", "d": "2026-01-02"}, {"status": "cancelled", "total": 5.5, "email": "b@x.com", "d": "2026-03-01"}, {"status": "paid", "total": None, "email": "c@x.com", "d": "2026-02-01"}]
    t = pc.profile_rows("orders", ["status", "total", "email", "d"], {"status": "str", "total": "float64", "email": "str", "d": "datetime"}, rows, 3000)
    text = pc.format_profile([{**t, "table": t["_label"]}])
    assert "orders (sample of 3 of 3,000 rows)" in text
    assert "status str | values: paid (2), cancelled (1)" in text
    assert "total float64 | 5.5 .. 10.0 | 1 nulls" in text
    assert "d datetime | 2026-01-02 .. 2026-03-01" in text
    assert "a@x.com" not in text and "email str | 3 distinct" in text


def test_pick_assets_prefers_mentioned_and_skips_covered():
    existing = [{"name": "raw_orders"}, {"name": "customers"}, {"name": "orders"}, {"name": "stg_orders"}]
    names = [a["name"] for a in pc._pick_assets(existing, "rank customers by orders", {"orders"})]
    assert names[0] == "customers" and "orders" not in names and names[-1] in {"raw_orders", "stg_orders"}


def test_covered_names_reads_table_headers():
    assert pc._covered_names("main.orders (10 rows)\n  id VARCHAR\nmain.customers (3 rows)") == {"orders", "customers"}


def test_edit_note(tmp_path):
    notes = pc.add_note(tmp_path, "a fact")
    assert pc.edit_note(tmp_path, notes[0]["id"], "  a better   fact ")[0]["text"] == "a better fact"
    assert pc.edit_note(tmp_path, notes[0]["id"], "   ")[0]["text"] == "a better fact"


def test_preview_profile_skips_when_nothing_to_sample():
    assert asyncio.run(pc.preview_profile(None, [{"name": "x"}], "t", set())) == ""
    assert asyncio.run(pc.preview_profile("p", [], "t", set())) == ""


def test_api_planner_prompt_includes_project_context():
    from app.services.genie_service import _build_user_prompt

    stable, _variable = _build_user_prompt("t", ["- x"], [], project_context="CONFIRMED FACTS from the person:\n- cancelled means status = cancelled")
    assert "CONFIRMED FACTS" in stable and "cancelled means status = cancelled" in stable
    stable_without, _ = _build_user_prompt("t", ["- x"], [])
    assert "CONFIRMED FACTS" not in stable_without


def test_a_table_that_has_run_is_described_without_asking(tmp_path, monkeypatch):
    from app.api import results

    async def saved(project_id, asset_key, limit=50):
        if asset_key != "orders":
            return {"success": False}
        return {"success": True, "columns": ["ordered_on"], "dtypes": {"ordered_on": "datetime64[ns]"}, "data": [{"ordered_on": "2026-12-01"}], "table": True, "row_count": 1}

    monkeypatch.setattr(results, "saved_result", saved)
    defs = tmp_path / "src" / "p" / "defs"
    defs.mkdir(parents=True)
    (defs / "assets.py").write_text("def later(x) -> dg.Output[pd.DataFrame]: ...\ndef report(x) -> str: ...\n", encoding="utf-8")
    existing = [{"name": "orders"}, {"name": "later"}, {"name": "report"}]
    got = asyncio.run(pc.read_last_runs("p", tmp_path, existing, "orders per day"))
    assert list(got) == ["orders"]
    assert existing[0]["columns"] == ["ordered_on"] and existing[0]["io_output_type"] == "DataFrame"
    assert existing[1]["io_output_type"] == "DataFrame"  # it says so in its code
    assert "io_output_type" not in existing[2]
    assert "ordered_on" in asyncio.run(pc.preview_profile("p", existing, "orders per day", set(), got))
