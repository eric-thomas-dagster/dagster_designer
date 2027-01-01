"""Running a whole project."""
import asyncio
import subprocess
from types import SimpleNamespace

from app.api import projects
from app.services import dagster_home_repair


def test_tables_made_elsewhere_are_left_out(monkeypatch, tmp_path):
    """Dagster refuses the whole run when one of the assets can't be made by the project."""
    node = lambda name, **data: SimpleNamespace(id=name, node_kind="asset", data={"asset_key": name, **data})  # noqa: E731
    project = SimpleNamespace(id="p", graph=SimpleNamespace(nodes=[node("raw", is_external=True), node("stores", is_executable=False), node("clean"), node("sums")], edges=[]), components=[])
    ran = []

    async def installed(project_id):
        pass

    def run(cmd, **_):
        ran.append(cmd)
        return SimpleNamespace(returncode=1, stdout="", stderr="")
    dg = projects.venv_bin_path(tmp_path / ".venv", "dg")
    dg.parent.mkdir(parents=True)
    dg.write_text("", encoding="utf-8")
    monkeypatch.setattr(projects.project_service, "get_project", lambda _: project)
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda _: tmp_path)
    monkeypatch.setattr(projects.project_service, "wait_until_installed", installed)
    monkeypatch.setattr(dagster_home_repair, "repair_alembic_heads", lambda _: None)
    monkeypatch.setattr(subprocess, "run", run)
    asyncio.run(projects.materialize_assets("p", projects.MaterializeRequest()))
    launched = next(c for c in ran if "--assets" in c)
    assert launched[launched.index("--assets") + 1] == "clean,sums"

    # The same for some of them, as when a group is run, and a plain answer when nothing is left.
    ran.clear()
    asyncio.run(projects.materialize_assets("p", projects.MaterializeRequest(asset_keys=["raw", "stores", "sums"], only_these=True)))
    launched = next(c for c in ran if "--assets" in c)
    assert launched[launched.index("--assets") + 1] == "sums"
    ran.clear()
    nothing = asyncio.run(projects.materialize_assets("p", projects.MaterializeRequest(asset_keys=["stores"])))
    assert not ran and not nothing.success and "made somewhere else" in nothing.message

    # "Run to here" is every step before it, which Dagster only reads from this spelling.
    ran.clear()
    asyncio.run(projects.materialize_assets("p", projects.MaterializeRequest(asset_keys=["+sums"])))
    launched = next(c for c in ran if "--assets" in c)
    assert launched[launched.index("--assets") + 1] == '+key:"sums"'
