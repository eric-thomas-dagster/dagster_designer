"""Approvals kept in cloud storage are read and answered here. file:// stands in for the storage."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import cloud_approvals

pytest.importorskip("fsspec")
PYTHON = Path(sys.executable)


@pytest.fixture
def cloud(tmp_path):
    cloud_approvals._seen.clear()
    kept, folder = tmp_path / "bucket/ok", tmp_path / "project"
    (kept / "pending").mkdir(parents=True)
    folder.mkdir()
    (folder / ".env").write_text(f"KEPT=file://{kept.as_posix()}\n", encoding="utf-8")
    (kept / "pending/ok.json").write_text(json.dumps({"fingerprint": "f1", "summary": "Send it?", "requested_at": "2026-12-30", "parked": True, "checkpoint_id": "c1"}))
    return kept, folder


def _project(where="{{ env.KEPT }}"):
    gate = {"id": "ok", "op": "approve", "approval_dir": where}
    return SimpleNamespace(id="p", components=[SimpleNamespace(id="a1", label="a1", component_type="x.AgenticPipelineComponent", attributes={"asset_name_prefix": "help", "steps": [gate]})])


def test_a_question_in_the_storage_is_shown_and_answered_there(cloud):
    kept, folder = cloud
    asks, problems = cloud_approvals.waiting(_project(), folder, PYTHON)
    assert problems == [] and (asks[0]["summary"], asks[0]["cloud"], asks[0]["resumes"]) == ("Send it?", True, True)
    assert cloud_approvals.decide(_project(), folder, PYTHON, "a1", "ok", "ok", "f1", True, "Fine")
    said = json.loads((kept / "ok.json").read_text())
    assert (said["approved"], said["fingerprint"], said["reason"]) == (True, "f1", "Fine")
    assert cloud_approvals.waiting(_project(), folder, PYTHON) == ([], [])


def test_an_answer_only_counts_for_what_was_shown(cloud):
    kept, folder = cloud
    with pytest.raises(LookupError, match="changed"):
        cloud_approvals.decide(_project(), folder, PYTHON, "a1", "ok", "ok", "old", True)
    assert not (kept / "ok.json").exists()


def test_one_kept_on_this_computer_is_left_to_the_other_reader(cloud):
    assert cloud_approvals.waiting(_project("data/ok"), cloud[1], PYTHON) == ([], [])
    assert cloud_approvals.decide(_project("data/ok"), cloud[1], PYTHON, "a1", "ok", "ok", "f1", True) is False


def test_storage_that_cant_be_read_says_what_to_do(cloud, monkeypatch):
    monkeypatch.setattr(cloud_approvals, "_ask", lambda *a: {"s3://b/ok": {"error": "ImportError: Install s3fs to access S3"}})
    asks, [problem] = cloud_approvals.waiting(_project("s3://b/ok"), cloud[1], PYTHON)
    assert asks == [] and problem["agent"] == "help" and "needs the package s3fs" in problem["text"]


def test_a_name_in_the_storage_cant_leave_the_copy(tmp_path):
    found = {"s3://b/ok": {"files": {"../../../evil.json": {}}}}
    cloud_approvals._copied(_project("s3://b/ok"), tmp_path, found, tmp_path / "in")
    assert not list(tmp_path.rglob("evil.json"))
