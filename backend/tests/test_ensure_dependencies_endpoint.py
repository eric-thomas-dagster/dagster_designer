import asyncio
import time
from types import SimpleNamespace

from app.api import projects as P
from app.services import component_dependencies as cd


def test_post_returns_at_once_while_the_install_runs_in_the_background(monkeypatch, tmp_path):
    monkeypatch.setattr(P.project_service, "get_project", lambda pid: SimpleNamespace(id=pid, is_dagster_plus=False))
    monkeypatch.setattr(P.project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(cd, "used_components", lambda d: [("agentic_pipeline", {})])
    started = {}

    def slow_ensure(d, ids, configs):
        time.sleep(0.3)
        started["ids"] = ids
        return {"checked": sorted(ids), "installed": ["mcp>=1.0.0"], "failed": None}
    monkeypatch.setattr(cd, "ensure_dependencies", slow_ensure)
    P._dep_jobs.clear()

    async def go():
        t = time.time()
        first = await P.ensure_project_dependencies("p")
        quick = time.time() - t
        again = await P.ensure_project_dependencies("p")       # a second POST while running doesn't start another job
        assert (await P.ensure_project_dependencies_status("p"))["state"] == "running"
        await asyncio.sleep(0.6)
        return first, quick, again, await P.ensure_project_dependencies_status("p")

    first, quick, again, final = asyncio.run(go())
    assert first["state"] == "running" and quick < 0.1 and again["state"] == "running"
    assert final == {"state": "done", "result": {"checked": ["agentic_pipeline"], "installed": ["mcp>=1.0.0"], "failed": None}}


def test_a_crash_in_the_job_is_reported_not_left_running(monkeypatch, tmp_path):
    monkeypatch.setattr(P.project_service, "get_project", lambda pid: SimpleNamespace(id=pid, is_dagster_plus=False))
    monkeypatch.setattr(P.project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(cd, "used_components", lambda d: (_ for _ in ()).throw(RuntimeError("boom")))
    P._dep_jobs.clear()

    async def go():
        await P.ensure_project_dependencies("p")
        await asyncio.sleep(0.2)
        return await P.ensure_project_dependencies_status("p")
    out = asyncio.run(go())
    assert out["state"] == "done" and "boom" in out["result"]["failed"]


def test_a_step_saved_on_the_map_gets_its_packages_and_a_run_waits_for_them(monkeypatch, tmp_path):
    project = SimpleNamespace(id="p", is_dagster_plus=False)
    monkeypatch.setattr(P.project_service, "update_project", lambda pid, update: project)
    monkeypatch.setattr(P.project_service, "_get_project_dir", lambda p: tmp_path)
    steps = [("file_ingestion", {})]
    monkeypatch.setattr(cd, "used_components", lambda d: list(steps))
    seen = []

    def slow_ensure(d, ids, configs):
        time.sleep(0.2)
        seen.append(sorted(ids))
        return {"checked": sorted(ids), "installed": [], "failed": None}
    monkeypatch.setattr(cd, "ensure_dependencies", slow_ensure)
    P._dep_jobs.clear()

    async def go():
        await P.update_project("p", P.ProjectUpdate(description="only words"))
        assert P._dep_jobs == {}
        await P.update_project("p", P.ProjectUpdate(components=[]))
        await asyncio.sleep(0.05)
        steps.append(("dataframe_to_table", {}))  # another one, while the first is still being installed
        await P.update_project("p", P.ProjectUpdate(components=[]))
        await P._packages_ready("p")
        return P._dep_jobs["p"]["state"]
    assert asyncio.run(go()) == "done"
    assert seen == [["file_ingestion"], ["dataframe_to_table", "file_ingestion"]]
