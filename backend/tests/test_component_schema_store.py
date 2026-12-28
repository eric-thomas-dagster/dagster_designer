"""Settings schemas are kept between restarts, until the project's installed packages change."""
import pytest

from app.core.config import settings
from app.models.component import ComponentSchema
from app.services import component_schema_store as store

TYPE = "dagster_community_components.CsvComponent"


@pytest.fixture
def project_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    site = tmp_path / "proj" / ".venv" / "Lib" / "site-packages"
    (site / "dagster_community_components").mkdir(parents=True)
    (site / "dagster_community_components-1.0.dist-info").mkdir()
    return tmp_path / "proj"


def _component():
    return ComponentSchema(name="CsvComponent", type=TYPE, module="project", category="custom", description=None, icon="package",
                           schema={"properties": {"file_path": {"type": "string"}}})


def test_a_schema_comes_back_the_same(project_dir):
    store.save(store.path_for(project_dir, TYPE), _component())
    got = store.load(store.path_for(project_dir, TYPE))
    assert got.model_dump(by_alias=True) == _component().model_dump(by_alias=True)


def test_an_upgrade_starts_over(project_dir):
    store.save(store.path_for(project_dir, TYPE), _component())
    site = project_dir / ".venv" / "Lib" / "site-packages"
    (site / "dagster_community_components-1.0.dist-info").rename(site / "dagster_community_components-1.1.dist-info")
    assert store.load(store.path_for(project_dir, TYPE)) is None


def test_project_code_and_editable_packages_are_never_stored(project_dir):
    assert store.path_for(project_dir, "my_project.components.thing.Thing") is None
    store.save(None, _component())
    assert store.load(None) is None


def test_a_component_without_its_packages_is_never_remembered_as_having_no_settings(tmp_path):
    from app.models.component import ComponentSchema
    from app.services import component_schema_store as store
    at = tmp_path / "a.json"
    blank = {"title": "_MissingDepsAttributesModel", "type": "object", "properties": {}}
    store.save(at, ComponentSchema(name="C", type="x.C", module="project", category="custom", icon="package", schema=blank))
    assert at.exists() and store.load(at) is None


def test_its_form_comes_from_what_the_library_wrote_down(monkeypatch, tmp_path):
    import asyncio
    from types import SimpleNamespace
    from app.api import components
    from app.services import library_forms
    from app.services.project_service import project_service
    blank = {"schema": {"title": "_MissingDepsAttributesModel", "type": "object", "properties": {}}}
    (tmp_path / "dg").write_text("", encoding="utf-8")

    async def introspect(*a): return blank
    monkeypatch.setattr(project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(components, "venv_bin_path", lambda *a: tmp_path / "dg")
    monkeypatch.setattr(components, "_stored_schema_path", lambda *a: tmp_path / "kept.json")
    monkeypatch.setattr(components, "_introspect_component_class", introspect)
    monkeypatch.setattr(components, "_find_installed_schema_json", lambda *a: {"attributes": {"cron_expression": {"type": "string"}}})
    monkeypatch.setattr(library_forms, "load", lambda *a: blank)
    monkeypatch.setattr(library_forms, "start", lambda *a: None)
    monkeypatch.setattr(components, "_dg_component_schema_cache", {})
    found = asyncio.run(components._look_up_component_schema(SimpleNamespace(id="p", dagster_package_subdir=None), "lib.C"))
    assert list(found.schema_["properties"] if hasattr(found, "schema_") else found.model_dump(by_alias=True)["schema"]["properties"]) == ["cron_expression"]
    assert not (tmp_path / "kept.json").exists() and not components._dg_component_schema_cache
