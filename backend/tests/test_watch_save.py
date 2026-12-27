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
    assert out == {"tables": 1, "checks": ["shop/s/orders:enough_rows"], "job": "watch_shop_schedule_job"}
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
