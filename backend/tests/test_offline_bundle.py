"""The desktop app's offline bundle: catalog snapshot from the bundled library wheel, uv switched to the wheelhouse while the
package index is unreachable (and back), and projects created offline narrowed to the bundled Python (and restored)."""

import json
import os
import zipfile

import httpx
import pytest

from app.core import offline_bundle as ob

RAW = "https://raw.githubusercontent.com/eric-thomas-dagster/dagster-component-templates/main"
MANIFEST = {
    "version": "1.0.0",
    "repository": "https://github.com/eric-thomas-dagster/dagster-component-templates",
    "last_updated": "2026-12-16",
    "components": [{
        "id": "ab_controls", "name": "ABControls", "category": "analytics", "description": "A/B sample size",
        "version": "1.0.0", "author": "Eric Thomas", "path": "assets/analytics/ab_controls",
        "component_type": "dagster_community_components.ABControlsComponent",
        "readme_url": f"{RAW}/assets/analytics/ab_controls/README.md",
        "component_url": f"{RAW}/assets/analytics/ab_controls/component.py",
        "schema_url": f"{RAW}/assets/analytics/ab_controls/schema.json",
        "example_url": f"{RAW}/assets/analytics/ab_controls/example.yaml",
    }],
}


@pytest.fixture
def bundle(tmp_path, monkeypatch):
    """A minimal offline bundle: bundle.json, a python stand-in and a wheelhouse holding a fake library wheel."""
    d = tmp_path / "offline"
    (d / "wheelhouse").mkdir(parents=True)
    (d / "python").mkdir()
    (d / "python" / "python.exe").write_text("")
    whl = "dagster_community_components-0.10.249-py3-none-any.whl"
    with zipfile.ZipFile(d / "wheelhouse" / whl, "w") as z:
        z.writestr("dagster_community_components/manifest.json", json.dumps(MANIFEST))
        z.writestr("dagster_community_components/assets/analytics/ab_controls/schema.json",
                   json.dumps({"component_type": "dagster_community_components.ABControlsComponent", "attributes": {}}))
        z.writestr("dagster_community_components/assets/analytics/ab_controls/README.md", "# AB controls")
    (d / "bundle.json").write_text(json.dumps({
        "python_exe": "python/python.exe", "python": "3.12.14", "library_version": "0.10.249", "library_wheel": whl,
        "create_dagster_version": "1.13.34", "catalog_last_updated": "2026-12-16", "catalog_components": 1,
        "built_at": "2026-12-18T00:00:00Z",
    }))
    monkeypatch.setenv("DESIGNER_OFFLINE_BUNDLE", str(d))
    monkeypatch.setattr(ob, "_network", {"online": None, "checked_at": 0.0})
    monkeypatch.setattr(ob, "_offline_env", {})
    monkeypatch.setattr(ob, "_saved_env", {})
    monkeypatch.setattr(ob, "_catalog_source", {"source": None, "at": 0.0})
    monkeypatch.setattr(ob.Path, "home", lambda: tmp_path / "home")
    for var in ("UV_OFFLINE", "UV_NO_INDEX", "UV_FIND_LINKS", "UV_PYTHON", "UV_PYTHON_PREFERENCE"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("PATH", os.environ.get("PATH", ""))  # restored after the test
    ob._wheel_zip.cache_clear()
    ob._snapshot_manifest_cached.cache_clear()
    yield d
    ob._wheel_zip.cache_clear()
    ob._snapshot_manifest_cached.cache_clear()


def test_no_bundle_means_no_ops(tmp_path, monkeypatch):
    monkeypatch.setenv("DESIGNER_OFFLINE_BUNDLE", str(tmp_path / "missing"))
    assert ob.bundle_dir() is None
    assert ob.snapshot_manifest() is None
    assert ob.snapshot_file(f"{RAW}/assets/analytics/ab_controls/schema.json") is None
    assert ob.refresh_network_mode() is False
    assert ob.catalog_status()["bundled"] is None


def test_snapshot_comes_from_the_library_wheel(bundle):
    assert ob.snapshot_manifest()["components"][0]["id"] == "ab_controls"
    assert ob.snapshot_json(MANIFEST["components"][0]["schema_url"])["component_type"].endswith("ABControlsComponent")
    # Any ref in the URL maps to the same file; non-catalog URLs and missing files give None.
    assert ob.snapshot_file(f"{RAW.replace('/main', '/v1.2')}/assets/analytics/ab_controls/README.md") == b"# AB controls"
    assert ob.snapshot_file("https://example.com/schema.json") is None
    assert ob.snapshot_file(f"{RAW}/assets/analytics/nope/schema.json") is None


def test_offline_points_uv_at_the_wheelhouse_and_online_restores(bundle, monkeypatch):
    monkeypatch.setenv("UV_PYTHON", "3.13")  # the person's own setting
    path_before = os.environ["PATH"]
    monkeypatch.setattr(ob, "_probe_index", lambda: False)
    assert ob.refresh_network_mode() is True
    assert os.environ["UV_OFFLINE"] == "1" and os.environ["UV_NO_INDEX"] == "1"
    assert os.environ["UV_FIND_LINKS"] == str(bundle / "wheelhouse")
    assert os.environ["PATH"].split(os.pathsep)[0] == str(bundle / "python")
    assert os.environ["UV_PYTHON_PREFERENCE"] == "system"
    assert os.environ["UV_PYTHON"] == "3.13"  # never touched: it would retarget `uv pip install`
    assert ob.catalog_status()["offline"] is True
    # The library CLI gets a manifest it can use without fetching.
    cache = ob.Path.home() / ".cache" / "dagster-community-components" / "manifest.json"
    assert json.loads(cache.read_text())["components"][0]["id"] == "ab_controls"

    monkeypatch.setattr(ob, "_probe_index", lambda: True)
    assert ob.refresh_network_mode(max_age=0) is False
    for var in ("UV_OFFLINE", "UV_NO_INDEX", "UV_FIND_LINKS", "UV_PYTHON_PREFERENCE"):
        assert var not in os.environ
    assert os.environ["PATH"] == path_before
    assert ob.catalog_status()["offline"] is False


def test_requires_python_is_narrowed_offline_and_restored(bundle, tmp_path):
    project = tmp_path / "proj"
    project.mkdir()
    original = '[project]\nname = "p"\nrequires-python = ">=3.11,<3.15"\nversion = "0.1.0"\n'
    (project / "pyproject.toml").write_text(original)
    assert ob.narrow_requires_python(project) is True
    text = (project / "pyproject.toml").read_text()
    assert 'requires-python = ">=3.12,<3.13"' in text
    assert ob.narrow_requires_python(project) is False  # once
    import toml
    assert toml.loads(text)["project"]["requires-python"] == ">=3.12,<3.13"
    assert ob.restore_requires_python(project) is True
    assert (project / "pyproject.toml").read_text() == original
    assert ob.restore_requires_python(project) is False


def test_manifest_endpoint_falls_back_to_the_bundled_catalog(bundle, monkeypatch):
    import asyncio
    from app.api import templates_registry as tr

    async def unreachable(self, url, **kw):
        raise httpx.ConnectError("no network", request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx.AsyncClient, "get", unreachable)
    monkeypatch.setattr(tr, "_manifest_cache", None)
    manifest = asyncio.run(tr.get_manifest())
    assert [c.id for c in manifest.components] == ["ab_controls"]
    assert ob.catalog_status()["source"] == "bundled"
    details = asyncio.run(tr.get_component_details("ab_controls"))
    assert details["readme"] == "# AB controls" and details["schema"]["component_type"].endswith("ABControlsComponent")


def test_windows_exe_dir_copies_extensionless_uv(tmp_path):
    from app.core.uv_binary import _windows_exe_dir

    bundled = tmp_path / "bin"
    bundled.mkdir()
    (bundled / "uv").write_bytes(b"uv-binary")
    (bundled / "uvx").write_bytes(b"uvx-binary")
    out = _windows_exe_dir(bundled, cache_root=tmp_path / "cache")
    assert (out / "uv.exe").read_bytes() == b"uv-binary"
    assert (out / "uvx.exe").read_bytes() == b"uvx-binary"
    # Already .exe: used as is.
    (bundled / "uv.exe").write_bytes(b"x")
    assert _windows_exe_dir(bundled, cache_root=tmp_path / "cache") == bundled
