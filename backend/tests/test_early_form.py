"""A new project's first form opens from what the library publishes, not after a minute of installing."""
import asyncio
from types import SimpleNamespace

import pytest

from app.api import components, templates_registry as tr
from app.services import early_form
from app.services import project_service as ps

FILE = "dagster_community_components.FileIngestionComponent"
SAID = {"description": "Read a file.", "x-dagster-io": {"outputs": {"type": "dataframe"}}, "attributes": {
    "asset_name": {"type": "string", "label": "Name", "required": True},
    "format": {"type": "string", "enum": ["csv", "excel"], "default": "csv", "required": False}}}


@pytest.fixture
def new_project(monkeypatch):
    entries = [SimpleNamespace(id="file_ingestion", component_type=FILE, schema_url="u"), SimpleNamespace(id="old", component_type=None, schema_url="u")]
    monkeypatch.setattr(tr, "get_manifest", lambda: _give(SimpleNamespace(components=entries)))
    monkeypatch.setattr(early_form, "_published", {"u": SAID})
    monkeypatch.setattr(ps.project_service, "get_project", lambda *_: SimpleNamespace(id="new", component_install_mode="as_package"))

    async def waited(_):
        raise TimeoutError
    monkeypatch.setattr(ps.project_service, "wait_until_installed", waited)
    lock = asyncio.Lock()
    monkeypatch.setitem(ps._dependency_locks, "new", lock)
    return lock


async def _give(value):
    return value


def _install(lock, **more):
    async def go():
        async with lock:
            return await tr.install_component_via_cli(more.pop("id", "file_ingestion"), tr.InstallComponentRequest(project_id="new", **more))
    return asyncio.run(go())


def test_the_form_does_not_wait(new_project):
    said = _install(new_project, template_only=True, packages_later=True)
    assert (said["component_type"], said["packages_pending"]) == (FILE, True)


@pytest.mark.parametrize("more", [{"template_only": True}, {"attributes": {"a": 1}}, {"id": "old", "template_only": True, "packages_later": True}])
def test_everything_else_waits(new_project, more):
    with pytest.raises(TimeoutError):
        _install(new_project, **more)


def test_its_settings_are_what_the_library_says(new_project):
    async def go():
        async with new_project:
            return await components.get_component(FILE, "new")
    form = asyncio.run(go())
    assert list(form.schema["properties"]) == ["asset_name", "format"] and form.schema["required"] == ["asset_name"]
    assert form.schema["properties"]["format"]["enum"] == ["csv", "excel"] and form.schema["x-dagster-io"]["outputs"]["type"] == "dataframe"


def test_unknown_types_have_no_early_form(new_project):
    assert asyncio.run(early_form.form_of("my_project.components.Mine")) is None
    assert asyncio.run(early_form.form_of("dagster_community_components.Nope")) is None


@pytest.mark.parametrize("busy, latest, early", [(True, "2.0", True), (True, "2.1", False), (False, "2.0", False)])
def test_the_published_form_also_stands_in_while_the_newest_library_is_read(new_project, monkeypatch, tmp_path, busy, latest, early):
    from app.services import component_schema_store, library_forms, library_versions
    monkeypatch.setattr(ps.project_service, "_get_project_dir", lambda *_: tmp_path)
    monkeypatch.setattr(components, "_stored_schema_path", lambda *_: None)
    monkeypatch.setattr(library_forms, "being_made", lambda *_: busy)
    monkeypatch.setattr(library_forms, "load", lambda *_: None)
    monkeypatch.setattr(library_versions, "installed_version", lambda *_: "2.0")
    monkeypatch.setattr(tr, "_latest_library_release", lambda *_: _give(latest))

    async def slow(*_):
        return "worked out"
    monkeypatch.setattr(components, "_get_component_schema_via_dg", slow)
    form = asyncio.run(components.get_component(FILE, "new"))
    assert (form != "worked out") is early
