"""Dropping a step on the map: connecting it to its neighbours, and removing a drawn line for good."""
import pytest

from app.api import projects as api
from app.models.graph import GraphEdge, GraphNode
from app.models.project import ComponentInstance, CustomLineageEdge, Project
from app.services.project_service import project_service as service


@pytest.fixture()
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(service, "projects_dir", tmp_path)

    async def refresh(project, recalculate_layout=False):
        return project

    monkeypatch.setattr(api, "refresh_project_assets", refresh)
    # What a component's schema takes is another test's business.
    monkeypatch.setattr(api, "_upstream_field_for", lambda *a: None)

    def build(attributes: dict[str, dict], lines=(), drawn=()):
        (tmp_path / "p" / "src" / "p" / "defs").mkdir(parents=True)
        project = Project(id="p1", name="P", directory_name="p", is_imported=False)
        project.components = [ComponentInstance(id=k, component_type="x.Thing", label=k, attributes=a) for k, a in attributes.items()]
        project.graph.nodes = [GraphNode(id=k, type="asset", data={"asset_key": k}, position={"x": 0, "y": 0}, node_kind="asset") for k in attributes]
        project.graph.edges = [GraphEdge(id=f"{a}_to_{b}", source=a, target=b) for a, b in [*lines, *drawn]]
        project.custom_lineage = [CustomLineageEdge(source=a, target=b) for a, b in drawn]
        service._save_project(project)
        return project

    # Saving writes the component files and may install things; the saved project is what these tests look at.
    def update(project_id, data):
        project = service.get_project(project_id)
        for field, value in data.model_dump(exclude_unset=True).items():
            setattr(project, field, getattr(data, field) if value is not None else value)
        service._save_project(project)
        return service.get_project(project_id)

    monkeypatch.setattr(service, "update_project", update)
    return build


def lineage(project):
    return {(e.source, e.target) for e in project.custom_lineage}


def reads(project, step):
    return next(c for c in project.components if c.id == step).attributes


@pytest.mark.asyncio
async def test_between_two_steps_the_later_one_reads_the_new_one(make):
    make({"orders": {}, "clean": {"upstream_asset_key": "orders"}, "report": {"upstream_asset_key": "orders"}},
         lines=[("orders", "clean"), ("orders", "report")])
    after = await api.insert_step("p1", api.InsertStepRequest(step="clean", after="orders", before="report"))
    assert reads(after, "report") == {"upstream_asset_key": "clean"}
    assert reads(after, "clean") == {"upstream_asset_key": "orders"}
    assert lineage(after) == set()


@pytest.mark.asyncio
async def test_between_two_steps_joined_by_a_drawn_line(make):
    make({"orders": {}, "clean": {}, "report": {}}, drawn=[("orders", "report")])
    after = await api.insert_step("p1", api.InsertStepRequest(step="clean", after="orders", before="report"))
    assert lineage(after) == {("orders", "clean"), ("clean", "report")}


@pytest.mark.asyncio
async def test_only_the_one_input_moves_in_a_list(make):
    make({"a": {}, "b": {}, "new": {"upstream_asset_key": "a"}, "both": {"upstream_asset_keys": "a, b"}, "arr": {"upstream_asset_keys": ["a", "b"]}},
         lines=[("a", "new")])
    after = await api.insert_step("p1", api.InsertStepRequest(step="new", after="a", before="both"))
    assert reads(after, "both") == {"upstream_asset_keys": "new, b"}
    after = await api.insert_step("p1", api.InsertStepRequest(step="new", after="a", before="arr"))
    assert reads(after, "arr") == {"upstream_asset_keys": ["new", "b"]}


@pytest.mark.asyncio
async def test_everything_is_put_back_when_the_project_does_not_load(make, monkeypatch):
    make({"orders": {}, "clean": {}, "report": {"upstream_asset_key": "orders"}}, lines=[("orders", "report")])

    async def broken(project, recalculate_layout=False):
        raise RuntimeError("does not load")

    monkeypatch.setattr(api, "refresh_project_assets", broken)
    with pytest.raises(api.HTTPException) as e:
        await api.insert_step("p1", api.InsertStepRequest(step="clean", after="orders", before="report"))
    assert "does not load" in e.value.detail
    now = service.get_project("p1")
    assert reads(now, "report") == {"upstream_asset_key": "orders"}
    assert lineage(now) == set()


@pytest.mark.asyncio
async def test_removing_a_drawn_line_also_clears_what_connecting_filled_in(make):
    make({"orders": {}, "report": {"upstream_asset_key": "orders", "x": 1}}, drawn=[("orders", "report")])
    after = await api.remove_custom_lineage("p1", api.CustomLineageRequest(source="orders", target="report"))
    assert reads(after, "report") == {"x": 1}
    assert lineage(after) == set()


@pytest.mark.asyncio
async def test_an_input_set_in_the_form_is_left_alone(make):
    make({"orders": {}, "report": {"upstream_asset_key": "orders"}}, lines=[("orders", "report")])
    after = await api.remove_custom_lineage("p1", api.CustomLineageRequest(source="orders", target="report"))
    assert reads(after, "report") == {"upstream_asset_key": "orders"}


@pytest.mark.asyncio
async def test_a_loop_is_refused(make):
    make({"a": {}, "b": {}, "c": {}}, lines=[("a", "b")], drawn=[("b", "c")])
    with pytest.raises(api.HTTPException) as e:
        await api.add_custom_lineage("p1", api.CustomLineageRequest(source="c", target="a"))
    assert e.value.status_code == 400 and "loop" in e.value.detail
    assert lineage(service.get_project("p1")) == {("b", "c")}
