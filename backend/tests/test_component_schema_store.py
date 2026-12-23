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
