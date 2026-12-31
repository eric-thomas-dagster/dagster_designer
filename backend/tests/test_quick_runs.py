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
