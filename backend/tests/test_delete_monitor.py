"""A check that is taken away is no longer counted on the map or in the catalog."""
import asyncio
from types import SimpleNamespace as N

from app.api import projects as api


def test_a_removed_check_leaves_the_project_too(tmp_path, monkeypatch):
    monitors = tmp_path / "src" / "shop" / "defs" / "monitors"
    for name in ("rows", "rows_schedule", "rows_by_day"):
        (monitors / name).mkdir(parents=True)
    at = lambda name: {"name": name, "source": f"src/shop/defs/monitors/{name}/defs.yaml:4"}
    node = N(data={"asset_key": "orders", "checks": [at("rows"), at("rows_by_day"), {"name": "columns", "source": None}]})
    project, saved = N(directory_name="shop", is_dagster_plus=False, graph=N(nodes=[node]), components=[]), []
    service = api.project_service
    monkeypatch.setattr(service, "get_project", lambda _: project)
    monkeypatch.setattr(service, "_get_project_dir", lambda _: tmp_path)
    monkeypatch.setattr(service, "get_project_root_module", lambda _: "shop")
    monkeypatch.setattr(service, "_save_project", saved.append)
    assert asyncio.run(api.delete_monitor("p", api.DeleteMonitorRequest(kind="enhanced_check", monitor_id="rows"))).success
    assert [c["name"] for c in node.data["checks"]] == ["rows_by_day", "columns"] and saved == [project]
    assert [p.name for p in monitors.iterdir()] == ["rows_by_day"]
