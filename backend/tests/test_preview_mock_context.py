"""The preview's mock context must answer every partition probe as "unpartitioned" instead of raising."""

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "preview_asset.py"


def _ctx():
    spec = importlib.util.spec_from_file_location("preview_asset_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.create_mock_context("a")


def test_partition_api_reports_unpartitioned():
    c = _ctx()
    assert c.has_partition_key is False
    assert c.has_partition_key_range is False
    assert c.partition_key_range is None
    assert c.partition_keys == []
    assert c.partition_time_window is None


def test_unknown_has_probe_is_false_but_other_attrs_still_raise():
    c = _ctx()
    assert c.has_some_future_probe is False
    try:
        c.totally_missing
    except AttributeError:
        return
    raise AssertionError("expected AttributeError")


def _mod():
    spec = importlib.util.spec_from_file_location("preview_asset_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_polars_results_preview_like_pandas():
    import pytest
    pl = pytest.importorskip("polars")
    pd = pytest.importorskip("pandas")
    mod = _mod()
    df = pl.DataFrame({"id": [1, 2, 3], "region": ["West", "East", None]})
    for value in (df, df.lazy()):
        head, rows, dtypes = mod.polars_result_for_preview(value, 2)
        assert isinstance(head, pd.DataFrame)
        assert list(head.columns) == ["id", "region"] and len(head) == 2
        assert rows == 3
        assert dtypes == {"id": "Int64", "region": "String"}
    plain = pd.DataFrame({"a": [1]})
    assert mod.polars_result_for_preview(plain, 5) == (plain, None, None)


def test_a_preview_looks_for_files_where_a_run_does(tmp_path, monkeypatch, capsys):
    import os
    import sys

    monkeypatch.chdir(tmp_path)  # Puts the test's own folder back afterwards.
    project = tmp_path / "shop"
    (project / ".venv" / "bin").mkdir(parents=True)
    monkeypatch.setattr(sys, "executable", str(project / ".venv" / "bin" / "python"))
    monkeypatch.setattr(sys, "argv", ["preview_asset", "no_such_project", "orders"])
    try:
        _mod().main()
    except SystemExit:
        pass
    capsys.readouterr()
    assert Path(os.getcwd()).resolve() == project.resolve()


def test_a_table_with_notes_about_it_is_the_table():
    from dagster import AssetKey, Output
    mod = _mod()
    key = AssetKey(["a"])
    assert mod.call_step(key, lambda up: Output([up], metadata={"rows": 1}), None, {"up": 7}) == [7]
    empty = mod.call_step(key, lambda: Output(None, metadata={"rows": 1}), None, {})
    assert type(empty).__name__ == "Output"  # its notes are all there is to show


def test_a_step_that_yields_its_results_shows_its_own_rows():
    from types import SimpleNamespace

    class Output:
        def __init__(self, value, output_name):
            self.value, self.output_name = value, output_name

    def step(context):
        yield "a note"
        yield Output([1, 2], "shop__late")
        yield Output([3], "other")

    mod = _mod()
    assert mod.call_step(SimpleNamespace(path=["shop", "late"]), step, None, {}) == [1, 2]
    assert mod.call_step(SimpleNamespace(path=["else"]), step, None, {}) == [3]


def test_a_step_down_the_chain_gets_the_table_it_asks_for():
    from types import SimpleNamespace

    def forecast(context, upstream): ...
    def join(context, left, right, note=None): ...
    def plain(context, orders): ...
    def anything(context, **kwargs): ...

    def reads(**ins):
        return SimpleNamespace(keys_by_input_name={n: SimpleNamespace(path=k.split("/")) for n, k in ins.items()})

    done = {"orders": "every order", "shop/daily": "one row a day", "stock": "the shelf"}
    give = _mod().inputs_for
    assert give(forecast, reads(upstream="shop/daily"), done) == {"upstream": "one row a day"}
    assert give(join, reads(left="shop/daily", right="stock"), done) == {"left": "one row a day", "right": "the shelf"}
    assert give(plain, reads(), done) == {"orders": "every order"}
    assert give(forecast, reads(), {"orders": "every order"}) == {"upstream": "every order"}  # it doesn't say: what there is
    assert give(anything, reads(upstream="shop/daily"), done)["upstream"] == "one row a day"
