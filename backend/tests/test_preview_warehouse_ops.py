"""scripts/preview_warehouse_ops.py runs one step of a warehouse_pipeline, with the steps it reads, in the database."""
import io
import json
import sqlite3
import sys
import types

import pytest

from scripts import preview_warehouse_ops as script


@pytest.fixture
def run(monkeypatch, tmp_path, capsys):
    db = tmp_path / "shop.db"
    with sqlite3.connect(db) as conn:
        conn.execute("create table orders(id int, qty int)")
        conn.executemany("insert into orders values (?, ?)", [(1, 5), (2, 1), (3, 4)])

    def _compile_pipeline(steps, dialect):
        """A stand-in for the library's compiler: each step a subquery, `where` and `limit` its only ops."""
        refs = {}
        for s in steps:
            src = s["source"]
            sql = {"sql": src.get("sql"), "table": f"select * from {src.get('table')}", "ref": refs.get(src.get("ref"))}[src["kind"]]
            for op in s["operations"]:
                sql = (op["sql"].replace("<<self>>", f"({sql})") if op["op"] == "sql"
                       else f"select * from ({sql}) limit {op['n']}" if op["op"] == "limit" else f"select * from ({sql}) where {op['where']}")
            refs[s["id"]] = sql
        return [], refs

    mod = types.ModuleType("component")
    mod._compile_pipeline = _compile_pipeline
    mod._compile_select = lambda sel, refs, ctes, dialect: refs[sel["from"]]
    monkeypatch.setattr(script, "_through", lambda key, project_dir, mod: __import__("sqlalchemy").create_engine(f"sqlite:///{db}"))
    parent = types.ModuleType("dagster_community_components.assets.transforms.warehouse_pipeline")
    parent.component = mod
    for name in ("dagster_community_components", "dagster_community_components.assets", "dagster_community_components.assets.transforms"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, parent.__name__, parent)
    monkeypatch.setitem(sys.modules, parent.__name__ + ".component", mod)

    def go(**payload):
        monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps({"dialect": "sqlite", "sample_limit": 10, "resource_key": "shop", "project_dir": str(tmp_path), **payload})))
        script.main()
        return json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    return go


READ = {"id": "read", "source": {"kind": "sql", "sql": "select * from orders"}, "operations": []}


def test_a_step_reads_the_one_before_it(run):
    out = run(before=[READ], step="large", source={"kind": "ref", "ref": "read"}, operations=[{"op": "filter", "where": "qty > 3"}])
    assert out["success"] and [r["id"] for r in out["data"]] == [1, 3]


def test_data_that_is_not_there_is_not_blamed_on_the_first_change(run):
    gone = {**READ, "source": {"kind": "table", "table": "nowhere"}}
    out = run(before=[gone], step="large", source={"kind": "ref", "ref": "read"}, operations=[{"op": "filter", "where": "qty > 3"}])
    assert not out["success"] and out["error"].startswith("Couldn't read the data step large starts from: ") and "nowhere" in out["error"]
    out = run(before=[READ], step="large", source={"kind": "ref", "ref": "read"}, operations=[{"op": "filter", "where": "nope > 3"}])
    assert "Step 1 (filter)" in out["error"]
