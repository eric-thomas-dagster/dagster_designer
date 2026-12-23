"""Saved rows: shown at once the next time a step is clicked, while the current ones are read."""
import asyncio

import pytest

from app.api import assets
from app.core.config import settings
from app.services import preview_store

ROWS = {"success": True, "data": [{"a": 1}], "columns": ["a"], "row_count": 1, "column_count": 1, "source": "x"}


@pytest.fixture(autouse=True)
def _data_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "data_dir", tmp_path)


def test_saved_rows_come_back_per_sample_size():
    preview_store.save("p", "raw/orders", 100, ROWS)
    got = preview_store.load("p", "raw/orders", 100)
    assert got["data"] == [{"a": 1}] and got["saved_at"]
    assert preview_store.load("p", "raw/orders", 500) is None
    assert preview_store.load("other", "raw/orders", 100) is None


def test_failures_big_samples_and_big_rows_are_not_saved(monkeypatch):
    preview_store.save("p", "k", 100, {"success": False, "error": "no"})
    preview_store.save("p", "k", 5000, ROWS)
    assert preview_store.load("p", "k", 100) is None and preview_store.load("p", "k", 5000) is None
    preview_store.save("p", "k", 100, ROWS)
    monkeypatch.setattr(preview_store, "MAX_BYTES", 10)
    preview_store.save("p", "k", 100, ROWS)
    assert preview_store.load("p", "k", 100) is None, "an older copy must not outlive rows too big to save"


def test_a_damaged_copy_is_ignored():
    preview_store.save("p", "k", 100, ROWS)
    preview_store._path("p", "k", 100).write_text("{not json", encoding="utf-8")
    assert preview_store.load("p", "k", 100) is None


def test_forgetting_a_project_leaves_the_others():
    preview_store.save("p", "k", 100, ROWS)
    preview_store.save("q", "k", 100, ROWS)
    preview_store.forget_project("p")
    assert preview_store.load("p", "k", 100) is None and preview_store.load("q", "k", 100)


def test_asking_for_saved_rows_runs_nothing(monkeypatch):
    monkeypatch.setattr(assets.project_service, "get_project", lambda *_: pytest.fail("must not open the project"))
    empty = asyncio.run(assets.preview_asset_data("p", "k", saved=True))
    assert empty.success is False
    preview_store.save("p", "k", 100, ROWS)
    got = asyncio.run(assets.preview_asset_data("p", "k", saved=True))
    assert got.success and got.data == [{"a": 1}] and got.saved_at
