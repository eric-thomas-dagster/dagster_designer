import os
import tempfile

import pytest

# Before the app is imported: a data folder of the tests' own, so they never use the keys and choices saved on this computer.
os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="designer-tests-")


@pytest.fixture(autouse=True)
def _isolated_definitions_disk_cache(tmp_path, monkeypatch):
    """The saved-definitions cache must never carry a result from one test into another (or into a developer's real data dir)."""
    from app.core.config import settings

    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")


@pytest.fixture(autouse=True)
def _no_setting_is_too_new(monkeypatch):
    """Which version each setting came in with is read from GitHub. Tests about it bring their own."""
    from app.services import setting_versions

    monkeypatch.setattr(setting_versions, "_kept", {"at": float("inf"), "history": {}})


@pytest.fixture(autouse=True)
def _nothing_kept_of_dagster_plus():
    from app.services import dagster_plus_client

    dagster_plus_client._kept.clear()
    dagster_plus_client._asking.clear()


@pytest.fixture
def links(tmp_path_factory):
    """For tests that make links: Windows only lets administrators and developer mode do that."""
    place = tmp_path_factory.mktemp("links")
    try:
        (place / "a").symlink_to(place / "b")
    except OSError:
        pytest.skip("This computer doesn't let this user make links.")
