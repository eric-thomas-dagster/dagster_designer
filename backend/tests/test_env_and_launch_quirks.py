"""Keys files keep what people wrote in them, and a run that never starts says so."""

import asyncio

import pytest
from fastapi import HTTPException

from app.api import pipelines
from app.services import claude_tasks
from app.services.warehouse_recipe_service import read_env_file, write_env_file


def test_saving_keys_keeps_comments_and_order(tmp_path):
    (tmp_path / ".env").write_text("# Shop\nSHOP_KEY=abc\n\n# Mail, ask Kim\nexport MAIL='a b'\nOLD=1\n", encoding="utf-8")
    write_env_file(tmp_path, {"SHOP_KEY": "new value", "MAIL": "a b", "ADDED": "x#y"})
    text = (tmp_path / ".env").read_text(encoding="utf-8")
    assert "# Shop\n" in text and "# Mail, ask Kim\nexport MAIL='a b'\n" in text and "OLD" not in text
    assert read_env_file(tmp_path) == {"SHOP_KEY": "new value", "MAIL": "a b", "ADDED": "x#y"}


def test_keys_that_are_there_twice_or_over_lines(tmp_path):
    (tmp_path / ".env").write_text('A=1\nA=2\nKEY="one\ntwo"\nlast=no newline', encoding="utf-8")
    write_env_file(tmp_path, {"A": "3", "KEY": "one\ntwo", "last": "no newline", "B": ""})
    assert read_env_file(tmp_path) == {"A": "3", "KEY": "one\ntwo", "last": "no newline", "B": ""}


def test_a_file_from_notepad(tmp_path):
    (tmp_path / ".env").write_text("FIRST=1\n", encoding="utf-8-sig")
    assert read_env_file(tmp_path) == {"FIRST": "1"}


def test_a_new_file(tmp_path):
    write_env_file(tmp_path, {"A": "1"})
    assert read_env_file(tmp_path) == {"A": "1"}


def test_a_run_that_never_starts_is_known(tmp_path):
    state = {"project_id": "p", "state": "running", "started": False, "stdout": "", "stderr": ""}
    pipelines._launches["l"] = state
    # There is no dg in this folder, so it can't start.
    asyncio.run(pipelines._run_job_launch_in_background("p", tmp_path, "nightly", pipelines.LaunchJobRequest(), state))
    told = asyncio.run(pipelines.launch_state("p", "l"))
    assert told["state"] == "failed" and not told["started"] and told["stderr"]
    with pytest.raises(HTTPException):
        asyncio.run(pipelines.launch_state("other", "l"))


def test_two_tasks_with_one_name_stay_two(tmp_path, monkeypatch):
    monkeypatch.setattr(claude_tasks, "_file", lambda: tmp_path / "tasks.json")
    both = claude_tasks.receive([{"name": "Report", "prompt": "one"}, {"name": "report", "prompt": "two"}])
    assert len({t["id"] for t in both}) == 2
    assert claude_tasks.receive([{"name": "Report", "prompt": "newer"}])[0]["id"] == both[0]["id"]
