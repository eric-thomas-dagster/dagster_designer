from app.core.config import settings
from app.models.component import ComponentSchema
from app.services import component_registry as cr


def test_discovery_runs_once_and_a_damaged_file_is_rebuilt(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    runs = []

    def discover(self):
        runs.append(1)
        self._components = {"a.B": ComponentSchema(name="B", module="a", type="a.B", schema={"properties": {}})}
        self._initialized = True

    monkeypatch.setattr(cr.ComponentRegistry, "_discover", discover)
    first = cr.ComponentRegistry().get_all_components()
    assert cr.ComponentRegistry().get_all_components() == first and len(runs) == 1
    next((tmp_path / "cache").glob("component_registry_*.json")).write_text("{oops", encoding="utf-8")
    assert cr.ComponentRegistry().get_all_components() == first and len(runs) == 2
