"""Looking at an AI step's answer reads what its last run saved. It never asks the model again."""
import pickle
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from scripts import preview_asset as pa  # noqa: E402


class Key:
    def __init__(self, *path):
        self.path = list(path)

    def to_user_string(self):
        return "/".join(self.path)


def _step(key, *kinds, deps=()):
    def never(context):
        raise AssertionError("it ran")
    return SimpleNamespace(keys={key}, tags_by_key={key: {f"dagster/kind/{k}": "" for k in kinds}}, dependency_keys=set(deps), op=SimpleNamespace(compute_fn=never))


def test_a_saved_answer_is_shown_without_running(tmp_path, monkeypatch):
    monkeypatch.setenv("DESIGNER_SAVED_RESULTS", str(tmp_path))
    note, defs = Key("note"), SimpleNamespace(assets=[])
    defs.assets.append(_step(note, "agent", "llm"))
    with pytest.raises(pa.NeedsRun, match="Run note to see its answer"):
        pa.execute_asset_dependencies(defs, "note", {})
    (tmp_path / "note").write_bytes(pickle.dumps({"text": "All good.", "model": "m"}))
    assert pa.execute_asset_dependencies(defs, "note", {}) == {"note": {"text": "All good.", "model": "m"}}
    assert pa.is_ai_step(defs.assets[0], note) and not pa.is_ai_step(_step(note, "pandas"), note)


def test_the_newest_partition_is_shown(tmp_path, monkeypatch):
    import os
    monkeypatch.setenv("DESIGNER_SAVED_RESULTS", str(tmp_path))
    (tmp_path / "ops" / "note").mkdir(parents=True)
    for day, when in (("2026-01-02", 2_000_000_000), ("2026-01-01", 1_900_000_000)):
        f = tmp_path / "ops" / "note" / day
        f.write_bytes(pickle.dumps(day))
        os.utime(f, (when, when))
    assert pa.saved_result(Key("ops", "note")) == "2026-01-02"


def test_one_day_of_a_step_split_by_date(tmp_path, monkeypatch):
    """Running it for no date gives nothing, so what it saved is shown."""
    monkeypatch.setenv("DESIGNER_SAVED_RESULTS", str(tmp_path))
    rows, plain = Key("rows"), _step(Key("rows"), "pandas")
    plain.partitions_def = "daily"
    assert not pa.has_saved_partitions(plain, rows)
    (tmp_path / "rows").mkdir()
    (tmp_path / "rows" / "2026-01-01").write_bytes(pickle.dumps("the first"))
    assert pa.execute_asset_dependencies(SimpleNamespace(assets=[plain]), "rows", {}) == {"rows": "the first"}
    monkeypatch.setenv("DESIGNER_PREVIEW_PARTITION", "2026-01-02")
    with pytest.raises(pa.NeedsRun, match="nothing saved for 2026-01-02"):
        pa.saved_result(rows)


def test_answers_become_rows():
    assert pa.as_table({"text": "Hello", "cost_usd": 1}, 5)["data"] == [{"answer": "Hello"}]
    many = pa.as_table({"text": '[{"a": 1}, {"a": 2, "b": 3}]'}, 1)
    assert (many["data"], many["columns"], many["row_count"], many["sample_limit"]) == ([{"a": 1}], ["a", "b"], 2, 1)
    pd = pytest.importorskip("pandas")
    assert pa.as_table(pd.DataFrame({"x": [1, 2]}), 9)["data"] == [{"x": 1}, {"x": 2}]


def test_a_result_that_is_not_a_table_is_shown_from_the_last_run(tmp_path, monkeypatch):
    """A built site is a dictionary: what it says is shown, the files packed inside aren't."""
    monkeypatch.setenv("DESIGNER_SAVED_RESULTS", str(tmp_path))
    site = Key("site")
    assert pa.saved_value(site) is None
    (tmp_path / "site").write_bytes(pickle.dumps({"pages": 3, "files": ["index.html"], "snapshot": {"a": "x" * 500, "b": "y" * 500}, "one": b"abc"}))
    assert pa.as_shown(pa.saved_value(site), 5) == {
        "success": True, "value": {"pages": 3, "files": ["index.html"], "snapshot": "2 files or other packed items", "one": "(3 bytes)"}}
    (tmp_path / "site").write_bytes(b"not a pickle")
    assert pa.saved_value(site) is None
    pd = pytest.importorskip("pandas")
    (tmp_path / "site").write_bytes(pickle.dumps(pd.DataFrame({"x": [1]})))
    assert pa.saved_value(site) is None  # a table is read fresh


def test_other_results_are_shown_as_they_are():
    rows = pa.as_shown([{"a": 1, "b": {"c": [1, 2]}}, {"a": 2}, {"a": 3}], 2)
    assert (rows["data"], rows["row_count"], rows["sample_limit"]) == ([{"a": 1, "b": '{"c": [1, 2]}'}, {"a": 2}], 3, 2)
    assert pa.as_shown("Done", 5)["value"] == "Done" and pa.as_shown(float("nan"), 5)["value"] is None
    assert pa.readable_value(list(range(150)))[-1] == "… 50 more"
    assert pa.readable_value({"when": Path("x")}) == {"when": "x"}


def test_a_step_that_reads_from_its_run_shows_what_it_saved(tmp_path, monkeypatch):
    """Steps of an imported job: each asks Dagster for what the steps before it kept, which there is none of in a preview."""
    monkeypatch.setenv("DESIGNER_SAVED_RESULTS", str(tmp_path))

    def compute(context):
        return context.op_execution_context.instance

    step = _step(Key("job_steps", "join"), "pandas")
    step.op.compute_fn = SimpleNamespace(decorated_fn=compute)
    defs = SimpleNamespace(assets=[step])
    with pytest.raises(pa.NeedsRun, match="Run job_steps/join to see its rows"):
        pa.execute_asset_dependencies(defs, "job_steps/join", {})
    (tmp_path / "job_steps").mkdir()
    (tmp_path / "job_steps" / "join").write_bytes(pickle.dumps("rows"))
    assert pa.execute_asset_dependencies(defs, "job_steps/join", {}) == {"job_steps/join": "rows"}
    assert not pa.only_in_a_run(_step(Key("plain"), "pandas"))
