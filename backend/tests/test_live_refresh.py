"""Live refresh (services/project_watcher.py, services/disk_sync.py) and opening a folder from the OS (services/open_folder.py)."""

import asyncio
import json
import subprocess
import time
from pathlib import Path

import pytest

from app.models.component import ComponentInstance
from app.models.project import Project
from app.services import disk_sync, project_watcher
from app.services.open_folder import resolve_folder
from app.services.project_service import ProjectService


# ---------------------------------------------------------------- what counts as noise

def _ignored(path: str, dbt_dirs=()) -> bool:
    return project_watcher.is_ignored(tuple(path.split("/")), lambda parts: "/".join(parts) in dbt_dirs)


@pytest.mark.parametrize("path", [
    ".venv/lib/python3.12/site-packages/x.py",
    ".git/index",
    "node_modules/a/b.js",
    "src/proj/__pycache__/defs.cpython-312.pyc",
    "src/proj/x.pyc",
    "src/proj/.defs.py.swp",
    "src/proj/defs.py~",
    ".DS_Store",
    "proj.egg-info/PKG-INFO",
    ".venv",
])
def test_noise_is_ignored(path):
    assert _ignored(path)


@pytest.mark.parametrize("path", [
    "src/proj/defs/orders/defs.yaml",
    "src/proj/definitions.py",
    "pyproject.toml",
    "dbt_project/models/orders.sql",
    "src/proj/target/defs.py",  # a package that happens to be called target, outside any dbt project
])
def test_real_edits_are_reported(path):
    assert not _ignored(path)


def test_dbt_output_is_ignored_only_inside_a_dbt_project():
    assert _ignored("dbt_project/target/manifest.json", dbt_dirs={"dbt_project"})
    assert _ignored("dbt_project/logs/dbt.log", dbt_dirs={"dbt_project"})
    assert _ignored("dbt_project/dbt_packages/x/y.sql", dbt_dirs={"dbt_project"})
    assert not _ignored("dbt_project/models/orders.sql", dbt_dirs={"dbt_project"})
    assert not _ignored("src/proj/target/defs.py", dbt_dirs={"dbt_project"})


# ---------------------------------------------------------------- Designer's own writes

def test_requests_naming_a_project_mark_it_quiet_until_shortly_after():
    pid = "0f8fad5b-d9cb-469f-a165-70867728950e"
    assert project_watcher.project_ids_in(f"/api/v1/files/write/{pid.upper()}/src/x.py") == {pid}
    assert project_watcher.project_ids_in("/api/v1/projects/resolve-folder") == set()

    assert not project_watcher.is_quiet(pid, now=0)
    project_watcher.mark_busy({pid})
    assert project_watcher.is_quiet(pid, now=1e9), "busy for as long as the request runs"
    project_watcher.mark_done({pid}, now=100.0)
    assert project_watcher.is_quiet(pid, now=100.0 + project_watcher.QUIET_SECONDS - 0.1)
    assert not project_watcher.is_quiet(pid, now=100.0 + project_watcher.QUIET_SECONDS + 0.1)


def test_overlapping_requests_keep_the_project_busy_until_the_last_ends():
    pid = "1f8fad5b-d9cb-469f-a165-70867728950e"
    project_watcher.mark_busy({pid})
    project_watcher.mark_busy({pid})
    project_watcher.mark_done({pid}, now=0.0)
    assert project_watcher.is_quiet(pid, now=1e9)
    project_watcher.mark_done({pid}, now=0.0)
    assert not project_watcher.is_quiet(pid, now=1e9)


def test_batches_are_project_relative_and_deduplicated(tmp_path):
    class C:  # stands in for watchfiles.Change
        def __init__(self, name):
            self.name = name

    root = tmp_path.resolve()
    batch = project_watcher.describe(
        {(C("added"), str(root / "src" / "p" / "a.py")), (C("modified"), str(root / "src" / "p" / "a.py")), (C("deleted"), str(root / "b.yaml"))},
        root,
    )
    assert {c["path"] for c in batch} == {"src/p/a.py", "b.yaml"}
    assert [c["path"] for c in batch] == sorted(c["path"] for c in batch)


@pytest.mark.asyncio
async def test_watcher_reports_an_outside_edit_and_skips_noise(tmp_path):
    root = tmp_path / "proj"
    (root / "src" / "proj" / "defs").mkdir(parents=True)
    (root / ".venv").mkdir()
    pid = "2f8fad5b-d9cb-469f-a165-70867728950e"

    async def never_disconnected():
        return False

    paths = set()

    async def until_the_edit():
        # A Mac may first tell about the folders made just before the watching began.
        async for batch in project_watcher.watch_project(pid, root, never_disconnected):
            paths.update(c["path"] for c in batch or [])
            if "src/proj/defs/edited.py" in paths:
                return

    task = asyncio.create_task(until_the_edit())
    await asyncio.sleep(0.5)  # let the watcher start
    (root / ".venv" / "noise.py").write_text("x = 1")
    (root / "src" / "proj" / "defs" / "edited.py").write_text("x = 2")
    await asyncio.wait_for(task, timeout=20)
    assert not any(p.startswith(".venv") for p in paths)


