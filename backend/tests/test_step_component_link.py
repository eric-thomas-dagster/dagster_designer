"""A step in the graph knows which component made it, whichever way the OS writes paths."""
from types import SimpleNamespace

import pytest

from app.services.asset_introspection_service import asset_introspection_service as svc


@pytest.mark.parametrize("source", ["src/proj/defs/comp-1/defs.yaml:1", "src\\proj\\defs\\comp-1\\defs.yaml:1"])
def test_a_step_is_linked_to_its_component(monkeypatch, tmp_path, source):
    d = tmp_path / "src" / "proj" / "defs" / "comp-1"
    d.mkdir(parents=True)
    (d / "defs.yaml").write_text(
        "type: dagster_community_components.DataframeFromCsvComponent\nattributes:\n  asset_name: sales\n  file_path: s.csv\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(type(svc), "_get_project_dir", lambda self, p: tmp_path)
    project = SimpleNamespace(id="p", name="proj", directory_name="proj", root_module="proj", components=[], graph=None,
                              custom_lineage=[], is_imported=False)
    nodes, _ = svc._parse_assets_data(
        {"assets": [{"asset_key": "sales", "dependency_keys": [], "kinds": ["python"], "source": source}], "asset_checks": []},
        project,
    )
    data = nodes[0].data
    assert data["component_id"] == "comp-1"
    assert data["component_type"].endswith("DataframeFromCsvComponent")
    assert data["component_attributes"]["file_path"] == "s.csv"
    assert data["source"] == "src/proj/defs/comp-1/defs.yaml:1"
