"""A new instance of a component from Eric's component library must get a
defs.yaml. These types were missing from _generate_component_yaml_files'
type map, so the Add data wizard's save reported success while writing
nothing (reproduced in the desktop app with the CSV source)."""

import yaml
import pytest

from app.services.project_service import ProjectService
from app.models.project import Project
from app.models.component import ComponentInstance


@pytest.fixture()
def service(tmp_path, monkeypatch):
    svc = ProjectService()
    monkeypatch.setattr(svc, "projects_dir", tmp_path)
    # Neither step matters here, and both would touch the network or a venv.
    monkeypatch.setattr(svc, "_copy_component_classes_to_project", lambda project: None)
    import app.services.project_service as ps
    monkeypatch.setattr(ps.dependency_manager, "sync_project_dependencies", lambda *a, **k: (False, []))
    return svc


def test_library_component_instance_gets_defs_yaml(service, tmp_path):
    defs_dir = tmp_path / "my_proj" / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    project = Project(
        id="proj1",
        name="My Proj",
        directory_name="my_proj",
        components=[
            ComponentInstance(
                id="comp-1",
                component_type="dagster_community_components.DataframeFromCsvComponent",
                label="DataframeFromCsvComponent",
                attributes={"asset_name": "sales", "file_path": "C:/data/sales.csv", "label": "x"},
            )
        ],
    )

    service._generate_component_yaml_files(project)

    written = yaml.safe_load((defs_dir / "comp-1" / "defs.yaml").read_text())
    assert written == {
        "type": "dagster_community_components.DataframeFromCsvComponent",
        "attributes": {"asset_name": "sales", "file_path": "C:/data/sales.csv"},
    }
