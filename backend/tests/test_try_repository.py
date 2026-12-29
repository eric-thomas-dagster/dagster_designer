"""Trying an agent that works in a GitHub repository: GitHub never hears of it."""
import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "try_agent.py"


@pytest.fixture
def script():
    spec = importlib.util.spec_from_file_location("try_agent_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    yield module
    sys.path.remove(str(SCRIPT.parent))


def git(folder, *args):
    who = ["-c", "user.name=T", "-c", "user.email=t@example.com"]
    return subprocess.run(["git", *who, *args], cwd=folder, check=True, capture_output=True, text=True, encoding="utf-8").stdout.strip()


@pytest.fixture
def Copy(tmp_path):
    """The library's own copy of a repository, as far as a try uses it."""
    hub, folder = tmp_path / "hub.git", tmp_path / "work"
    git(tmp_path, "init", "--quiet", "--bare", "-b", "main", str(hub))
    git(tmp_path, "clone", "--quiet", str(hub), str(folder))
    git(folder, "checkout", "--quiet", "-B", "main")
    (folder / "ledger.txt").write_text("one\n", encoding="utf-8")
    git(folder, "add", "."), git(folder, "commit", "--quiet", "-m", "first"), git(folder, "push", "--quiet", "origin", "main")

    class Copy:
        def __init__(self, chosen=None):
            self.hub, self.folder, self.repo, self.main, self.branch, self.chosen, self.pull, self.start = str(hub), str(folder), "me/briefs", "main", "main", chosen, None, None
            self.before = {"main": git(hub, "rev-parse", "main")}
            self._settings = (folder / ".git" / "config").read_bytes()

        def _run(self, *args, cwd=None, check=True):
            return subprocess.run(["git", *args], cwd=cwd, check=check, capture_output=True, text=True, encoding="utf-8")

        def _heads(self):
            return {r: "" for r in git(self.hub, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n")}

        def save(self, text):
            raise AssertionError("GitHub was changed")

        def open_pull_request(self, title, body="", branch=None):
            raise AssertionError("GitHub was asked")

        def merge_pull_request(self):
            raise AssertionError("GitHub was asked")
    return Copy


def test_what_it_changed_is_shown_and_its_pull_request_is_only_played(script, Copy, monkeypatch):
    monkeypatch.setenv("MY_TOKEN", "made-up-value")
    script.only_here(Copy)
    copy = Copy()
    folder = Path(copy.folder)
    with pytest.raises(ValueError, match="branch of its own"):
        copy.open_pull_request("Demo")
    git(folder, "checkout", "--quiet", "-b", "demo")
    (folder / "démo.md").write_text("Café made-up-value\n", encoding="utf-8")
    git(folder, "add", "."), git(folder, "commit", "--quiet", "-m", "demo")
    with pytest.raises(ValueError, match="no pushed branch"):
        copy.open_pull_request("Demo")
    git(folder, "push", "--quiet", "origin", "demo")
    assert "This is a try" in copy.open_pull_request("Demo", "What to click")
    assert "as if it is merged" in copy.merge_pull_request()
    git(folder, "checkout", "--quiet", "main"), git(folder, "pull", "--quiet", "origin", "main")
    (folder / "ledger.txt").write_text("one\ntwo\n", encoding="utf-8")
    (folder / "picture.bin").write_bytes(b"\0\1\2")
    got = copy.save("done")
    assert got["pull_request_state"] == "merged"
    assert got["tried_files"] == [{"path": "démo.md", "added": 1, "removed": 0, "text": "Café …\n"}, {"path": "ledger.txt", "added": 1, "removed": 0, "text": "one\ntwo\n"},
                                  {"path": "picture.bin", "added": None, "removed": None, "text": None}]


def test_only_the_chosen_branch(script, Copy):
    script.only_here(Copy)
    with pytest.raises(ValueError, match="Only branch demo"):
        Copy("demo").open_pull_request("x", branch="other")


def test_an_older_library_has_no_pull_requests(script):
    class Old:
        def save(self, text):
            raise AssertionError
    script.only_here(Old)
    assert Old().save("x") == {} and not hasattr(Old, "open_pull_request")
