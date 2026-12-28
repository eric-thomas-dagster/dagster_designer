"""A change AI suggests for a run that failed: only what fits the file is kept."""
import asyncio
from types import SimpleNamespace

import pytest

from app.api import projects
from app.services import plus_change, promotion_service, run_fix

FILE = "type: x.A\nattributes:\n  asset_name: orders\n  path: order.csv\n  api_key: abcd1234\n"
FILES = {"src/shop/defs/orders/defs.yaml": FILE}
PATH = next(iter(FILES))


def _edit(find, put, path=PATH): return {"path": path, "edits": [{"find": find, "replace": put}]}


def test_a_change_that_fits():
    assert run_fix.applied(FILES, _edit("path: order.csv", "path: orders.csv")) == (PATH, FILE.replace("order.csv", "orders.csv"))
    dos = {PATH: FILE.replace("\n", "\r\n")}
    assert run_fix.applied(dos, _edit("  path: order.csv\n", "  path: orders.csv\n"))[1] == dos[PATH].replace("order.csv", "orders.csv")


@pytest.mark.parametrize("answer, says", [
    ({"none": "The key ran out."}, "The key ran out"), (_edit("nope", "x"), "doesn't fit"), (_edit("a", "x"), "doesn't fit"),
    (_edit("path: order.csv", "path: orders.csv", "other.yaml"), "one of this run's files"), (_edit("path: order.csv", "path: [orders"), "can't be read"),
    (_edit("path: order.csv", "path: order.csv"), "doesn't change anything"), (_edit("abcd1234", "(hidden)"), "doesn't fit"), ({"path": PATH}, "one of this run's files")])
def test_a_change_that_is_refused(answer, says):
    with pytest.raises(plus_change.ChangeError, match=says):
        run_fix.applied(FILES, answer)


def test_the_closest_requirements():
    assert run_fix._requirements(["pyproject.toml", "projects/a/pyproject.toml", "projects/b/pyproject.toml"], "projects/a/src/a/defs") == "projects/a/pyproject.toml"


def test_what_was_shown_is_what_is_saved_and_no_secret_is_sent_to_ai(monkeypatch):
    asked = []

    class Hub:
        def __init__(self, repo): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *_): pass
        async def files(self, ref): return [PATH, "pyproject.toml"]
        async def read(self, path, ref): return FILES.get(path, "[project]\nname='shop'\n")
    async def home(*a): return SimpleNamespace(owner_repo="o/r", default_branch="main", defs_subdir="src/shop/defs")
    async def branch(*a): return "main"
    async def llm(system, prompt):
        asked.append(prompt)
        if len(asked) == 1:
            return '{"path": "%s", "edits": [{"find": "a", "replace": "b"}]}' % PATH
        return '```json\n{"path": "%s", "edits": [{"find": "order.csv", "replace": "orders.csv"}], "why": "The file has an s."}\n```' % PATH
    monkeypatch.setattr(plus_change, "GitHub", Hub)
    monkeypatch.setattr(plus_change, "home_of", home)
    monkeypatch.setattr(promotion_service, "_resolve_target_git_branch", branch)
    monkeypatch.setattr(projects, "_call_llm", llm)
    project = SimpleNamespace(dagster_plus_org="o", dagster_plus_token="t", dagster_plus_deployment="prod", dagster_plus_region=None)
    plan = asyncio.run(run_fix.plan(project, "shop", "No such file: order.csv", [PATH]))
    assert len(asked) == 2 and "doesn't fit" in asked[1]  # told what was wrong, once
    assert "abcd1234" not in "".join(asked) and "pyproject.toml" in asked[0]
    assert "abcd1234" in plan["after"] and "+  path: orders.csv" in plan["difference"] and run_fix.planned(plan["id"]) is plan
