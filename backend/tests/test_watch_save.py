"""Saving what to watch: the steps are changed together, or the project stays exactly as it was."""
import copy

import pytest
import yaml
from fastapi import HTTPException

from app.api import projects as projects_api
from app.api import watch as api
from app.models.project import ComponentInstance, Project
from app.services import connections, step_undo, watch
from app.services.project_service import project_service as service

ROWS = {"id": "enough_rows", "kind": "rows", "min_rows": 5, "on": True}


@pytest.fixture()
def saved_project(tmp_path, monkeypatch):
    monkeypatch.setattr(service, "projects_dir", tmp_path)
    monkeypatch.setattr(service, "_write_post_processing_defs_yaml", lambda project: None)

    def update(project_id, data):
        project = service.get_project(project_id)
        for field in data.model_fields_set:
            setattr(project, field, getattr(data, field))
        service._save_project(project)
        return service.get_project(project_id)
    monkeypatch.setattr(service, "update_project", update)

    async def nothing(*a, **k):
        pass
    monkeypatch.setattr(connections, "learn_default_keys", nothing)
    monkeypatch.setattr(projects_api, "refresh_project_assets", nothing)

    project = Project(id="p1", name="P", directory_name="p", is_imported=False)
    kinds = {part: f"dagster_community_components.{name}" for part, name in watch._CLASSES.items()}
    project.components = [ComponentInstance(id="shop", component_type="dagster_community_components.DuckDBResourceComponent", label="shop",
                                            attributes={"resource_key": "shop", "database": "x.duckdb"})]
    tables = [{"schema": "s", "name": n, "checks": [ROWS]} for n in ("orders", "refunds")]
    settings = watch.settings_for(project, "shop", "duckdb", copy.deepcopy(tables), "0 7 * * *", "UTC")
    names = watch.step_names("shop")
    project.components += [ComponentInstance(id=names[part], component_type=kinds[part], label=part, attributes=s) for part, s in settings.items()]
    project.components.append(ComponentInstance(id="tell", component_type="dagster_community_components.FailureAlertSensorComponent", label="tell",
                                                attributes={"sensor_name": "tell", "checks": list(settings[watch.SCHEDULE]["asset_check_keys"])}))
    for c in project.components:
        folder = tmp_path / "p" / "src" / "p" / "defs" / c.id
        folder.mkdir(parents=True)
        (folder / "defs.yaml").write_text(yaml.safe_dump({"type": c.component_type, "attributes": c.attributes}), encoding="utf-8")
    service._save_project(project)
    return tmp_path / "p"


def now(project_dir):
    return {c.id: c.attributes for c in service.get_project("p1").components}, step_undo.files_of(project_dir)


async def save(tables, **k):
    return await api.save("p1", api.SaveRequest(connection="shop", tables=tables, **k))


@pytest.mark.asyncio
async def test_a_table_less_changes_the_checks_the_time_and_the_message(saved_project):
    out = await save([{"schema": "s", "name": "orders", "checks": [{**ROWS, "min_rows": 9}]}], cron="0 9 * * 1")
    assert out == {"tables": 1, "checks": ["shop/s/orders:enough_rows"], "jobs": ["watch_shop_schedule_job"]}
    steps, _ = now(saved_project)
    assert [a["key"] for a in steps["watch_shop"]["assets"]] == ["shop/s/orders"]
    assert steps["watch_shop_checks"]["assets"]["shop/s/orders"]["row_count_check"][0]["min_rows"] == 9
    assert steps["watch_shop_schedule"]["cron_expression"] == "0 9 * * 1"
    assert steps["tell"]["checks"] == ["shop/s/orders:enough_rows"]
    for step, attributes in steps.items():
        assert yaml.safe_load((saved_project / "src/p/defs" / step / "defs.yaml").read_text(encoding="utf-8"))["attributes"] == attributes


@pytest.mark.asyncio
async def test_stop_watching_takes_its_steps_away_and_nothing_else(saved_project):
    await save([])
    steps, files = now(saved_project)
    assert list(steps) == ["shop"]
    assert not any("watch_shop" in f or "tell" in f for f in files)


@pytest.mark.asyncio
@pytest.mark.parametrize("tables", [[], [{"schema": "s", "name": "orders", "checks": [ROWS]}]])
async def test_everything_is_as_it_was_when_the_project_does_not_load(saved_project, monkeypatch, tables):
    before = now(saved_project)

    async def broken(*a, **k):
        raise RuntimeError("DagsterInvalidDefinitionError: no")
    monkeypatch.setattr(projects_api, "refresh_project_assets", broken)
    with pytest.raises(HTTPException) as e:
        await save(tables)
    assert "Nothing was changed" in e.value.detail
    assert now(saved_project) == before


