"""Undo on the map: a step that was added goes again, its neighbours are joined up, and Redo brings back exactly what was there."""
import copy

import pytest

from app.api import projects as api
from app.models.graph import GraphEdge, GraphNode
from app.models.project import ComponentInstance, CustomLineageEdge, Project
from app.services import step_undo
from app.services.project_service import project_service as service


@pytest.fixture()
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(service, "projects_dir", tmp_path)
    monkeypatch.setattr(service, "_write_post_processing_defs_yaml", lambda project: None)
    monkeypatch.setattr(api, "_upstream_field_for", lambda *a: None)

    def build(attributes: dict[str, dict], lines=(), drawn=(), keys=None):
        defs = tmp_path / "p" / "src" / "p" / "defs"
        for k, a in attributes.items():
            (defs / k).mkdir(parents=True)
            (defs / k / "defs.yaml").write_text(f"type: x.Thing  # mine\nattributes: {a}\n", encoding="utf-8")
        project = Project(id="p1", name="P", directory_name="p", is_imported=False)
        project.components = [ComponentInstance(id=k, component_type="x.Thing", label=k, attributes=a) for k, a in attributes.items()]
        name = lambda k: (keys or {}).get(k, k)  # noqa: E731
        project.graph.nodes = [GraphNode(id=name(k), type="asset", data={"asset_key": name(k), "component_id": k}, position={"x": 0, "y": 0}, node_kind="asset")
                               for k in attributes]
        project.graph.edges = [GraphEdge(id=f"{a}_to_{b}", source=a, target=b) for a, b in [*lines, *drawn]]
        project.custom_lineage = [CustomLineageEdge(source=a, target=b) for a, b in drawn]
        service._save_project(project)
        return defs

    def update(project_id, data):
        project = service.get_project(project_id)
        for field in data.model_fields_set:
            setattr(project, field, getattr(data, field))
        service._save_project(project)
        return service.get_project(project_id)

    monkeypatch.setattr(service, "update_project", update)
    return build


def saved():
    p = service.get_project("p1")
    return ({c.id: c.attributes for c in p.components}, {(e.source, e.target) for e in p.custom_lineage},
            {n.id for n in p.graph.nodes}, {(e.source, e.target) for e in p.graph.edges})


@pytest.mark.asyncio
async def test_a_step_put_between_two_goes_and_comes_back(make):
    defs = make({"orders": {}, "clean": {"upstream_asset_key": "orders"}, "report": {"upstream_asset_key": "clean"}},
                lines=[("orders", "clean"), ("clean", "report")])
    before = saved()
    files = step_undo.files_of(defs.parent.parent.parent)
    out = await api.take_out_steps("p1", api.TakeOutStepsRequest(components=["clean"], after="orders", before="report"))
    components, _, nodes, _ = saved()
    assert components == {"orders": {}, "report": {"upstream_asset_key": "orders"}}
    assert nodes == {"orders", "report"} and not (defs / "clean").exists()

    await api.put_back_steps("p1", api.PutBackRequest(token=out.token))
    assert saved() == before
    assert step_undo.files_of(defs.parent.parent.parent) == files


@pytest.mark.asyncio
async def test_drawn_lines_go_by_the_steps_name_not_its_folder(make):
    make({"orders": {}, "comp-1": {}}, drawn=[("orders", "clean")], keys={"comp-1": "clean"})
    before = saved()
    out = await api.take_out_steps("p1", api.TakeOutStepsRequest(components=["comp-1"]))
    assert saved()[1] == set()
    await api.put_back_steps("p1", api.PutBackRequest(token=out.token))
    assert saved() == before


@pytest.mark.asyncio
async def test_an_edit_made_since_is_kept(make):
    defs = make({"orders": {}, "clean": {}, "report": {"upstream_asset_key": "clean"}}, lines=[("clean", "report")])
    out = await api.take_out_steps("p1", api.TakeOutStepsRequest(components=["clean"], after="orders", before="report"))
    project = service.get_project("p1")
    next(c for c in project.components if c.id == "report").attributes = {"upstream_asset_key": "orders", "title": "New"}
    service._save_project(project)
    (defs / "report" / "defs.yaml").write_text("edited", encoding="utf-8")
    await api.put_back_steps("p1", api.PutBackRequest(token=out.token))
    assert saved()[0]["report"] == {"upstream_asset_key": "orders", "title": "New"}
    assert (defs / "report" / "defs.yaml").read_text(encoding="utf-8") == "edited"
    assert (defs / "clean" / "defs.yaml").exists()


@pytest.mark.asyncio
async def test_nothing_to_take_out_or_put_back_says_so(make):
    make({"orders": {}})
    with pytest.raises(api.HTTPException) as gone:
        await api.take_out_steps("p1", api.TakeOutStepsRequest(components=["nope"]))
    assert gone.value.status_code == 404
    with pytest.raises(api.HTTPException):
        await api.put_back_steps("p1", api.PutBackRequest(token="nope"))


