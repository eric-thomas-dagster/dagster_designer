"""What a newcomer meets first: a starter's steps show before its packages are installed, a run isn't held up by a
partition lookup, and Dagster's own files don't look like someone editing the project."""
from types import SimpleNamespace

import pytest

from app.api.projects import _mentions_partitions
from app.services import project_watcher
from app.services.starter_templates_service import STARTERS, add_starter_files, steps_preview


def _components(defs_dir):
    import yaml
    out = []
    for f in sorted(defs_dir.glob("*/defs.yaml")):
        doc = yaml.safe_load(f.read_text(encoding="utf-8"))
        out.append(SimpleNamespace(id=f.parent.name, component_type=doc["type"], attributes=doc.get("attributes") or {}))
    return out


@pytest.mark.parametrize("starter_id", sorted(STARTERS))
def test_every_starter_shows_its_steps_at_once(tmp_path, starter_id):
    add_starter_files(tmp_path, starter_id, "UTC")
    nodes, edges = steps_preview(_components(tmp_path))
    assert nodes
    # Anything after the first column is connected to something.
    fed = {e.target for e in edges}
    assert {n.id for n in nodes if n.position["x"] > 100} == fed


def test_combine_files_lines_up_left_to_right(tmp_path):
    add_starter_files(tmp_path, "combine_files", "UTC")
    nodes, edges = steps_preview(_components(tmp_path))
    assert {(e.source, e.target) for e in edges} == {("orders", "orders_with_customers"), ("customers", "orders_with_customers")}
    x = {n.id: n.position["x"] for n in nodes}
    assert x["orders"] == x["customers"] < x["orders_with_customers"]


def test_partition_lookup_is_skipped_only_when_nothing_mentions_them(tmp_path):
    defs = tmp_path / "src" / "p" / "defs" / "a"
    defs.mkdir(parents=True)
    (defs / "defs.yaml").write_text("type: x.Y\nattributes: {asset_name: a}\n", encoding="utf-8")
    bundled = tmp_path / "src" / "p" / "dagster_designer_components"
    bundled.mkdir()
    (bundled / "python_asset.py").write_text("partitions_def = None", encoding="utf-8")
    assert not _mentions_partitions(tmp_path)
    (defs / "defs.yaml").write_text("type: x.Y\nattributes: {asset_name: a, partition_type: daily}\n", encoding="utf-8")
    assert _mentions_partitions(tmp_path)


def test_dagsters_own_files_are_not_outside_edits():
    no_dbt = lambda parts: False  # noqa: E731
    assert project_watcher.is_ignored((".designer_dagster_home", "history", "runs.db"), no_dbt)
    assert not project_watcher.is_ignored(("src", "p", "defs", "a", "defs.yaml"), no_dbt)


def test_early_boxes_have_the_same_shape_as_real_ones(tmp_path):
    """The canvas loops over these lists; a dict there took the whole page down."""
    add_starter_files(tmp_path, "combine_files", "UTC")
    for node in steps_preview(_components(tmp_path))[0]:
        for field in ("tags", "owners", "kinds", "checks", "jobs", "schedules", "sensors", "deps"):
            assert isinstance(node.data[field], list), field


def test_a_folder_with_read_only_git_files_can_be_deleted(tmp_path):
    """git marks its objects read-only; on Windows that made every project impossible to delete."""
    from app.services.project_service import _delete_folder
    obj = tmp_path / "proj" / ".git" / "objects" / "04" / "ce0d"
    obj.parent.mkdir(parents=True)
    obj.write_bytes(b"x")
    obj.chmod(0o444)
    _delete_folder(tmp_path / "proj")
    assert not (tmp_path / "proj").exists()


def test_the_sample_shows_its_steps_at_once():
    from app.services.sample_project_service import SAMPLE_ASSETS_PY, preview
    nodes, edges = preview()
    assert [n.position["x"] for n in nodes] == sorted({n.position["x"] for n in nodes})  # one after another
    assert len(edges) == 2
    assert all(f"def {n.id}(" in SAMPLE_ASSETS_PY for n in nodes)


def test_only_an_empty_project_skips_reading_its_definitions(tmp_path):
    from app.api.projects import _has_definitions
    assert _has_definitions(tmp_path, "p")  # no such folder: can't tell, so read it
    defs = tmp_path / "src" / "p" / "defs"
    defs.mkdir(parents=True)
    (defs / "__init__.py").write_text("", encoding="utf-8")
    assert not _has_definitions(tmp_path, "p")
    (defs / "a").mkdir()
    (defs / "a" / "defs.yaml").write_text("type: x.Y\n", encoding="utf-8")
    assert _has_definitions(tmp_path, "p")


def test_the_spare_environment_moves_into_a_new_project_once(tmp_path):
    from app.services import spare_env
    spare = tmp_path / spare_env.FOLDER / "ready"
    spare.mkdir(parents=True)
    (spare / "pyvenv.cfg").write_text("home = x\n", encoding="utf-8")
    one, two = tmp_path / "project_1", tmp_path / "project_2"
    one.mkdir(), two.mkdir()
    assert spare_env.take(tmp_path, one) and (one / ".venv" / "pyvenv.cfg").is_file()
    assert not spare_env.take(tmp_path, two) and not (two / ".venv").exists()


def test_a_project_keeps_the_environment_it_has(tmp_path):
    from app.services import spare_env
    spare = tmp_path / spare_env.FOLDER / "ready"
    spare.mkdir(parents=True)
    (spare / "pyvenv.cfg").write_text("home = x\n", encoding="utf-8")
    (tmp_path / "p" / ".venv").mkdir(parents=True)
    assert not spare_env.take(tmp_path, tmp_path / "p") and spare.exists()


def test_editable_install_is_recognised_only_for_this_folder(tmp_path):
    import json
    from app.services.project_service import _installed_editable
    p = tmp_path / "proj"
    info = p / ".venv" / "Lib" / "site-packages" / "my_proj-0.1.0.dist-info"
    info.mkdir(parents=True)
    (p / "pyproject.toml").write_text('[project]\nname = "my_proj"\n', encoding="utf-8")
    (info / "METADATA").write_text("Metadata-Version: 2.1\nName: my-proj\nVersion: 0.1.0\n", encoding="utf-8")
    assert not _installed_editable(p)
    (info / "direct_url.json").write_text(json.dumps({"url": p.as_uri(), "dir_info": {"editable": True}}), encoding="utf-8")
    assert _installed_editable(p)
    (info / "direct_url.json").write_text(json.dumps({"url": tmp_path.as_uri(), "dir_info": {"editable": True}}), encoding="utf-8")
    assert not _installed_editable(p)


def test_adding_a_step_waits_for_the_first_install():
    import asyncio
    from app.services import project_service as ps

    async def go():
        svc, order = ps.project_service, []
        lock = ps._dependency_locks["t-wait"] = asyncio.Lock()

        async def install():
            async with lock:
                await asyncio.sleep(0.05)
                order.append("installed")

        async def add():
            await asyncio.sleep(0.01)
            await svc.wait_until_installed("t-wait")
            order.append("added")

        try:
            await asyncio.gather(install(), add())
        finally:
            ps._dependency_locks.pop("t-wait")
        await svc.wait_until_installed("never-seen")  # an ordinary project: nothing to wait for
        return order

    assert asyncio.run(go()) == ["installed", "added"]
