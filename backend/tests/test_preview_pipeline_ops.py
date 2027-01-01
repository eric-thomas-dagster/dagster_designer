"""scripts/preview_pipeline_ops.py previews one step of a pipeline: earlier steps it reads run first, its own source
loads through the library's reader. The library is stubbed here (pandas only) so the test checks the runner itself."""
import io
import json
import sys
import types

import pandas as pd
import pytest

from scripts import preview_pipeline_ops as script


@pytest.fixture
def stub_library(monkeypatch):
    monkeypatch.chdir(".")  # the script changes into project_dir; put the cwd back afterwards
    calls = []

    def _read_file_source(src, partition_key, partition_map):
        calls.append(src.get("path") or src.get("url"))
        return pd.read_csv(src["path"])

    def _apply_op(df, op, outputs):
        kind = op["op"]
        if kind == "limit":
            return df.head(op["n"])
        if kind == "join":
            return df.merge(outputs[op["right"]["ref"]], on=op["on"])
        if kind == "boom":
            raise ValueError("kaboom")
        raise ValueError(f"unknown op {kind}")

    mod = types.ModuleType("dagster_community_components.assets.transforms.pandas_pipeline.component")
    mod._read_file_source, mod._apply_op = _read_file_source, _apply_op
    pkg = types.ModuleType("dagster_community_components.assets.transforms.pandas_pipeline")
    pkg.component = mod
    for name in ("dagster_community_components", "dagster_community_components.assets",
                 "dagster_community_components.assets.transforms"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, "dagster_community_components.assets.transforms.pandas_pipeline", pkg)
    monkeypatch.setitem(sys.modules, mod.__name__, mod)
    return calls


def _run(monkeypatch, capsys, payload):
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(payload)))
    script.main()
    return json.loads(capsys.readouterr().out.strip().splitlines()[-1])


def test_file_source_and_earlier_steps(tmp_path, monkeypatch, capsys, stub_library):
    (tmp_path / "people.csv").write_text("id,name\n1,Ann\n2,Bo\n3,Cy\n")
    steps = [
        {"id": "orders", "source": {"kind": "upstream", "upstream_asset_key": "raw"}, "operations": []},
        {"id": "people", "source": {"kind": "file", "path": "people.csv"}, "operations": []},
        {"id": "joined", "source": {"kind": "ref", "ref": "orders"},
         "operations": [{"op": "join", "right": {"ref": "people"}, "on": ["id"]}, {"op": "limit", "n": 1}]},
    ]
    out = _run(monkeypatch, capsys, {
        "engine": "pandas", "sample_limit": 50, "project_dir": str(tmp_path),
        "operations": steps[2]["operations"][:1],
        "pipeline": {"steps": steps, "target": 2, "run": [0, 1], "source_row_cap": 2,
                     "upstreams": {"raw": {"rows": [{"id": 1, "amt": 5}, {"id": 2, "amt": 7}], "columns": ["id", "amt"]}}},
    })
    assert out["success"], out
    assert out["columns"] == ["id", "amt", "name"] and out["row_count"] == 2  # the people file was cut to 2 rows
    assert stub_library == ["people.csv"]

    # A file-sourced step on its own, like the starter's contacts_raw.
    out = _run(monkeypatch, capsys, {
        "engine": "pandas", "sample_limit": 50, "project_dir": str(tmp_path), "operations": [{"op": "limit", "n": 1}],
        "pipeline": {"steps": steps, "target": 1, "run": []},
    })
    assert out["success"] and out["data"] == [{"id": 1, "name": "Ann"}]