@pytest.mark.asyncio
async def test_a_slow_read_of_the_project_keeps_what_was_saved_meanwhile(make, monkeypatch):
    """Reading takes ~10 s: a step taken out, added or moved in the meantime must not be saved back as it was."""
    from app.models.graph import GraphEdge, GraphNode
    make({"orders": {}, "sorted": {}, "report": {}}, lines=[("orders", "sorted"), ("sorted", "report")])
    project = service.get_project("p1")
    read_nodes = [n.model_copy(deep=True) for n in project.graph.nodes]
    read_edges = [e.model_copy(deep=True) for e in project.graph.edges]
    now = service.get_project("p1")
    now.components = [c for c in now.components if c.id != "sorted"]
    late = GraphNode(id="late", type="asset", data={"asset_key": "late"}, position={"x": 9, "y": 9}, node_kind="asset")
    now.components.append(now.components[0].model_copy(update={"id": "late", "label": "late"}))
    now.graph.nodes = [n for n in now.graph.nodes if n.id != "sorted"] + [late]
    now.graph.edges = [GraphEdge(id="orders_to_late", source="orders", target="late")]
    next(n for n in now.graph.nodes if n.id == "orders").position = {"x": 50, "y": 60}
    service._save_project(now)

    stored, nodes, edges = api._with_newer_changes(project, read_nodes, read_edges)
    assert {c.id for c in stored.components} == {"orders", "report", "late"}
    assert {n.id for n in nodes} == {"orders", "report", "late"}
    assert {(e.source, e.target) for e in edges} == {("orders", "late")}
    assert next(n for n in nodes if n.id == "orders").position == {"x": 50, "y": 60}


@pytest.mark.asyncio
async def test_a_check_removed_during_a_slow_read_stays_removed(make):
    defs = make({"orders": {}})
    (defs / "monitors" / "kept").mkdir(parents=True)
    (defs / "monitors" / "kept" / "defs.yaml").write_text("type: x", encoding="utf-8")
    project = service.get_project("p1")
    at = defs.relative_to(service._get_project_dir(project)).as_posix()
    read = [n.model_copy(deep=True) for n in project.graph.nodes]
    read[0].data["checks"] = [{"name": "kept", "source": f"{at}/monitors/kept/defs.yaml:4"}, {"name": "gone", "source": f"{at}/monitors/gone/defs.yaml:4"}, {"name": "own", "source": "src/x/checks.py:9"}]
    _, nodes, _ = api._with_newer_changes(project, read, [])
    assert [c["name"] for c in nodes[0].data["checks"]] == ["kept", "own"]


@pytest.mark.asyncio
async def test_a_schedule_stops_naming_a_deleted_step_in_the_record_too(make):
    """The files are written again from the record, so a name left there came back and stopped the project from loading."""
    make({"orders": {}, "report": {"asset_name": "report"}, "daily": {"asset_keys": ["orders", "report"]}})
    out = await api.take_out_steps("p1", api.TakeOutStepsRequest(components=["report"]))
    assert saved()[0]["daily"] == {"asset_keys": ["orders"]}
    await api.put_back_steps("p1", api.PutBackRequest(token=out.token))
    assert saved()[0]["daily"] == {"asset_keys": ["orders", "report"]}


@pytest.mark.asyncio
async def test_an_agent_goes_with_what_sends_its_answer_and_its_schedule(make):
    """Any of these left behind would stop the whole project loading."""
    lib = "dagster_community_components."
    kinds = {"helper": "AgenticPipelineComponent", "helper_message": "AgentResultToDataFrameComponent", "helper_email": "SmtpSendAssetComponent", "helper_schedule": "CronScheduleComponent", "nightly": "CronScheduleComponent"}
    defs = make({
        "helper": {"asset_name_prefix": "helper", "steps": [{"id": "report", "op": "llm_call"}]},
        "helper_message": {"asset_name": "helper_message", "upstream_asset_key": "helper_report"},
        "helper_email": {"asset_name": "helper_email", "upstream_asset_key": "helper_message"},
        "helper_schedule": {"asset_keys": ["helper_report", "helper_message", "helper_email"]},
        "nightly": {"asset_keys": ["orders", "helper_report", "helper_email"]}, "orders": {}})
    project = service.get_project("p1")
    for c in project.components:
        if c.id in kinds:
            c.component_type = lib + kinds[c.id]
            f = defs / c.id / "defs.yaml"
            f.write_text(f.read_text().replace("x.Thing", c.component_type))
    service._save_project(project)
    before, files = copy.deepcopy(saved()[0]), step_undo.files_of(defs.parent.parent.parent)
    out = await api.take_out_steps("p1", api.TakeOutStepsRequest(components=["helper"]))
    assert saved()[0] == {"orders": {}, "nightly": {"asset_keys": ["orders"]}}
    assert sorted(d.name for d in defs.iterdir() if d.is_dir()) == ["nightly", "orders"] and "helper" not in (defs / "nightly" / "defs.yaml").read_text()
    await api.put_back_steps("p1", api.PutBackRequest(token=out.token))
    assert saved()[0] == before and step_undo.files_of(defs.parent.parent.parent) == files
