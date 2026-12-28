"""Finding the code behind a run that failed."""
import asyncio
from types import SimpleNamespace

import pytest

from app.services import plus_change, run_code

SITE = "/usr/local/lib/python3.12/site-packages"
STACK = [[f'  File "{SITE}/dagster/_core/x.py", line 5, in run\n    go()'], ['  File "/usr/local/lib/python3.12/json/__init__.py", line 9, in loads\n', '  File "/opt/dagster/app/shop/defs/orders.py", line 3, in orders\n    rows["total"]']]


def _event(**k): return SimpleNamespace(**{"type_name": "ExecutionStepFailureEvent", "step_key": "orders", "frames": [], **k})
def _detail(**k): return SimpleNamespace(**{"assets": [], "tags": {}, **k})


def test_only_the_persons_own_lines_are_kept():
    assert run_code.frames(STACK) == ["/opt/dagster/app/shop/defs/orders.py:3"]


def test_a_path_is_found_by_its_end_and_never_guessed():
    files = ["projects/a/src/shop/defs/orders.py", "projects/a/src/shop/__init__.py", "projects/b/src/other/defs/orders.py", "lib/utils/__init__.py"]
    assert run_code.in_repository("/opt/app/shop/defs/orders.py", files) == files[0]
    assert run_code.in_repository("C:\\x\\shop\\defs\\orders.py", files) == files[0]
    assert run_code.in_repository("/opt/app/defs/orders.py", files) is None             # two could be it
    assert run_code.in_repository(f"{SITE}/requests/utils/__init__.py", files) is None    # another package's
    assert run_code.in_repository(f"{SITE}/shop/__init__.py", files) == files[1]          # installed from here


def test_the_settings_of_a_step_and_of_a_check_that_belongs_to_it():
    files = {"a/defs.yaml": "type: x.A\nattributes:\n  asset_name: orders\n---\ntype: x.B\nattributes:\n  asset_name: orders_clean\n"}
    assert "x.B" in run_code.settings_of("orders_clean_not_null", files)[1] and "x.A" in run_code.settings_of("orders", files)[1]
    assert run_code.settings_of("order", files) is None


def test_a_local_run_reads_its_own_folder_and_nothing_outside(tmp_path):
    (tmp_path / "secret.py").write_text("no", encoding="utf-8")
    code = tmp_path / "p" / "src" / "shop" / "defs"
    (code / "orders").mkdir(parents=True)
    (code / "orders.py").write_text("def orders():\n    rows = {}\n    return rows['total']\n", encoding="utf-8")
    (code / "orders" / "defs.yaml").write_text("type: x.A\nattributes:\n  asset_name: orders\n", encoding="utf-8")
    found = asyncio.run(run_code.gather(SimpleNamespace(is_dagster_plus=False), tmp_path / "p", _detail(), [_event(frames=run_code.frames(STACK))]))
    assert ">    3     return rows['total']" in found["text"] and "asset_name: orders" in found["text"]
    assert [r["line"] for r in found["read"]] == [3, None] and found["note"] is None
    assert asyncio.run(run_code._Folder(tmp_path / "p").read("../secret.py")) is None


@pytest.fixture
def live(monkeypatch):
    used = []

    class Hub:
        def __init__(self, repo): self.repo = repo
        async def __aenter__(self): return self
        async def __aexit__(self, *_): pass
        async def files(self, ref): used.append((self.repo, ref)); return ["src/shop/defs/orders.py"]
        async def read(self, path, ref): return "a\nb\nc\n"
    async def none(project): return {}
    monkeypatch.setattr(plus_change, "GitHub", Hub)
    monkeypatch.setattr(plus_change, "locations", none)
    monkeypatch.setattr(run_code.promotion_config, "find_mapping", lambda *a: None)
    monkeypatch.setattr(run_code.promotion_config, "get_github_token", lambda: "t")
    return used


TAGS = {"dagster/code_location": "shop", "dagster/git_project_url": "https://github.com/o/r/tree/abc/x", "dagster/git_commit_hash": "abc"}
PLUS = SimpleNamespace(is_dagster_plus=True, dagster_plus_org="o")


def test_a_live_run_reads_the_commit_it_ran(live, tmp_path):
    found = asyncio.run(run_code.gather(PLUS, tmp_path, _detail(tags=TAGS), [_event(frames=run_code.frames(STACK))]))
    assert live == [("o/r", "abc")] and found["read"][0]["url"] == "https://github.com/o/r/blob/abc/src/shop/defs/orders.py#L3"


def test_it_says_what_is_missing(live, monkeypatch, tmp_path):
    ask = lambda tags: asyncio.run(run_code.gather(PLUS, tmp_path, _detail(tags=tags), [_event()]))["note"]
    assert "Choose its repository" in ask({"dagster/code_location": "shop"})
    monkeypatch.setattr(run_code.promotion_config, "get_github_token", lambda: None)
    assert ask(TAGS) == "Sign in to GitHub, and the code in o/r can be read too." and not live