def test_errors_name_the_step(tmp_path, monkeypatch, capsys, stub_library):
    (tmp_path / "a.csv").write_text("x\n1\n")
    steps = [{"id": "first", "source": {"kind": "file", "path": "a.csv"}, "operations": [{"op": "boom"}]},
             {"id": "second", "source": {"kind": "ref", "ref": "first"}, "operations": []}]
    out = _run(monkeypatch, capsys, {"engine": "pandas", "project_dir": str(tmp_path), "operations": [],
                                     "pipeline": {"steps": steps, "target": 1, "run": [0]}})
    assert not out["success"] and out["failed_step"] is None and "Step first" in out["error"]
    out = _run(monkeypatch, capsys, {"engine": "pandas", "project_dir": str(tmp_path),
                                     "operations": [{"op": "limit", "n": 1}, {"op": "boom"}],
                                     "pipeline": {"steps": steps, "target": 0, "run": []}})
    assert not out["success"] and out["failed_step"] == 1 and out["error"].startswith("Step 2 (boom)")


def test_expressions_typed_rows_and_python_steps(tmp_path, monkeypatch, capsys, stub_library):
    """What an imported Alteryx workflow has: a folder from the environment, rows typed in, and Python for one tool."""
    mod = sys.modules["dagster_community_components.assets.transforms.pandas_pipeline"].component
    fill = lambda v, *_: {k: fill(x) for k, x in v.items()} if isinstance(v, dict) else v.replace("@{folder}", str(tmp_path)) if isinstance(v, str) else v
    mod._resolve_source = mod._resolve = mod._resolve_sql = fill
    mod.Run, mod.Scope = (lambda *a: None), (lambda: None)
    mod._read_inline_source = lambda src: pd.DataFrame(src["rows"])
    (tmp_path / "people.csv").write_text("id,name\n1,Ann\n2,Bo\n", encoding="utf-8")
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "preview_rank_code.py").write_text("def rank(df, by):\n    return df.assign(rank=df[by].rank())\n", encoding="utf-8")
    monkeypatch.setattr(sys, "path", list(sys.path))
    steps = [
        {"id": "people", "source": {"kind": "file", "path": "@{folder}/people.csv"}, "operations": []},
        {"id": "amounts", "source": {"kind": "inline", "rows": [{"id": 1, "amt": 9}, {"id": 2, "amt": 3}]}, "operations": []},
        {"name": "ranked", "op": "call_python", "function": "preview_rank_code:rank", "input": "amounts", "args": ["amt"]},
        {"id": "joined", "source": {"kind": "ref", "ref": "ranked"}, "operations": [{"op": "join", "right": {"ref": "people"}, "on": "id", "label": "4 Join"}]},
    ]
    out = _run(monkeypatch, capsys, {"engine": "pandas", "project_dir": str(tmp_path), "operations": steps[3]["operations"],
                                     "pipeline": {"steps": steps, "target": 3, "run": [0, 1, 2]}})
    assert out["success"], out
    assert out["data"] == [{"id": 1, "amt": 9, "rank": 2.0, "name": "Ann"}, {"id": 2, "amt": 3, "rank": 1.0, "name": "Bo"}]


def test_previews_read_the_projects_env(tmp_path, monkeypatch):
    from app.api.assets import preview_env

    (tmp_path / ".env").write_text("ORDERS_FOLDER=C:/orders\nSET_ALREADY=file\n", encoding="utf-8")
    monkeypatch.setenv("SET_ALREADY", "machine")
    env = preview_env(tmp_path)
    assert env["ORDERS_FOLDER"] == "C:/orders" and env["SET_ALREADY"] == "machine"


@pytest.mark.parametrize("said, shown", [
    ('Error 1: ... fetch the environment variable "SHOP_DB" which is not set. In order ...\n\nStack Trace:\n  File', "SHOP_DB has no value yet. Fill it in on the Connections page, then open these steps again."),
    ("The step's source kind=sql: env var 'SHOP_DB' is unset or empty", "SHOP_DB has no value yet. Fill it in on the Connections page, then open these steps again."),
    ("no such table: Nope\n[SQL: SELECT * FROM Nope]\n(Background on this error at: https://sqlalche.me/e/21/e3q8)", "no such table: Nope"),
])
def test_a_database_that_can_not_be_read_says_what_to_do(said, shown):
    assert script._why_not_read(ValueError(said)) == shown
