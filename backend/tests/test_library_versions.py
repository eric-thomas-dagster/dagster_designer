"""Library version awareness: installed vs latest, components the installed package lacks, per-release changes, and
graceful degradation when PyPI/GitHub can't be reached."""
import asyncio
import json
from pathlib import Path

import httpx
import pytest

from app.services import library_versions as lv
from app.services.component_type_resolver import _cache as registry_cache

MANIFEST = [
    {"id": "csv_ingest", "path": "ingestion/csv_ingest"},
    {"id": "new_thing", "path": "assets/ai/new_thing"},
    {"id": "fresh_off_main", "path": "assets/ai/fresh_off_main"},
]


def _project(tmp_path: Path, version: str = "0.10.240", ids=("csv_ingest",)) -> Path:
    sp = tmp_path / ".venv/lib/python3.12/site-packages"
    pkg = sp / "dagster_community_components"
    pkg.mkdir(parents=True)
    paths = {"csv_ingest": "ingestion/csv_ingest", "new_thing": "assets/ai/new_thing"}
    body = ",\n".join(f'    "{i.title()}Component": "{paths[i]}/component.py"' for i in ids)
    (pkg / "__init__.py").write_text("_CLASS_PATHS = {\n" + body + ",\n}\n")
    dist = sp / f"dagster_community_components-{version}.dist-info"
    dist.mkdir()
    (dist / "METADATA").write_text(f"Metadata-Version: 2.1\nName: dagster-community-components\nVersion: {version}\n\nbody\n")
    registry_cache.clear()
    return tmp_path


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    cache = tmp_path / "_cache"
    cache.mkdir()
    monkeypatch.setattr(lv, "_cache_dir", lambda: cache)
    lv._pypi_cache.clear()
    yield
    lv._pypi_cache.clear()


def _pypi_payload(versions):
    return {
        "info": {"version": versions[-1]},
        "releases": {v: [{"upload_time_iso_8601": f"2026-12-{i + 1:02d}T00:00:00Z", "yanked": False}] for i, v in enumerate(versions)},
    }


def _mock_network(monkeypatch, *, pypi=None, compares=None, fail=False):
    """Route httpx.AsyncClient to an in-memory transport. `compares` maps 'vA...vB' -> list of (path, status)."""
    calls = []

    def handler(request: httpx.Request):
        calls.append(str(request.url))
        if fail:
            raise httpx.ConnectError("offline")
        if request.url.host == "pypi.org":
            return httpx.Response(200, json=pypi)
        key = request.url.path.rsplit("/compare/", 1)[-1]
        if compares is None or key not in compares:
            return httpx.Response(404, json={"message": "Not Found"})
        return httpx.Response(200, json={"files": [{"filename": p, "status": s} for p, s in compares[key]]})

    real = httpx.AsyncClient
    monkeypatch.setattr(lv.httpx, "AsyncClient", lambda *a, **k: real(transport=httpx.MockTransport(handler)))
    return calls


def test_installed_version_reads_the_venv_then_falls_back_to_uv_lock(tmp_path):
    p = _project(tmp_path / "a", "0.10.231")
    assert lv.installed_version(p) == "0.10.231"
    q = tmp_path / "b"
    q.mkdir()
    (q / "uv.lock").write_text('[[package]]\nname = "dagster"\nversion = "1.9.0"\n\n[[package]]\nname = "dagster-community-components"\nversion = "0.10.200"\n')
    assert lv.installed_version(q) == "0.10.200"
    empty = tmp_path / "c"
    empty.mkdir()
    assert lv.installed_version(empty) is None


def test_components_touched_maps_files_to_catalog_ids():
    files = [
        {"path": "assets/ai/new_thing/component.py", "status": "added"},
        {"path": "assets/ai/new_thing/schema.json", "status": "added"},
        {"path": "ingestion/csv_ingest/schema.json", "status": "modified"},
        {"path": "README.md", "status": "modified"},
    ]
    assert lv.components_touched(files, MANIFEST) == (["new_thing"], ["csv_ingest"])


def test_status_reports_upgrade_needed_components_and_release_changes(tmp_path, monkeypatch):
    p = _project(tmp_path / "proj", "0.10.240")
    _mock_network(monkeypatch, pypi=_pypi_payload(["0.10.239", "0.10.240", "0.10.241", "0.10.242"]), compares={
        "v0.10.240...v0.10.241": [("assets/ai/new_thing/component.py", "added")],
        "v0.10.241...v0.10.242": [("ingestion/csv_ingest/component.py", "modified")],
    })
    s = asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    assert s["installed"] == "0.10.240" and s["latest"] == "0.10.242" and s["upgrade_available"]
    assert s["needs_upgrade"] == ["fresh_off_main", "new_thing"]
    # new_thing ships in 0.10.241; fresh_off_main is on main but in no release yet.
    assert s["added_in"] == {"new_thing": "0.10.241"}
    assert s["unreleased"] == ["fresh_off_main"]
    assert [(r["version"], r["added"], r["changed"]) for r in s["releases"]] == [
        ("0.10.242", [], ["csv_ingest"]),
        ("0.10.241", ["new_thing"], []),
    ]
    assert s["releases_complete"]


