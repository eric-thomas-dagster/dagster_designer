"""Each change Designer makes to an agent is kept in the project's git repository by itself."""
import asyncio
import json
import subprocess

import pytest

from app.services import agent_keeping as k
from app.services import agent_versions as v
from tests.test_agent_versions import _repo, _save, _words, _write

PID = "0f0e0d0c-1111-4222-8333-444455556677"


@pytest.fixture(autouse=True)
def project(tmp_path, monkeypatch):
    for name in ("_folders", "_open", "_before", "_read", "_keeping"):
        monkeypatch.setattr(k, name, {})
    k._folders[PID] = tmp_path


def _change(folder, *each):
    async def go():
        for words in each:
            k.begin([PID])
            _write(folder, words)
            k.finish([PID])
        await k.settled(folder)
    asyncio.run(go())


def test_keeps_how_it_was_and_how_it_is_and_nothing_else(tmp_path):
    repo = _repo(tmp_path)
    (tmp_path / "a.txt").write_text("a")
    _save(repo, "first")
    file = _write(tmp_path, "Never kept.")
    (tmp_path / "a.txt").write_text("b")
    repo.git.add("a.txt")
    (tmp_path / "a.txt").write_text("c")
    _change(tmp_path, "Two.", "Three.")
    assert _words(v.state(file)) == ["Three.", "Two.", "Never kept."] and v.state(file)["kept"]
    assert repo.git.diff("--cached", "--name-only") == "a.txt" and repo.git.status("--porcelain") == "MM a.txt"
    was = repo.head.commit.hexsha
    _change(tmp_path, "Three.")
    assert repo.head.commit.hexsha == was


def test_a_new_agent_and_a_repository_without_anything_in_it(tmp_path):
    repo = _repo(tmp_path)
    _change(tmp_path, "One.")
    assert list(repo.head.commit.stats.files) == ["src/shop/defs/inbox/defs.yaml"] and not repo.git.status("--porcelain")


def test_waits_for_the_last_one_that_is_still_at_it(tmp_path):
    repo = _repo(tmp_path)
    file = _write(tmp_path, "One.")
    _save(repo, "first")

    async def go():
        k.begin([PID])
        _write(tmp_path, "Turns out not to load.")
        k.begin([PID])
        k.finish([PID])
        _write(tmp_path, "One.")
        k.finish([PID])
        await k.settled(tmp_path)
    asyncio.run(go())
    assert _words(v.state(file)) == ["One."]


@pytest.mark.parametrize("why", ["hook", "signature", "merge", "detached", "key", "left out"])
def test_leaves_it_when_something_is_in_the_way(tmp_path, why):
    repo = _repo(tmp_path)
    file = _write(tmp_path, "One.")
    _save(repo, "first")
    was = repo.head.commit.hexsha
    if why == "hook":
        (tmp_path / ".git/hooks").mkdir(exist_ok=True)
        (tmp_path / ".git/hooks/pre-commit").write_text("#!/bin/sh\nexit 1\n")
    if why == "signature":
        repo.git.config("commit.gpgsign", "true")
    if why == "merge":
        (tmp_path / ".git/MERGE_HEAD").write_text(was)
    if why == "detached":
        repo.git.checkout(was)
    if why == "left out":
        repo.git.rm("--cached", "src/shop/defs/inbox/defs.yaml")
        repo.git.commit("-m", "out")
        was = repo.head.commit.hexsha
        (tmp_path / ".git/info").mkdir(exist_ok=True)
        (tmp_path / ".git/info/exclude").write_text("src/\n")

    async def go():
        k.begin([PID])
        text = file.read_text().replace("One.", "Two.")
        file.write_text(text.replace("attributes:\n", "attributes:\n  api_key: sk-typed-in\n") if why == "key" else text)
        k.finish([PID])
        await k.settled(tmp_path)
    asyncio.run(go())
    assert repo.head.commit.hexsha == was
    assert v.state(file)["can_keep"] is False if why == "left out" else v.state(file)["not_by_itself"]


def test_a_request_that_changes_an_agent_is_kept(tmp_path):
    from app.main import _DesignerWritesMiddleware
    repo = _repo(tmp_path)
    file = _write(tmp_path, "One.")
    _save(repo, "first")

    async def handler(scope, receive, send):
        await receive()
        _write(tmp_path, "Two.")

    async def receive():
        return {"type": "http.request", "body": json.dumps({"project_id": PID}).encode(), "more_body": False}

    async def go():
        await _DesignerWritesMiddleware(handler)({"type": "http", "method": "PATCH", "path": "/api/v1/templates/component-instance/inbox/attributes"}, receive, None)
        await k.settled(tmp_path)
    asyncio.run(go())
    assert _words(v.state(file)) == ["Two.", "One."]


def test_long_requests_do_not_hold_it_up():
    assert not any(map(k.can_change, [f"/api/v1/agents/{PID}/try", f"/api/v1/projects/{PID}/materialize", f"/api/v1/projects/{PID}/runs/r/fix/draft"]))
    assert all(map(k.can_change, ["/api/v1/templates/component-instance/try/attributes", f"/api/v1/projects/{PID}/ai-fix/run"]))


def test_sends_what_was_kept_when_there_is_nothing_else(tmp_path, monkeypatch):
    from app.api import projects
    there = tmp_path / "there.git"
    subprocess.run(["git", "init", "-q", "--bare", str(there)], check=True)
    folder = tmp_path / "p"
    repo = _repo(folder)
    _write(folder, "One.")
    _save(repo, "first")
    repo.create_remote("origin", str(there))
    monkeypatch.setattr(projects.project_service, "get_project", lambda _: object())
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda _: folder)
    assert asyncio.run(projects.project_git_status("p")).ahead == 1
    sent = asyncio.run(projects.project_git_commit_push("p", projects.GitCommitPushRequest(files=[], message="")))
    assert sent.pushed and asyncio.run(projects.project_git_status("p")).ahead == 0
