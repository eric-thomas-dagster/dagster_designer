import sqlite3
import time

from app.services import remembered


def home_with_runs(tmp_path, *statuses, at=None):
    (tmp_path / "history").mkdir(exist_ok=True)
    conn = sqlite3.connect(tmp_path / "history" / "runs.db")
    conn.execute("CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, status TEXT, update_timestamp TEXT)")
    for s in statuses:
        conn.execute("INSERT INTO runs (status, update_timestamp) VALUES (?, ?)", (s, at or time.strftime("%Y-%m-%d %H:%M:%S.000001", time.gmtime())))
    conn.commit()
    conn.close()
    return tmp_path


def test_an_answer_is_kept_until_a_run_comes(tmp_path):
    home = home_with_runs(tmp_path, "SUCCESS")
    remembered.keep(home, "runs", {"limit": 5}, {"runs": [1]}, remembered.runs_mark(home))
    assert remembered.recall(home, "runs", {"limit": 5}) == {"runs": [1]}
    assert remembered.recall(home, "runs", {"limit": 6}) is None
    home_with_runs(tmp_path, "FAILURE")
    assert remembered.recall(home, "runs", {"limit": 5}) is None


def test_nothing_is_kept_while_a_run_is_going_or_when_one_came_in_between(tmp_path):
    home = home_with_runs(tmp_path, "SUCCESS")
    before = remembered.runs_mark(home)
    home_with_runs(tmp_path, "STARTED")
    assert remembered.runs_mark(home) is None
    remembered.keep(home, "runs", {}, {"runs": []}, before)
    assert remembered.recall(home, "runs", {}) is None


def test_a_run_that_was_left_hanging_days_ago_does_not_count_as_going(tmp_path):
    assert remembered.runs_mark(home_with_runs(tmp_path, "STARTED", at="2020-01-01 00:00:00.000000"))


def test_no_runs_and_a_broken_file_are_no_problem(tmp_path):
    assert remembered.runs_mark(tmp_path) is None and remembered.recall(tmp_path, "runs", {}) is None
    home = home_with_runs(tmp_path, "SUCCESS")
    (home / remembered.FILE).write_text("{broken", encoding="utf-8")
    remembered.keep(home, "runs", {}, [1], remembered.runs_mark(home))
    assert remembered.recall(home, "runs", {}) == [1]


def test_something_made_without_a_run_counts_too(tmp_path):
    home = home_with_runs(tmp_path, "SUCCESS")
    (home / "history" / "runs").mkdir()
    conn = sqlite3.connect(home / "history" / "runs" / "index.db")
    conn.execute("CREATE TABLE event_logs (id INTEGER PRIMARY KEY)")
    conn.execute("INSERT INTO event_logs DEFAULT VALUES")
    conn.commit()
    before = remembered.runs_mark(home)
    conn.execute("INSERT INTO event_logs DEFAULT VALUES")
    conn.commit()
    conn.close()
    assert before and remembered.runs_mark(home) != before


def test_the_last_run_of_each_asset_is_only_read_again_after_a_run(tmp_path, monkeypatch):
    import asyncio
    import subprocess
    from types import SimpleNamespace as NS

    from app.api import projects

    home = tmp_path / ".designer_dagster_home"
    home.mkdir()
    home_with_runs(home, "SUCCESS")
    python = projects.venv_bin_path(tmp_path / ".venv", "python")
    python.parent.mkdir(parents=True)
    python.write_text("")
    reads = []

    def read(*a, **k):
        reads.append(1)
        return NS(returncode=0, stdout='{"sales": {"status": "%s"}}' % ("success" if len(reads) == 1 else "failure"))

    monkeypatch.setattr(subprocess, "run", read)
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda p: tmp_path)

    def status():
        node = NS(node_kind="asset", data={"asset_key": "sales"})
        asyncio.run(projects._merge_local_last_run_status(NS(id="p", graph=NS(nodes=[node]))))
        return node.data["last_run_status"]

    assert [status(), status(), len(reads)] == ["success", "success", 1]
    home_with_runs(home, "FAILURE")
    assert [status(), len(reads)] == ["failure", 2]
