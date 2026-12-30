"""'See the result': output files declared by a component, and rows read from them."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import results


def _project(tmp_path, nodes=()):
    return SimpleNamespace(components=[], graph=SimpleNamespace(nodes=list(nodes))), tmp_path


def _write_defs(tmp_path, name, text):
    d = tmp_path / "src" / "proj" / "defs" / name
    d.mkdir(parents=True)
    (d / "defs.yaml").write_text(text, encoding="utf-8")


def test_pipeline_csv_sink_is_an_output_and_table_sinks_are_not(tmp_path):
    attrs = {"asset_name": "rev", "sinks": [
        {"from": "rev", "kind": "csv", "path": "out/rev.csv"},
        {"from": "rev", "kind": "table", "table": "analytics.rev"},
        {"from": "rev", "kind": "parquet", "path": "s3://bucket/rev.parquet"},
    ]}
    outs = results.declared_output_files("dagster_community_components.PolarsPipelineComponent", attrs, tmp_path)
    assert outs == [((tmp_path / "out" / "rev.csv").resolve(), "csv")]


def test_writer_file_path_counts_but_a_reader_file_path_does_not(tmp_path):
    w = results.declared_output_files("dagster_community_components.DataframeToCsvComponent", {"file_path": str(tmp_path / "a.csv")}, tmp_path)
    assert w == [(tmp_path / "a.csv", "csv")]
    r = results.declared_output_files("dagster_community_components.DataframeFromCsvComponent", {"file_path": str(tmp_path / "a.csv")}, tmp_path)
    assert r == []


def test_asset_result_reads_rows_and_count_from_the_written_file(monkeypatch, tmp_path):
    out = tmp_path / "rev.csv"
    out.write_text("region,revenue\nEast,10\nWest,20\nNorth,5\n", encoding="utf-8")
    _write_defs(tmp_path, "rev", f"type: dagster_community_components.PandasPipelineComponent\nattributes:\n  asset_name: rev\n  sinks:\n  - from: rev\n    kind: csv\n    path: '{out}'\n")
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path))

    r = asyncio.run(results.asset_result("p", "rev", limit=2))
    assert [f.path for f in r.files] == [str(out)] and r.files[0].exists and r.files[0].size_bytes
    assert r.table.columns == ["region", "revenue"]
    assert r.table.rows == [{"region": "East", "revenue": 10}, {"region": "West", "revenue": 20}]
    assert r.table.row_count == 3


def test_asset_without_file_output_has_no_table(monkeypatch, tmp_path):
    _write_defs(tmp_path, "s", "type: x.DataframeFromCsvComponent\nattributes:\n  asset_name: sales\n  file_path: C:/data/sales.csv\n")
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path))
    r = asyncio.run(results.asset_result("p", "sales"))
    assert r.files == [] and r.table is None


def test_missing_output_file_is_listed_but_not_read(monkeypatch, tmp_path):
    node = SimpleNamespace(id="rev", data={"asset_key": "rev", "component_type": "x.PolarsPipelineComponent",
                                           "component_attributes": {"sinks": [{"kind": "csv", "path": str(tmp_path / "nope.csv")}]}})
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path, [node]))
    r = asyncio.run(results.asset_result("p", "rev"))
    assert len(r.files) == 1 and not r.files[0].exists and r.table is None


def test_open_refuses_paths_that_are_not_declared_outputs(monkeypatch, tmp_path):
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path))
    with pytest.raises(HTTPException) as e:
        asyncio.run(results.open_output("p", results.OpenRequest(asset_key="rev", path=str(tmp_path / "secret.txt"))))
    assert e.value.status_code == 400


def test_a_step_with_no_table_still_reports_its_latest_run_and_metadata(monkeypatch, tmp_path):
    """A step that sends a message or calls an API makes no rows; its result is that it ran, plus what it reported."""
    from app.services.ingestion_history import record_event
    _write_defs(tmp_path, "n", "type: x.SlackMessageComponent\nattributes:\n  asset_name: notify\n")
    record_event(tmp_path, event_type="materialize", asset_key="notify", status="failure")
    record_event(tmp_path, event_type="materialize", asset_key="other", status="success")
    record_event(tmp_path, event_type="materialize", asset_key="notify", status="success", duration_ms=1200,
                 metadata=[{"label": "channel", "description": None, "type": "text", "value": "#sales — ✓"}])
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path))
    r = asyncio.run(results.asset_result("p", "notify"))
    assert r.table is None and r.files == []
    assert r.last_run is not None and r.last_run.status == "success" and r.last_run.duration_ms == 1200
    assert r.last_run.metadata[0]["value"] == "#sales — ✓"


def test_never_run_asset_has_no_last_run(monkeypatch, tmp_path):
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path))
    assert asyncio.run(results.asset_result("p", "nothing")).last_run is None


def _store(tmp_path, key, value):
    import pickle
    p = tmp_path / ".designer_dagster_home" / "storage" / key
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(pickle.dumps(value))
    return p


def test_an_ai_steps_answer_comes_back_in_full(tmp_path):
    _store(tmp_path, "inbox_replies", {"text": "x" * 9000, "op": "route"})
    _store(tmp_path, "plain", "hello")
    _store(tmp_path, "daily/2026-12-24", {"text": "today"})
    assert results.saved_text(tmp_path, "inbox_replies") == "x" * 9000
    assert results.saved_text(tmp_path, "plain") == "hello"
    assert results.saved_text(tmp_path, "daily") == "today"


def test_a_saved_value_that_could_run_code_is_refused(tmp_path):
    class Bad:
        def __reduce__(self):
            return (print, ("ran",))

    _store(tmp_path, "bad", {"text": Bad()})
    (tmp_path / "secret").write_text("no", encoding="utf-8")
    assert results.saved_text(tmp_path, "bad") is None
    assert results.saved_text(tmp_path, "../../secret") is None
    assert results.saved_text(tmp_path, "never_ran") is None


def test_a_site_opens_with_its_pages_and_nothing_else(monkeypatch, tmp_path):
    site = tmp_path / "site" / "build"
    (site / "posts").mkdir(parents=True)
    (site / "posts" / "index.html").write_text("post", encoding="utf-8")
    (tmp_path / ".env").write_text("KEY=1", encoding="utf-8")
    _write_defs(tmp_path, "news", "type: dagster_community_components.StaticSiteComponent\nattributes:\n  asset_name: web/news\n  output_dir: site/build\n")
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path))
    assert asyncio.run(results.asset_result("p", "web/news")).site is None  # not made yet
    (site / "index.html").write_text("home", encoding="utf-8")
    assert asyncio.run(results.asset_result("p", "web/news")).site == "/results/p/site/web~news/"

    page = asyncio.run(results.site_page("p", "web~news", "posts/"))
    assert page.path == str((site / "posts" / "index.html").resolve())
    # Its scripts must not be able to call Designer.
    rule = page.headers["content-security-policy"]
    assert rule.startswith("sandbox ") and "allow-same-origin" not in rule
    for outside in ("../../.env", str(tmp_path / ".env"), "nope.html"):
        with pytest.raises(HTTPException) as e:
            asyncio.run(results.site_page("p", "web~news", outside))
        assert e.value.status_code == 404


def _saved(tmp_path, key, value, ran, day=None):
    """A step's saved result, and Dagster's note of when it last ran."""
    import json
    import pickle
    import sqlite3
    home = tmp_path / ".designer_dagster_home"
    p = home / "storage" / key / day if day else home / "storage" / key
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(pickle.dumps(value))
    (home / "history" / "runs").mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(home / "history" / "runs" / "index.db")
    db.execute("create table if not exists asset_keys (asset_key text, last_materialization_timestamp text)")
    db.execute("insert into asset_keys values (?, ?)", (json.dumps(key.split("/")), ran.strftime("%Y-%m-%d %H:%M:%S.%f")))
    db.commit()
    db.close()
    return p


def _ask(monkeypatch, tmp_path, key, kinds=()):
    import sys
    from pathlib import Path
    node = SimpleNamespace(id=key, data={"asset_key": key, "kinds": list(kinds)})
    monkeypatch.setattr(results, "_project_and_dir", lambda pid: _project(tmp_path, [node]))
    monkeypatch.setattr(results.project_service, "_get_project_python_path", lambda project: Path(sys.executable))
    monkeypatch.setattr(results, "remember_schema", lambda *a: None)
    return asyncio.run(results.saved_result("p", key, limit=2))


def test_the_last_result_is_read_from_its_file_without_loading_the_project(monkeypatch, tmp_path):
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc)
    _saved(tmp_path, "note", "**Backpack** first.", now, day="2026-12-29")
    assert _ask(monkeypatch, tmp_path, "note", ["agent"])["value"] == "**Backpack** first."
    _saved(tmp_path, "shop/orders", [{"id": 1}, {"id": 2}, {"id": 3}], now)
    r = _ask(monkeypatch, tmp_path, "shop/orders")
    assert r["success"] and r["data"] == [{"id": 1}, {"id": 2}] and r["row_count"] == 3


def test_a_result_the_last_run_didnt_save_is_left_to_the_preview(monkeypatch, tmp_path):
    from datetime import datetime, timedelta, timezone
    now = datetime.now(timezone.utc)
    _saved(tmp_path, "old", "from before it saved to a database", now + timedelta(hours=1))
    _saved(tmp_path, "nothing", None, now)
    for key in ("old", "nothing", "never_ran", "../../secret"):
        assert _ask(monkeypatch, tmp_path, key) == {"success": False}


@pytest.mark.parametrize("name", ["out.csv", "out.tsv", "out.json", "out.jsonl", "out.xlsx"])
def test_codes_that_look_like_numbers_are_shown_as_they_are_in_the_file(tmp_path, name):
    import pandas as pd
    rows = [{"zip": "00123", "phone": "+4420", "n": 1, "price": 0.5, "made_at": "20240101"}, {"zip": "90210", "phone": "+331", "n": 2, "price": 10.25, "made_at": "20240102"}]
    df, path = pd.DataFrame(rows), tmp_path / name
    {".csv": lambda: df.to_csv(path, index=False), ".tsv": lambda: df.to_csv(path, index=False, sep="\t"), ".xlsx": lambda: df.to_excel(path, index=False),
     ".json": lambda: df.to_json(path, orient="records"), ".jsonl": lambda: df.to_json(path, orient="records", lines=True)}[path.suffix]()
    table = results.read_table(path, 50)
    assert table.error is None and table.row_count == 2
    assert [(r["zip"], r["phone"], r["n"], r["price"], str(r["made_at"])) for r in table.rows] == [tuple(r.values()) for r in rows]


def test_dates_and_empty_cells_of_a_spreadsheet_are_shown(tmp_path):
    import datetime as dt
    import pandas as pd
    pd.DataFrame({"day": [dt.datetime(2026, 12, 1), None], "n": [None, 2]}).to_excel(tmp_path / "out.xlsx", index=False)
    rows = results.read_table(tmp_path / "out.xlsx", 50).rows
    assert rows[0]["day"].startswith("2026-12-01") and rows[0]["n"] is None and rows[1] == {"day": None, "n": 2}
