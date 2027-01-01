"""A new instance of a component from Eric's component library must get a
defs.yaml. These types were missing from _generate_component_yaml_files'
type map, so the Add data wizard's save reported success while writing
nothing (reproduced in the desktop app with the CSV source)."""

import json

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


def _install_fake_library(project_dir, schemas: dict[str, dict]):
    """A dagster_community_components package in the project's venv: the class registry plus each schema.json."""
    pkg = project_dir / ".venv" / "Lib" / "site-packages" / "dagster_community_components"
    paths = {}
    for class_name, props in schemas.items():
        comp_dir = pkg / "assets" / "transforms" / class_name.lower()
        comp_dir.mkdir(parents=True)
        (comp_dir / "schema.json").write_text(json.dumps({"type": "object", "properties": props}))
        paths[class_name] = f"assets/transforms/{class_name.lower()}/component.py"
    (pkg / "__init__.py").write_text("_CLASS_PATHS = " + json.dumps(paths, indent=1) + "\n")


def test_library_component_keeps_description_its_schema_accepts(service, tmp_path):
    """The "Clean up a spreadsheet" starter's contacts_raw had a description in the project but none in defs.yaml,
    so it never reached the Dagster UI or catalog."""
    project_dir = tmp_path / "my_proj"
    defs_dir = project_dir / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    _install_fake_library(project_dir, {
        "PandasPipelineComponent": {"asset_name": {"type": "string"}, "description": {"type": "string"}},
        "NoDescriptionComponent": {"asset_name": {"type": "string"}},
    })
    project = Project(
        id="proj1",
        name="My Proj",
        directory_name="my_proj",
        components=[
            ComponentInstance(
                id="contacts_raw",
                component_type="dagster_community_components.PandasPipelineComponent",
                label="contacts_raw",
                attributes={"asset_name": "contacts_raw", "description": "A contact list exactly as exported.",
                            "label": "x", "deps": ["upstream"]},
            ),
            ComponentInstance(
                id="other",
                component_type="dagster_community_components.NoDescriptionComponent",
                label="other",
                attributes={"asset_name": "other", "description": "Not a field of this component."},
            ),
        ],
    )

    service._generate_component_yaml_files(project)

    kept = yaml.safe_load((defs_dir / "contacts_raw" / "defs.yaml").read_text())
    assert kept["attributes"] == {"asset_name": "contacts_raw", "description": "A contact list exactly as exported."}
    dropped = yaml.safe_load((defs_dir / "other" / "defs.yaml").read_text())
    assert dropped["attributes"] == {"asset_name": "other"}


def test_library_component_keeps_deps_its_schema_declares(service, tmp_path):
    """warehouse_pipeline reads a table, so `deps` is how it waits on the asset writing that table: when a library
    component's schema declares `deps`, the list must reach defs.yaml (polars_pipeline's doesn't, so it's dropped)."""
    project_dir = tmp_path / "my_proj"
    defs_dir = project_dir / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    _install_fake_library(project_dir, {
        "WarehousePipelineComponent": {"asset_name": {"type": "string"}, "deps": {"type": "array"}},
    })
    project = Project(
        id="proj1", name="My Proj", directory_name="my_proj",
        components=[ComponentInstance(
            id="top_customers",
            component_type="dagster_community_components.WarehousePipelineComponent",
            label="top_customers",
            attributes={"asset_name": "top_customers", "deps": ["active_customers"]},
        )],
    )

    service._generate_component_yaml_files(project)

    written = yaml.safe_load((defs_dir / "top_customers" / "defs.yaml").read_text())
    assert written["attributes"] == {"asset_name": "top_customers", "deps": ["active_customers"]}


def test_an_agent_with_tools_keeps_what_it_waits_for(service, tmp_path):
    """It looks things up in a knowledge base through a tool, so `deps` is how it runs after that knowledge base."""
    project_dir = tmp_path / "my_proj"
    defs_dir = project_dir / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    _install_fake_library(project_dir, {
        "OpenAIAgentComponent": {"asset_name": {"type": "string"}, "deps": {"type": "array"}, "mcp_servers": {"type": "array"}},
    })
    tools = [{"server_resource_key": "docs_lookup"}]
    agents = {"with_tools": {"mcp_servers": tools, "deps": ["docs"]}, "without": {"mcp_servers": [], "deps": ["docs"]}}
    service._generate_component_yaml_files(Project(id="proj1", name="My Proj", directory_name="my_proj", components=[
        ComponentInstance(id=k, component_type="dagster_community_components.OpenAIAgentComponent", label=k, attributes={"asset_name": k, **v})
        for k, v in agents.items()]))
    written = {k: yaml.safe_load((defs_dir / k / "defs.yaml").read_text(encoding="utf-8"))["attributes"] for k in agents}
    assert written["with_tools"] == {"asset_name": "with_tools", "mcp_servers": tools, "deps": ["docs"]}
    assert "deps" not in written["without"]


