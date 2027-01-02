import json
import sqlite3
from types import SimpleNamespace as NS

from app.services import quick_runs


def project(links, *names):
    return NS(graph=NS(nodes=[NS(id=f"id_{n}", node_kind="asset", data={"asset_key": n}) for n in names],
                       edges=[NS(source=f"id_{a}", target=f"id_{b}") for a, b in links]))


def test_only_steps_in_a_row_share_a_process(tmp_path):
    p = project([("a", "b"), ("b", "c"), ("a", "d")], "a", "b", "c", "d")
    assert quick_runs.one_after_another(p, ["a"]) and quick_runs.one_after_another(p, ["a", "b", "c"])
    assert not quick_runs.one_after_another(p, ["a", "b", "d"])  # b and d can run side by side
    assert not quick_runs.one_after_another(p, ["a", "c"])  # so can two without a link
    assert not quick_runs.one_after_another(p, ["a", "unknown"]) and not quick_runs.one_after_another(p, [])


def test_the_runs_settings_are_kept_and_so_is_a_projects_own_executor(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    p = project([], "a")
    assert quick_runs.in_one_process(p, tmp_path, ["a"], {"ops": {"a": 1}}) == {"ops": {"a": 1}, "execution": {"config": {"in_process": {}}}}
    assert quick_runs.in_one_process(p, tmp_path, ["a"], {"execution": 1}) == {"execution": 1}
    (src / "definitions.py").write_text("defs = Definitions(executor=docker_executor)", encoding="utf-8")
    assert quick_runs.in_one_process(p, tmp_path, ["a"], None) is None


def test_what_was_never_made(tmp_path):
    assert quick_runs.never_made(tmp_path, ["a"]) == {"a"}
    (tmp_path / "history" / "runs").mkdir(parents=True)
    conn = sqlite3.connect(tmp_path / "history" / "runs" / "index.db")
    conn.execute("CREATE TABLE asset_keys (asset_key TEXT, last_materialization_timestamp TEXT, wipe_timestamp TEXT)")
    conn.executemany("INSERT INTO asset_keys VALUES (?, ?, ?)", [(json.dumps(["shop", "made"]), "2026-01-02", None), (json.dumps(["planned"]), None, None), (json.dumps(["wiped"]), "2026-01-02", "2026-01-03")])
    conn.commit()
    assert quick_runs.never_made(tmp_path, ["shop/made", "planned", "wiped", "new"]) == {"planned", "wiped", "new"}
    conn.execute("DROP TABLE asset_keys")
    conn.commit()
    conn.close()
    assert quick_runs.never_made(tmp_path, ["a"]) is None


def test_a_day_that_is_missing_above_is_made_too(tmp_path, monkeypatch):
    import asyncio

    from app.api import projects

    (tmp_path / "history" / "runs").mkdir(parents=True)
    conn = sqlite3.connect(tmp_path / "history" / "runs" / "index.db")
    conn.execute("CREATE TABLE event_logs (asset_key TEXT, partition TEXT, dagster_event_type TEXT)")
    conn.executemany("INSERT INTO event_logs VALUES (?, ?, ?)", [('["raw"]', "2026-01-01", "ASSET_MATERIALIZATION"), ('["reviews"]', "2026-01-02", "ASSET_MATERIALIZATION_PLANNED")])
    conn.commit()
    conn.close()
    p = project([("raw", "reviews"), ("reviews", "note"), ("weekly", "note"), ("prices", "note")], "raw", "reviews", "weekly", "prices", "note")
    p.id = "p"
    days = {"note": {"daily": 1}, "reviews": {"daily": 1}, "raw": {"daily": 1}, "weekly": {"weekly": 1}, "prices": None}

    async def of(_, key):
        return NS(partitions_def=days[key])

    monkeypatch.setattr(projects, "get_asset_partitions", of)
    above = lambda day: asyncio.run(projects._upstream_without_that_day(p, ["note"], day, tmp_path))  # noqa: E731
    assert above("2026-01-01") == ["reviews"]  # raw has that day
    assert above("2026-01-02") == ["raw", "reviews"]  # started but never made


def test_a_pipeline_whose_steps_are_assets_runs_in_one_process():
    """An imported workflow: two files it reads, and one pipeline component with a box for each step."""
    p = project([("orders", "x_steps/a"), ("items", "x_steps/b"), ("x_steps/a", "x_steps/c"), ("x_steps/b", "x_steps/c"), ("x_steps/c", "x")],
                "orders", "items", "x_steps/a", "x_steps/b", "x_steps/c", "x")
    for n in p.graph.nodes:
        n.data["component_id"] = "flow" if n.data["asset_key"].startswith("x") else n.data["asset_key"]
    p.components = [NS(id="flow", attributes={"step_execution": "asset_per_step"}), NS(id="orders", attributes={}), NS(id="items", attributes={})]
    keys = [n.data["asset_key"] for n in p.graph.nodes]
    assert quick_runs.steps_of_one_pipeline(p, keys)
    assert not quick_runs.steps_of_one_pipeline(p, ["orders", "items"])
    # Any number of files it reads; slow steps, which gain from running side by side, only a few.
    for kind, together in (("dagster_community_components.DataframeFromYxdbComponent", True), ("dagster_community_components.RestApiComponent", False)):
        p.components[1:] = [NS(id=f"in{i}", component_type=kind, attributes={}) for i in range(5)]
        p.graph.nodes = [n for n in p.graph.nodes if n.data["component_id"] == "flow"] + [NS(id=f"in{i}", node_kind="asset", data={"asset_key": f"in{i}", "component_id": f"in{i}"}) for i in range(5)]
        assert quick_runs.steps_of_one_pipeline(p, [n.data["asset_key"] for n in p.graph.nodes]) == together
    p.components[0].attributes = {}
    assert not quick_runs.steps_of_one_pipeline(p, keys)


def test_steps_that_share_a_duckdb_file_take_turns(tmp_path):
    (tmp_path / "src").mkdir()
    p = project([("a", "c"), ("b", "c")], "a", "b", "c")
    for n in p.graph.nodes[:2]:
        n.data["kinds"] = ["duckdb"]
    assert quick_runs.in_one_process(p, tmp_path, ["a", "b", "c"], None) == {"execution": {"config": {"multiprocess": {"max_concurrent": 1}}}}
    for n in p.graph.nodes[:2]:
        n.data["component_id"] = "one_dbt_project"  # its models are one step
    assert quick_runs.in_one_process(p, tmp_path, ["a", "b", "c"], None) is None


def test_a_job_lets_steps_that_share_a_duckdb_file_take_turns(tmp_path):
    p = project([], "a", "b", "c")
    for n in p.graph.nodes[:2]:
        n.data["kinds"] = ["duckdb"]
    for job, keys in (("both", "[a, b]"), ("one", "[a, c]"), ("by_group", "['group:x']")):
        (tmp_path / "src" / job).mkdir(parents=True)
        (tmp_path / "src" / job / "defs.yaml").write_text(f"type: x.AssetJobComponent\nattributes: {{job_name: {job}, asset_keys: {keys}}}\n", encoding="utf-8")
    turns = {"execution": {"config": {"multiprocess": {"max_concurrent": 1}}}}
    of = lambda job, config=None: quick_runs.job_config(p, tmp_path, job, config)  # noqa: E731
    assert of("both", {"ops": {}}) == {"ops": {}, **turns}
    assert of("one") is None
    assert of("by_group") == of("written_in_python") == turns  # what it runs can't be told, so it might be both
    assert of("both", {"execution": {"config": {}}}) == {"execution": {"config": {}}}