@pytest.mark.asyncio
async def test_news_arrives_while_dagster_keeps_writing_its_own_files(tmp_path):
    root = tmp_path / "proj"
    (root / ".venv").mkdir(parents=True)

    async def never_disconnected():
        return False

    async def noise():
        for i in range(1000):
            (root / ".venv" / "noise.txt").write_text(str(i))
            await asyncio.sleep(0.02)

    async def first_batch():
        async for batch in project_watcher.watch_project("busy-one", root, never_disconnected):
            if batch:
                return batch

    writing, task = asyncio.create_task(noise()), asyncio.create_task(first_batch())
    try:
        await asyncio.sleep(1)
        project_watcher.show_agent("busy-one", state="trying", name="helper")
        batch = await asyncio.wait_for(task, timeout=3)
    finally:
        writing.cancel()
        task.cancel()
    assert batch[0]["state"] == "trying"


# ---------------------------------------------------------------- syncing the component list

def test_change_batches_name_components_by_folder():
    touched, deleted = disk_sync.component_ids_in([
        {"kind": "modified", "path": "src/proj/defs/orders/defs.yaml"},
        {"kind": "added", "path": "proj/defs/new_one/defs.yaml"},
        {"kind": "deleted", "path": "src/proj/defs/gone/defs.yaml"},
        {"kind": "deleted", "path": "src/proj/defs/gone_dir"},
        {"kind": "modified", "path": "src/proj/definitions.py"},
        {"kind": "deleted", "path": "src/proj/defs/orders/notes.md"},
    ])
    assert touched == {"orders", "new_one"}
    assert deleted == {"gone", "gone_dir"}


@pytest.fixture()
def service(tmp_path, monkeypatch):
    svc = ProjectService()
    monkeypatch.setattr(svc, "projects_dir", tmp_path)
    return svc


def _write_component(defs_dir: Path, cid: str, body: str):
    (defs_dir / cid).mkdir(parents=True, exist_ok=True)
    (defs_dir / cid / "defs.yaml").write_text(body)


def _project(service, tmp_path, components):
    project = Project(id="3f8fad5b-d9cb-469f-a165-70867728950e", name="P", directory_name="proj", is_imported=True, components=components)
    defs_dir = tmp_path / "proj" / "src" / "proj" / "defs"
    defs_dir.mkdir(parents=True)
    service._save_project(project)
    return project, defs_dir


def test_sync_adds_updates_and_removes_only_the_named_components(service, tmp_path):
    keep = ComponentInstance(id="untouched", component_type="pkg.Keep", label="My label", attributes={"a": 1})
    edited = ComponentInstance(id="orders", component_type="pkg.Orders", label="Orders (renamed in Designer)", attributes={"table": "old"})
    gone = ComponentInstance(id="gone", component_type="pkg.Gone", label="Gone", attributes={})
    project, defs_dir = _project(service, tmp_path, [keep, edited, gone])
    _write_component(defs_dir, "untouched", "type: pkg.Keep\nattributes:\n  a: 999\n")  # changed on disk but not in the batch
    _write_component(defs_dir, "orders", "type: pkg.Orders\nattributes:\n  table: new\n")
    _write_component(defs_dir, "fresh", "type: pkg.Fresh\nattributes:\n  x: 1\n")

    _, summary = disk_sync.sync_components(service, project.id, [
        {"kind": "modified", "path": "src/proj/defs/orders/defs.yaml"},
        {"kind": "added", "path": "src/proj/defs/fresh/defs.yaml"},
        {"kind": "deleted", "path": "src/proj/defs/gone/defs.yaml"},
    ])
    assert summary == {"added": ["fresh"], "updated": ["orders"], "removed": ["gone"]}

    saved = {c.id: c for c in service.get_project(project.id).components}
    assert set(saved) == {"untouched", "orders", "fresh"}
    assert saved["orders"].attributes == {"table": "new"}
    assert saved["orders"].label == "Orders (renamed in Designer)", "what Designer keeps about a component survives"
    assert saved["untouched"].attributes == {"a": 1}, "components the batch doesn't name are not re-read"


def test_sync_leaves_components_written_in_another_shape_alone(service, tmp_path):
    native = ComponentInstance(id="sched", component_type="schedule", label="Nightly", attributes={"cron_schedule": "0 0 * * *"})
    project, defs_dir = _project(service, tmp_path, [native])
    _write_component(defs_dir, "sched", "type: schedule\nparams:\n  cron_schedule: '0 1 * * *'\n")
    _, summary = disk_sync.sync_components(service, project.id, [{"kind": "modified", "path": "src/proj/defs/sched/defs.yaml"}])
    assert summary == {"added": [], "updated": [], "removed": []}
    assert service.get_project(project.id).components[0].attributes == {"cron_schedule": "0 0 * * *"}