def test_reading_a_project_and_saving_it_again_leaves_its_paths_as_they_were(service, tmp_path):
    """Reading fills in {{ project_root }} and keeps the original next to it. Written back, that stopped the whole
    project from loading."""
    project_dir = tmp_path / "my_proj"
    defs_dir = project_dir / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    here = str(project_dir.resolve())
    said = "{{ project_root }}/kb"

    def saved(**attributes):
        kind = "dagster_community_components.KnowledgeSearchServerComponent"
        project = Project(id="proj1", name="My Proj", directory_name="my_proj", components=[
            ComponentInstance(id="look", component_type=kind, label="look", attributes=attributes)])
        service._generate_component_yaml_files(project)
        return yaml.safe_load((defs_dir / "look" / "defs.yaml").read_text())["attributes"]

    assert saved(path=f"{here}/kb", path_display=said) == {"path": said}
    assert saved(path="/elsewhere/kb", path_display=said) == {"path": "/elsewhere/kb"}
    assert saved(path="kb", sign_display="yes") == {"path": "kb", "sign_display": "yes"}


@pytest.mark.parametrize("kind", ["ObjectStoreCopyAssetComponent", "GeminiImageGenerationComponent",
                                  "VeoVideoGenerationComponent", "GeminiMusicGenerationComponent"])
def test_a_step_that_works_with_files_keeps_what_it_waits_for(service, tmp_path, kind):
    """Without it, a step that uploads or moves files could run before the ones that make or read them."""
    project_dir = tmp_path / "my_proj"
    defs_dir = project_dir / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    _install_fake_library(project_dir, {kind: {"asset_name": {"type": "string"}, "deps": {"type": "array"}}})
    service._generate_component_yaml_files(Project(id="proj1", name="My Proj", directory_name="my_proj", components=[
        ComponentInstance(id="moved", component_type=f"dagster_community_components.{kind}", label="moved",
                          attributes={"asset_name": "moved", "deps": ["made"]})]))
    written = yaml.safe_load((defs_dir / "moved" / "defs.yaml").read_text(encoding="utf-8"))
    assert written["attributes"] == {"asset_name": "moved", "deps": ["made"]}


def test_a_save_leaves_what_was_edited_outside_designer_in_the_other_steps(service, tmp_path, monkeypatch):
    """Every save wrote every step from the project's own list, and so put back what an editor or a git pull had changed."""
    from app.models.project import ProjectUpdate
    for name in ("_update_project_dependencies", "_install_project_dependencies", "_generate_definitions_with_asset_customizations"):
        monkeypatch.setattr(service, name, lambda project: None)
    defs_dir = tmp_path / "my_proj" / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    make = lambda i, model: ComponentInstance(id=i, component_type="dagster_community_components.LLMTransformComponent", label=i, attributes={"asset_name": i, "model": model, "more": {"a": [1]}})
    project = Project(id="proj1", name="My Proj", directory_name="my_proj", components=[make("one", "old"), make("two", "old")])
    service._save_project(project)
    service._generate_component_yaml_files(project)
    one, two = (defs_dir / i / "defs.yaml" for i in ("one", "two"))
    by_hand = "# mine\n" + one.read_text(encoding="utf-8").replace("old", "by hand")
    one.write_text(by_hand, encoding="utf-8")

    service.update_project("proj1", ProjectUpdate(components=[make("one", "old"), make("two", "new")]))
    assert one.read_text(encoding="utf-8") == by_hand
    assert yaml.safe_load(two.read_text(encoding="utf-8"))["attributes"]["model"] == "new"

    # Changed inside its settings, on the very object the project gave: still a change.
    live = service.get_project("proj1")
    live.components[1].attributes["more"]["a"].append(2)
    service.update_project("proj1", ProjectUpdate(components=live.components))
    assert yaml.safe_load(two.read_text(encoding="utf-8"))["attributes"]["more"] == {"a": [1, 2]}

    # A step whose file is gone gets it back; one that is changed in Designer is written.
    two.unlink()
    service.update_project("proj1", ProjectUpdate(components=[make("one", "in designer"), live.components[1]]))
    assert two.exists() and yaml.safe_load(one.read_text(encoding="utf-8"))["attributes"]["model"] == "in designer"


