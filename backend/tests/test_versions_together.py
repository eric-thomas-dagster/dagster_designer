"""Designer, the component library and a project each have their own version: what happens when those don't match."""
import asyncio
import json
from types import SimpleNamespace

import pytest
from tests.test_plus_change import HOME, Hub  # noqa: F401

from app.api import components, designer_version
from app.models.project import Project
from app.services import component_dependencies, genie_service, library_upgrade, library_versions, plus_change, setting_versions
from app.services.asset_introspection_service import asset_introspection_service
from app.services.project_service import project_service

MAKER = "type: dagster_community_components.MakerComponent\nattributes:\n  asset_name: orders\n"
STEP = "src/shop/defs/orders/defs.yaml"
HISTORY = {"maker": {"required": [], "settings": {"asset_name": None, "rows": None, "colour": "0.10.340", "shape": "0.10.350", "soon": "0.10.999"}},
           "newcomer": {"since": "0.10.345", "required": [], "settings": {"asset_name": None}}}
CATALOG = {"components": [{"id": "maker", "name": "Maker", "component_type": "dagster_community_components.MakerComponent"},
                          {"id": "newcomer", "name": "Newcomer", "component_type": "dagster_community_components.NewcomerComponent"}]}


def toml(line):
    return f'[project]\nname = "shop"\ndependencies = [ "dagster", "{line}" ]\n'


def lock(version):
    return f'[[package]]\nname = "dagster-community-components"\nversion = "{version}"\n'


@pytest.fixture
def known(monkeypatch):
    async def manifest():
        return CATALOG

    async def pypi(at_least=None):
        return {"latest": "0.10.354"}
    monkeypatch.setattr(setting_versions, "_kept", {"at": float("inf"), "history": HISTORY})
    monkeypatch.setattr(genie_service, "fetch_manifest", manifest)
    monkeypatch.setattr(library_versions, "pypi_info", pypi)


def sent(hub, files):
    answer = asyncio.run(plus_change.send(HOME, files, "Change orders", "why", gh=hub))
    return answer, hub.commits[0][2]


def test_a_newer_setting_brings_its_library_version_along(known):
    hub = Hub({"pyproject.toml": toml("dagster-community-components"), "uv.lock": lock("0.10.300"), STEP: MAKER})
    answer, files = sent(hub, {STEP: MAKER + "  colour: red\n  shape: round\n"})
    assert '"dagster-community-components>=0.10.350"' in files["pyproject.toml"]
    assert answer["library"] == "This also moves the project's component library to version 0.10.350 or newer, because shape of Maker needs it."


@pytest.mark.parametrize("line, locked, after", [
    ("dagster-community-components", "0.10.353", None),                            # what it runs is new enough
    ("dagster-community-components>=0.10.350", None, None),
    ("dagster-community-components==0.10.300", "0.10.300", ">=0.10.350"),          # a pin gives way, and the sentence says so
    ("dagster-community-components<0.10.345", "0.10.344", ">=0.10.350"),
    ("other-package", None, None),                                                 # the library comes from somewhere else
])
def test_only_an_older_library_is_raised(known, line, locked, after):
    hub = Hub({"pyproject.toml": toml(line), STEP: MAKER, **({"uv.lock": lock(locked)} if locked else {})})
    answer, files = sent(hub, {STEP: MAKER + "  shape: round\n"})
    assert (f"dagster-community-components{after}" in files["pyproject.toml"]) if after else "pyproject.toml" not in files
    assert bool(answer["library"]) is bool(after)


def test_what_a_step_already_has_and_what_is_as_old_as_the_library_ask_for_nothing(known):
    hub = Hub({"pyproject.toml": toml("dagster-community-components==0.10.300"), STEP: MAKER + "  shape: round\n"})
    answer, files = sent(hub, {STEP: MAKER + "  shape: square\n  rows: 3\n"})
    assert list(files) == [STEP] and answer["library"] is None


def test_a_new_component_counts_too_and_one_that_is_not_out_yet_is_not_sent(known):
    hub = Hub({"pyproject.toml": toml("dagster-community-components>=0.10.300")})
    _, files = sent(hub, {"src/shop/defs/new/defs.yaml": MAKER.replace("Maker", "Newcomer")})
    assert ">=0.10.345" in files["pyproject.toml"]
    with pytest.raises(plus_change.ChangeError, match="0.10.999 of the component library, which isn't out yet. The newest is 0.10.354"):
        sent(hub, {STEP: MAKER + "  soon: 1\n"})