def test_a_deleted_file_that_is_back_is_not_removed(service, tmp_path):
    comp = ComponentInstance(id="orders", component_type="pkg.Orders", label="Orders", attributes={})
    project, defs_dir = _project(service, tmp_path, [comp])
    _write_component(defs_dir, "orders", "type: pkg.Orders\nattributes: {}\n")  # an editor's delete-then-rewrite save
    _, summary = disk_sync.sync_components(service, project.id, [{"kind": "deleted", "path": "src/proj/defs/orders/defs.yaml"}])
    assert summary["removed"] == []


def test_what_was_added_while_the_project_was_closed_is_found_on_opening(service, tmp_path):
    known = ComponentInstance(id="orders", component_type="pkg.Orders", label="Orders", attributes={})
    project, defs_dir = _project(service, tmp_path, [known])
    _write_component(defs_dir, "orders", "type: pkg.Orders\nattributes: {}\n")
    assert disk_sync.missed(service, project) == []
    _write_component(defs_dir, "calendar", "type: pkg.Server\nattributes:\n  url: x\n")
    _write_component(defs_dir, "half_written", "attributes: [")
    missed = disk_sync.missed(service, project)
    assert missed == [{"kind": "added", "path": "src/proj/defs/calendar/defs.yaml"}]
    project, summary = disk_sync.sync_components(service, project.id, missed)
    assert summary["added"] == ["calendar"] and disk_sync.missed(service, project) == []


def test_what_was_edited_or_deleted_while_the_project_was_closed_is_found_too(service, tmp_path):
    root = "{{ project_root }}"
    comps = [ComponentInstance(id=i, component_type="pkg.T", label=i, attributes=a) for i, a in
             (("orders", {"query": "old"}), ("same_path", {"file_path": f"{root}/data/x.csv"}), ("gone", {}))]
    project, defs_dir = _project(service, tmp_path, comps)
    assert disk_sync.missed(service, project) == [], "no files at all: its folder may not be there right now"
    _write_component(defs_dir, "orders", "type: pkg.T\nattributes:\n  query: new\n")
    _write_component(defs_dir, "same_path", f"type: pkg.T\nattributes:\n  file_path: '{root}/data/x.csv'\n")
    changed = {"kind": "modified", "path": "src/proj/defs/orders/defs.yaml"}
    assert disk_sync.missed(service, project) == [changed], "a step may never have had a file"
    git = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *a], cwd=tmp_path / "proj", check=True, capture_output=True)
    git("init")
    _write_component(defs_dir, "gone", "type: pkg.T\nattributes: {}\n")
    git("add", "."), git("commit", "-m", "a"), git("rm", "-r", "src/proj/defs/gone"), git("commit", "-m", "b")
    missed = disk_sync.missed(service, project)
    assert missed == [{"kind": "modified", "path": "src/proj/defs/orders/defs.yaml"}, {"kind": "deleted", "path": "src/proj/defs/gone/defs.yaml"}]
    project, summary = disk_sync.sync_components(service, project.id, missed)
    assert summary == {"added": [], "updated": ["orders"], "removed": ["gone"]} and disk_sync.missed(service, project) == []


def test_what_only_designer_keeps_is_no_change_and_stays(service, tmp_path):
    listed = {"query": "x", "description": "All orders", "deps": ["a"], "translation": {"key_prefix": "p"}}
    comp = ComponentInstance(id="orders", component_type="pkg.T", label="orders", attributes=listed)
    project, defs_dir = _project(service, tmp_path, [comp])
    _write_component(defs_dir, "orders", "type: pkg.T\nattributes:\n  query: x\n  translation:\n    key_prefix: p\n")
    assert disk_sync.missed(service, project) == []
    _write_component(defs_dir, "orders", "type: pkg.T\nattributes:\n  query: y\n")
    project, _ = disk_sync.sync_components(service, project.id, disk_sync.missed(service, project))
    assert project.components[0].attributes == {"query": "y", "description": "All orders", "deps": ["a"]}
    from app.services.saved_paths import keep_newer
    assert keep_newer({**listed, "query": "z"}, listed, {"query": "x"}, tmp_path)["deps"] == ["a"]