def test_a_save_only_touches_the_partitions_that_were_changed(service, tmp_path, monkeypatch):
    from app.models.graph import GraphNode, PipelineGraph
    from app.models.project import ProjectUpdate
    for name in ("_update_project_dependencies", "_install_project_dependencies", "_generate_definitions_with_asset_customizations"):
        monkeypatch.setattr(service, name, lambda project: None)
    defs_dir = tmp_path / "my_proj" / "src" / "my_proj" / "defs"
    defs_dir.mkdir(parents=True)
    step = lambda i: ComponentInstance(id=i, component_type="dagster_community_components.LLMTransformComponent", label=i, attributes={"asset_name": i})
    node = lambda i, p=None: GraphNode(id=i, type="asset", position={"x": 0, "y": 0}, data={"asset_key": i, "partition_config": p}, node_kind="asset")
    daily = {"enabled": True, "partition_type": "daily", "start_date": "2026-01-01"}
    service._save_project(Project(id="proj1", name="My Proj", directory_name="my_proj", components=[step("one"), step("two")], graph=PipelineGraph(nodes=[node("one"), node("two")], edges=[])))
    text = "# été\ntype: dagster_community_components.LLMTransformComponent\ntemplate_vars_module: .template_vars\nattributes:\n  asset_name: one\n"
    for i in ("one", "two"):
        (defs_dir / i).mkdir()
        (defs_dir / i / "defs.yaml").write_text(text.replace("one", i), encoding="utf-8")
    mine = defs_dir / "one" / "template_vars.py"
    mine.write_text("# my own\n", encoding="utf-8")

    for update in ({"graph": PipelineGraph(nodes=[node("one"), node("two", daily)], edges=[])},
                   {"components": [step("one"), step("two")], "graph": PipelineGraph(nodes=[node("one"), node("two", {**daily, "partition_type": "weekly"})], edges=[])}):
        service.update_project("proj1", ProjectUpdate(**update))
        assert (defs_dir / "one" / "defs.yaml").read_text(encoding="utf-8") == text and mine.read_text(encoding="utf-8") == "# my own\n"
        kind = update["graph"].nodes[1].data["partition_config"]["partition_type"]
        assert kind in (defs_dir / "two" / "template_vars.py").read_text(encoding="utf-8").lower()
    service.update_project("proj1", ProjectUpdate(graph=PipelineGraph(nodes=[node("one"), node("two")], edges=[])))
    assert not (defs_dir / "two" / "template_vars.py").exists() and mine.exists()


def test_a_save_keeps_what_changed_in_the_file_since_designer_read_it(service, tmp_path):
    defs_dir = tmp_path / "my_proj" / "src" / "my_proj" / "defs"
    (defs_dir / "orders").mkdir(parents=True)
    kind = "dagster_community_components.DataframeFromSqlComponent"
    was = ComponentInstance(id="orders", component_type=kind, label="orders", attributes={"asset_name": "orders", "query": "old"})
    now = was.model_copy(update={"attributes": {**was.attributes, "parse_dates": ["day"]}})
    path = defs_dir / "orders" / "defs.yaml"
    path.write_text(yaml.safe_dump({"type": kind, "attributes": {"asset_name": "orders", "query": "from git"}, "requirements": {"env": ["X"]}}))
    project = Project(id="proj1", name="My Proj", directory_name="my_proj", components=[now])
    service._keep_what_is_newer_in_the_files(project, project.components, {"orders": was.model_dump(mode="json")})
    service._generate_component_yaml_files(project)
    assert yaml.safe_load(path.read_text()) == {
        "type": kind, "attributes": {"asset_name": "orders", "query": "from git", "parse_dates": ["day"]}, "requirements": {"env": ["X"]}}
    assert project.components[0].attributes["query"] == "from git", "Designer's own list says the same"


def test_dbt_folders_designer_doesnt_know_stay(service, tmp_path):
    """Somebody adds a dbt component by hand, or has two on the same dbt project: neither folder is Designer's to delete."""
    defs_dir = tmp_path / "my_proj" / "src" / "my_proj" / "defs"
    text = 'type: dagster_dbt.DbtProjectComponent\nattributes:\n  project: "{{ project_root }}/shop"\n'
    names = {"shop_dbt", "daily", "weekly"}
    for name in names:
        (defs_dir / name).mkdir(parents=True)
        (defs_dir / name / "defs.yaml").write_text(text, encoding="utf-8")
    two = [ComponentInstance(id=i, component_type="dagster_dbt.DbtProjectComponent", label=i, attributes={"project": "{{ project_root }}/shop"})
           for i in ("daily", "weekly")]
    service._generate_component_yaml_files(Project(id="proj1", name="My Proj", directory_name="my_proj", components=two))
    assert {d.name for d in defs_dir.iterdir() if (d / "defs.yaml").read_text(encoding="utf-8") == text} == names