def test_compares_and_pypi_are_cached(tmp_path, monkeypatch):
    p = _project(tmp_path / "proj", "0.10.240")
    calls = _mock_network(monkeypatch, pypi=_pypi_payload(["0.10.240", "0.10.241"]), compares={
        "v0.10.240...v0.10.241": [("assets/ai/new_thing/component.py", "added")],
    })
    asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    n = len(calls)
    assert n == 2
    asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    assert len(calls) == n  # PyPI from memory, the compare from disk
    lv._pypi_cache.clear()
    _mock_network(monkeypatch, fail=True)
    s = asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    # Offline after a successful lookup: PyPI from the disk cache, compare from the disk cache.
    assert s["latest"] == "0.10.241" and s["added_in"] == {"new_thing": "0.10.241"}


def test_offline_with_no_cache_gives_no_badges_and_no_error(tmp_path, monkeypatch):
    p = _project(tmp_path / "proj", "0.10.240")
    _mock_network(monkeypatch, fail=True)
    s = asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    assert s["installed"] == "0.10.240"
    assert s["latest"] is None and s["offline"] and not s["upgrade_available"]
    assert s["releases"] == [] and s["unreleased"] is None
    # The installed package is still read locally, so the exact "this version lacks it" list survives.
    assert s["needs_upgrade"] == ["fresh_off_main", "new_thing"]


def test_missing_tag_leaves_release_info_incomplete(tmp_path, monkeypatch):
    p = _project(tmp_path / "proj", "0.10.240")
    _mock_network(monkeypatch, pypi=_pypi_payload(["0.10.240", "0.10.241"]), compares={})
    s = asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    assert s["upgrade_available"] and not s["releases_complete"]
    assert s["unreleased"] is None  # can't tell which are unreleased without the diff


def test_up_to_date_project_marks_missing_components_unreleased(tmp_path, monkeypatch):
    p = _project(tmp_path / "proj", "0.10.241", ids=("csv_ingest", "new_thing"))
    _mock_network(monkeypatch, pypi=_pypi_payload(["0.10.240", "0.10.241"]))
    s = asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    assert not s["upgrade_available"]
    assert s["needs_upgrade"] == ["fresh_off_main"] and s["unreleased"] == ["fresh_off_main"]


def test_many_releases_older_ones_are_combined(tmp_path, monkeypatch):
    versions = [f"0.10.{n}" for n in range(200, 220)]
    p = _project(tmp_path / "proj", "0.10.200")
    monkeypatch.setattr(lv, "MAX_RELEASE_DIFFS", 3)
    compares = {"v0.10.200...v0.10.216": [("assets/ai/new_thing/component.py", "added")]}
    for n in range(216, 219):
        compares[f"v0.10.{n}...v0.10.{n + 1}"] = []
    _mock_network(monkeypatch, pypi=_pypi_payload(versions), compares=compares)
    s = asyncio.run(lv.version_status(p, MANIFEST, with_releases=True))
    assert [r["version"] for r in s["releases"]] == ["0.10.219", "0.10.218", "0.10.217", "0.10.216"]
    combined = s["releases"][-1]
    assert combined["combined"] and combined["release_count"] == 16 and combined["added"] == ["new_thing"]


def test_upgrade_requirement_keeps_an_exact_pin_pinned():
    assert lv.upgrade_requirement("==0.10.120", "0.10.248")[0] == "dagster-community-components==0.10.248"
    assert lv.upgrade_requirement("<0.11", "0.10.248")[0] == "dagster-community-components>=0.10.248"
    assert lv.upgrade_requirement(None, "0.10.248")[0] == "dagster-community-components"
    assert lv.upgrade_requirement("==0.10.120", None)[0] == "dagster-community-components"


def test_a_release_from_minutes_ago_is_found_when_it_is_needed(tmp_path, monkeypatch):
    answer = _pypi_payload(["0.10.240"])
    calls = _mock_network(monkeypatch, pypi=answer)
    assert asyncio.run(lv.pypi_info("0.10.240"))["latest"] == "0.10.240"
    answer.update(_pypi_payload(["0.10.240", "0.10.241"]))
    calls.clear()
    assert asyncio.run(lv.pypi_info())["latest"] == "0.10.240" and not calls
    assert asyncio.run(lv.pypi_info("0.10.241"))["latest"] == "0.10.241" and len(calls) == 1
    asyncio.run(lv.pypi_info("0.10.241"))
    assert len(calls) == 1