def test_a_save_keeps_what_changed_in_the_file_since_the_form_opened(tmp_path):
    from app.services.saved_paths import keep_newer
    root = str(tmp_path.resolve())
    opened = {"query": "old", "limit": 5, "note": "a", "file_path": f"{root}/a.csv", "file_path_display": "{{ project_root }}/a.csv", "empty": None}
    in_file = {"query": "from git", "limit": 9, "file_path": "{{ project_root }}/a.csv", "fresh": True}
    sent = {**opened, "limit": 7}
    assert keep_newer(sent, opened, in_file, tmp_path) == {"query": "from git", "limit": 7, "file_path": "{{ project_root }}/a.csv", "fresh": True, "empty": None}
    assert keep_newer({"query": "mine"}, {"query": "old", "note": "a"}, {"query": "from git", "note": "a"}, tmp_path) == {"query": "mine"}, "cleared in the form"


# ---------------------------------------------------------------- which project a folder is

def _meta(projects_dir: Path, pid: str, name: str, directory_name: str, **extra):
    (projects_dir / directory_name).mkdir(parents=True, exist_ok=True)
    (projects_dir / f"{pid}.json").write_text(json.dumps({"id": pid, "name": name, "directory_name": directory_name, **extra}))


def test_a_project_folder_or_a_folder_inside_it_is_that_project(tmp_path):
    projects = tmp_path / "projects"
    _meta(projects, "p1", "Sales", "project_p1_sales")
    (projects / "project_p1_sales" / "src" / "sales").mkdir(parents=True)
    assert resolve_folder(projects, str(projects / "project_p1_sales"))["project_id"] == "p1"
    got = resolve_folder(projects, str(projects / "project_p1_sales" / "src" / "sales"))
    assert (got["status"], got["project_id"], got["name"]) == ("existing", "p1", "Sales")


def test_a_folder_imported_earlier_opens_its_copy(tmp_path):
    projects = tmp_path / "projects"
    source = tmp_path / "work" / "sales"
    source.mkdir(parents=True)
    (source / "pyproject.toml").write_text("[project]\nname='sales'\n")
    _meta(projects, "p2", "sales", "project_p2_sales", imported_from=str(source.resolve()))
    got = resolve_folder(projects, str(source))
    assert (got["status"], got["project_id"]) == ("imported", "p2")


def test_an_unknown_dagster_project_is_importable_and_anything_else_is_refused(tmp_path):
    projects = tmp_path / "projects"
    projects.mkdir()
    dagster = tmp_path / "new_proj"
    dagster.mkdir()
    (dagster / "pyproject.toml").write_text("[project]\nname='new'\n")
    assert resolve_folder(projects, str(dagster))["status"] == "importable"

    plain = tmp_path / "photos"
    plain.mkdir()
    with pytest.raises(ValueError, match="isn't a Dagster project"):
        resolve_folder(projects, str(plain))
    with pytest.raises(ValueError, match="doesn't exist"):
        resolve_folder(projects, str(tmp_path / "nope"))
    with pytest.raises(ValueError, match="absolute"):
        resolve_folder(projects, "relative/path")


def test_dagster_plus_projects_have_no_folder(tmp_path):
    projects = tmp_path / "projects"
    _meta(projects, "p3", "Cloud", "project_p3_cloud", is_dagster_plus=True)
    (projects / "project_p3_cloud" / "pyproject.toml").write_text("")
    assert resolve_folder(projects, str(projects / "project_p3_cloud"))["status"] == "importable"


def test_an_installs_thousands_of_files_are_sorted_out_without_asking_the_disk(tmp_path, monkeypatch):
    from pathlib import Path
    from app.services.project_watcher import _Filter
    root = tmp_path.resolve()
    keep = _Filter(root)

    def asked(self, *a, **k):
        raise AssertionError("asked the disk")
    monkeypatch.setattr(Path, "resolve", asked)
    assert not keep(1, str(root / ".venv" / "Lib" / "site-packages" / "x.py"))
    assert keep(1, str(root / "src" / "defs" / "a" / "defs.yaml"))
    assert keep.relative_parts(str(root / "src" / "a.py")) == ("src", "a.py")


def test_adding_a_step_counts_as_designers_own_change():
    """Those requests name the project in their body, so each one was reported as a change made outside Designer."""
    from app.main import _DesignerWritesMiddleware
    pid = "0f0e0d0c-1111-4222-8333-444455556666"
    seen = {}

    async def handler(scope, receive, send):
        await receive()
        seen["during"] = project_watcher.is_quiet(pid)

    async def receive():
        return {"type": "http.request", "body": json.dumps({"config": {}, "project_id": pid}).encode(), "more_body": False}

    def call(path):
        asyncio.run(_DesignerWritesMiddleware(handler)({"type": "http", "method": "POST", "path": path}, receive, None))

    call("/api/v1/genie/plan")  # an AI chat can run for minutes: changes made meanwhile are still worth showing
    assert seen["during"] is False
    call("/api/v1/templates/configure/rag_pipeline")
    assert seen["during"] is True
    assert project_watcher.is_quiet(pid, now=time.monotonic() + 60) is False