@pytest.mark.asyncio
async def test_too_many_tables_and_unknown_connections_are_refused(saved_project):
    with pytest.raises(HTTPException, match="Pick up to 200"):
        await save([{"schema": "s", "name": str(i), "checks": []} for i in range(201)])
    with pytest.raises(HTTPException, match="isn't there any more"):
        await api.save("p1", api.SaveRequest(connection="nope", tables=[]))


@pytest.mark.asyncio
async def test_a_check_can_run_at_its_own_time_and_go_back_to_the_others(saved_project, monkeypatch):
    installed = []

    async def install(request):
        project = service.get_project("p1")
        for i in request.items:
            installed.append(i.instance_name)
            project.components.append(ComponentInstance(id=i.instance_name, component_type=f"dagster_community_components.{watch._CLASSES[i.component_id]}", label="x", attributes=i.attributes))
        service._save_project(project)
        return {"ok": True, "results": [{"ok": True} for _ in request.items]}
    from app.api import templates_registry
    monkeypatch.setattr(templates_registry, "install_components_batch", install)

    new = {"id": "amount_in_range", "kind": "added", "text": "amount is at least 0", "sql": "SELECT COUNT(*) FROM s.orders WHERE amount < 0", "on": True, "cron": "*/15 * * * *"}
    out = await api.add("p1", api.AddRequest(asset="shop/s/orders", checks=[new]))
    assert installed == ["watch_shop_schedule_xper15_x_x_x_x"]
    assert out["jobs"] == ["watch_shop_schedule_job", "watch_shop_schedule_xper15_x_x_x_x_job"]
    steps, _ = now(saved_project)
    assert steps["watch_shop_schedule"]["asset_check_keys"] == ["shop/s/orders:enough_rows", "shop/s/refunds:enough_rows"]
    assert steps[installed[0]]["asset_check_keys"] == ["shop/s/orders:amount_in_range"]
    assert "shop/s/orders:amount_in_range" in steps["tell"]["checks"]

    watched = watch.watched(service.get_project("p1"), "shop")
    kept = watched["tables"][0]["checks"][1] if watched["tables"][0]["checks"][1]["id"] == "amount_in_range" else watched["tables"][0]["checks"][0]
    assert (kept["text"], kept["cron"]) == ("amount is at least 0", "*/15 * * * *")
    kept.pop("cron")
    await save(watched["tables"])
    steps, _ = now(saved_project)
    assert installed[0] not in steps
    assert "shop/s/orders:amount_in_range" in steps["watch_shop_schedule"]["asset_check_keys"]
    assert steps["watch_shop_checks"]["assets"]["shop/s/orders"]["custom_sql_check"][0]["sql_query"].startswith("/* amount is at least 0 */ SELECT")

    await api.remove("p1", "shop/s/orders", "amount_in_range")
    assert "amount_in_range" not in str(now(saved_project)[0])


@pytest.mark.asyncio
async def test_suggested_checks_from_other_screens_join_the_tables_checks(saved_project, monkeypatch):
    async def ask(project, connection, what, inside=""):
        return "duckdb", [{"found": 0}] if what == "try" else [{"schema": "s", "name": "orders", "table": "s.orders", "columns": [{"name": "id", "family": "number"}], "times": {}}]
    monkeypatch.setattr(connections, "ask_to_watch", ask)
    request = projects_api.AddMonitorRequest(implementation="enhanced_check", name="few_blanks", target_asset_key="shop/s/orders", check_kind="null_ratio", column="id", max_null_ratio=0.05)
    await projects_api.add_monitor("p1", request)
    steps, files = now(saved_project)
    assert "shop/s/orders:few_blanks" in steps["watch_shop_schedule"]["asset_check_keys"]
    assert not any("monitors" in f for f in files)
    with pytest.raises(HTTPException, match="can't be used"):
        await projects_api.add_monitor("p1", request.model_copy(update={"check_kind": "distribution_drift", "params_json": {}}))
    with pytest.raises(HTTPException, match="no column with a date"):
        await projects_api.add_monitor("p1", request.model_copy(update={"check_kind": "row_count", "row_count_z_score": 3.0}))
    await projects_api.delete_monitor("p1", projects_api.DeleteMonitorRequest(kind="enhanced_check", monitor_id="shop/s/orders:few_blanks"))
    assert "few_blanks" not in str(now(saved_project)[0])
