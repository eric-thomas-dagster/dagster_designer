"""A step looked at or run while its new project is still installing waits, instead of saying dagster isn't installed."""
import asyncio

import pytest

from app.api import assets, projects
from app.services import project_service as ps


@pytest.mark.parametrize("ask", [
    lambda: assets.preview_asset_data("new", "orders", no_cache=True),
    lambda: assets.preview_pipeline_operations("new", assets.PipelineOpsPreviewRequest(operations=[], engine="warehouse")),
    lambda: projects.materialize_assets("new", projects.MaterializeRequest(asset_keys=["orders"])),
])
def test_it_waits_until_the_packages_are_there(monkeypatch, tmp_path, ask):
    class Installed(Exception):
        pass

    async def waited(project_id):
        raise Installed(project_id)
    monkeypatch.setattr(ps.project_service, "get_project", lambda *_: object())
    monkeypatch.setattr(ps.project_service, "_get_project_dir", lambda *_: tmp_path)
    monkeypatch.setattr(ps.project_service, "wait_until_installed", waited)
    with pytest.raises(Installed):
        asyncio.run(ask())
