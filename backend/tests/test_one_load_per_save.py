"""The page's check of a project doesn't load it while a save is under way: it waits and uses what the save read."""
import asyncio
from types import SimpleNamespace as NS

from app.api import primitives, templates_registry
from app.services import asset_introspection_service as intro
from app.services.project_service import project_service


def test_the_check_waits_for_a_save(tmp_path, monkeypatch):
    (tmp_path / "p").mkdir()
    dg = primitives.venv_bin_path(tmp_path / "p" / ".venv", "dg")
    dg.parent.mkdir(parents=True)
    dg.write_text("", encoding="utf-8")
    monkeypatch.setattr(primitives, "settings", NS(projects_dir=tmp_path))
    monkeypatch.setattr(project_service, "get_project", lambda _id: NS(id="p", directory_name="p", is_dagster_plus=False))
    happened = []

    async def load(project, folder):
        happened.append("load")
        return {"jobs": [{"name": "j"}]}
    monkeypatch.setattr(intro.asset_introspection_service, "_run_dg_list_defs_async", load)

    async def go():
        lock = asyncio.Lock()
        monkeypatch.setitem(templates_registry._install_endpoint_locks, "p", lock)
        await lock.acquire()
        check = asyncio.create_task(primitives.list_all_definitions("p"))
        await asyncio.sleep(0.1)
        assert happened == []
        happened.append("saved")
        lock.release()
        return await asyncio.wait_for(check, 5)

    for cache in (intro._assets_cache, primitives._definitions_cache):
        cache.pop("p", None)
    answer = asyncio.run(go())
    primitives._definitions_cache.pop("p", None)
    assert happened == ["saved", "load"]
    assert answer["jobs"] == [{"name": "j"}]