# ── upgrades ─────────────────────────────────────────────────────────────────

@pytest.fixture
def project_on_disk(tmp_path, monkeypatch):
    """A project whose library is a line in a file, and that loads with the versions in `loads`."""
    now = {"loads": {"1"}, "put back": 0}
    (tmp_path / "pyproject.toml").write_text("old")
    (tmp_path / "uv.lock").write_text("1")
    monkeypatch.setattr(library_versions, "installed_version", lambda d: (d / "uv.lock").read_text())

    def upgrade(d, wanted=None):
        (d / "pyproject.toml").write_text("new")
        (d / "uv.lock").write_text("2")
        return True, ""
    monkeypatch.setattr(component_dependencies, "upgrade_package", upgrade)
    monkeypatch.setattr(component_dependencies, "package_pin", lambda d: None)

    def run(cmd, **kw):
        now["put back"] += 1
        return SimpleNamespace(returncode=0, stderr="", stdout="")
    monkeypatch.setattr(library_upgrade.subprocess, "run", run)

    async def validate(project, tail_lines=30):
        good = (tmp_path / "uv.lock").read_text() in now["loads"]
        return good, None if good else "ValidationError: no such setting"
    monkeypatch.setattr(asset_introspection_service, "validate_project_defs_async", validate)
    return tmp_path, now


def test_an_upgrade_the_project_does_not_load_with_is_undone(project_on_disk):
    folder, _ = project_on_disk
    done = asyncio.run(library_upgrade.upgrade(None, folder, "2"))
    assert done == {"ok": False, "undone": True, "tried": "2", "details": "ValidationError: no such setting",
                    "error": "This project doesn't load with version 2 of the component library, so it still has 1."}
    assert (folder / "pyproject.toml").read_text() == "old" and (folder / "uv.lock").read_text() == "1"


@pytest.mark.parametrize("loads, changed", [({"1", "2"}, 0), (set(), 2)])
def test_it_stays_when_the_project_loads_or_did_not_load_before_either(project_on_disk, loads, changed):
    folder, now = project_on_disk
    now["loads"] = loads
    assert asyncio.run(library_upgrade.upgrade(None, folder, "2")) == {"ok": True}
    assert (folder / "uv.lock").read_text() == "2" and now["put back"] == changed


# ── an older Designer ────────────────────────────────────────────────────────

def test_an_older_designer_keeps_what_a_newer_one_saved(tmp_path, monkeypatch):
    file = tmp_path / "p.json"
    monkeypatch.setattr(project_service, "_get_project_file", lambda i: file)
    monkeypatch.setattr(project_service, "_get_project_dir", lambda p: tmp_path)
    saved = {"id": "p", "name": "P", "saved_with": "0.1.150", "from_the_future": {"a": 1},
             "components": [{"id": "c", "component_type": "x.Y", "label": "C", "also_new": 2}]}
    monkeypatch.setenv("DESIGNER_VERSION", "0.1.99")
    project_service._save_project(Project(**saved))
    now = json.loads(file.read_text())
    assert now["saved_with"] == "0.1.150" and now["from_the_future"] == {"a": 1} and now["components"][0]["also_new"] == 2
    monkeypatch.setenv("DESIGNER_VERSION", "0.1.160")
    project_service._save_project(Project(**saved))
    assert json.loads(file.read_text())["saved_with"] == "0.1.160"


def test_the_installed_app_says_when_a_newer_one_is_out(monkeypatch):
    monkeypatch.setattr(designer_version, "_kept", {"at": float("inf"), "latest": "0.1.140"})
    monkeypatch.setenv("DESIGNER_VERSION", "0.1.99")
    assert asyncio.run(designer_version.designer_version()) == {"version": "0.1.99", "latest": "0.1.140", "update": True}
    monkeypatch.delenv("DESIGNER_VERSION")
    assert asyncio.run(designer_version.designer_version())["update"] is False


def test_an_older_name_of_a_setting_is_not_offered():
    schema = {"properties": {"token": {"type": "string"}, "old_token": {"type": "string"}}}
    components._apply_introspected_fields(schema, {"success": True, "fields": {"old_token": {"extras": {"ui:hidden": True}}}})
    assert list(schema["properties"]) == ["token"]
