"""Adding an asset to a schedule or job that is already there, from the asset's own panel."""
import pytest
import yaml
from fastapi.testclient import TestClient

from app.main import app
from app.models.component import ComponentInstance
from app.models.project import Project
from app.services.project_service import project_service

LIBRARY = "dagster_community_components."


@pytest.fixture
def shop(tmp_path, monkeypatch):
    monkeypatch.setattr(project_service, "projects_dir", tmp_path)
    project = Project(id="p", name="Shop", directory_name="shop")
    client = TestClient(app)

    def step(id_, type_, **attributes):
        folder = tmp_path / "shop" / "src" / "shop" / "defs" / id_
        folder.mkdir(parents=True)
        (folder / "defs.yaml").write_text(yaml.dump({"type": type_, "attributes": attributes}), encoding="utf-8")
        project.components.append(ComponentInstance(id=id_, component_type=type_, label=id_, attributes=attributes))
        project_service._save_project(project)

    def call(what, category, name):
        return client.post(f"/api/v1/primitives/{what}-asset/p/{category}/{name}", json={"asset_key": "orders"})

    def settings(id_):
        saved = next(c.attributes for c in project_service.get_project("p").components if c.id == id_)
        assert yaml.safe_load((tmp_path / "shop" / "src" / "shop" / "defs" / id_ / "defs.yaml").read_text(encoding="utf-8"))["attributes"] == saved
        return saved
    return step, call, settings


@pytest.mark.parametrize("category, kind, name_field", [("schedule", "CronScheduleComponent", "schedule_name"), ("job", "AssetJobComponent", "job_name")])
def test_the_library_gets_the_field_it_knows(shop, category, kind, name_field):
    step, call, settings = shop
    before = {name_field: "nightly", "asset_keys": ["customers"], "description": "Größe"}
    step("n", LIBRARY + kind, **before)
    assert call("attach", category, "nightly").json()["updated"]
    assert settings("n") == {**before, "asset_keys": ["customers", "orders"]}  # asset_selection stops the project from loading
    assert not call("attach", category, "nightly").json()["updated"]
    assert call("detach", category, "nightly").json()["updated"]
    assert settings("n") == before


def test_undoing_leaves_no_empty_list(shop):
    step, call, settings = shop
    step("n", LIBRARY + "AssetJobComponent", job_name="checks", asset_check_keys=["orders:fresh"])
    call("attach", "job", "checks")
    assert settings("n")["asset_keys"] == ["orders"]
    call("detach", "job", "checks")
    assert "asset_keys" not in settings("n")


def test_designers_own_kind_keeps_its_field(shop):
    step, call, settings = shop
    step("n", "dagster_designer_components.JobComponent", job_name="nightly", asset_selection=["customers"])
    call("attach", "job", "nightly")
    assert settings("n")["asset_selection"] == ["customers", "orders"]


def test_a_schedule_that_runs_a_job_says_to_use_the_job(shop):
    step, call, settings = shop
    step("n", LIBRARY + "CronScheduleComponent", schedule_name="nightly", existing_job_name="load_all")
    r = call("attach", "schedule", "nightly")
    assert r.status_code == 400 and "runs the job 'load_all'" in r.json()["detail"]
    assert settings("n") == {"schedule_name": "nightly", "existing_job_name": "load_all"}
