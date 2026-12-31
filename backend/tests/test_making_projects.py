"""Making and importing a project never touches anything else in the projects folder, and works with any name a person types."""
import re

import pytest

from app.models.project import ProjectCreate
from app.services import project_service as ps


@pytest.fixture
def service(tmp_path, monkeypatch):
    svc = ps.ProjectService()
    svc.projects_dir = tmp_path / "projects"
    svc.projects_dir.mkdir()
    monkeypatch.setattr(ps.offline_bundle, "refresh_network_mode", lambda: False)
    monkeypatch.setattr(ps.offline_bundle, "offline_mode_active", lambda: False)

    def create_dagster(cmd, **_):
        folder = ps.Path(cmd[3])
        (folder / "src" / folder.name / "defs").mkdir(parents=True)
        (folder / "src" / folder.name / "defs" / "__init__.py").touch()
        (folder / "pyproject.toml").write_text(f'[project]\nname = "{folder.name}"\ndependencies = []\n', encoding="utf-8")
        return ps.subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(ps.subprocess, "run", create_dagster)
    monkeypatch.setattr("app.services.git_service.git_service.init_repo", lambda *a, **k: None)
    monkeypatch.setattr("app.services.telemetry_service.log_designer_action", lambda *a, **k: None)
    return svc


def test_a_new_project_leaves_everything_else_in_the_folder_alone(service):
    mine = service.projects_dir / "project_notes"
    mine.mkdir()
    (mine / "important.txt").write_text("x", encoding="utf-8")
    being_made = service.projects_dir / "project_aaaaaaaa_other"  # another request is making this one right now
    being_made.mkdir()
    damaged = service.projects_dir / "project_bbbbbbbb_sales"
    damaged.mkdir()
    (service.projects_dir / "bbbbbbbb-0000.json").write_text('{"id": "bbbb', encoding="utf-8")
    service.create_project(ProjectCreate(name="New"))
    assert (mine / "important.txt").exists() and being_made.exists() and damaged.exists()


def test_a_project_that_cannot_be_made_leaves_nothing_behind(service, monkeypatch):
    def fails(project):
        (service.projects_dir / f"project_{project.id.split('-')[0]}_new").mkdir()
        raise RuntimeError("create-dagster failed")
    monkeypatch.setattr(service, "_scaffold_project_with_create_dagster", fails)
    with pytest.raises(RuntimeError):
        service.create_project(ProjectCreate(name="New"))
    assert not list(service.projects_dir.iterdir())


def test_a_save_that_fails_keeps_the_project_as_it_was(service):
    project = service.create_project(ProjectCreate(name="Sales"))
    project.discovered_primitives = {"schedules": object()}  # can't be written down; a full disk stops it the same way
    with pytest.raises(Exception):
        service._save_project(project)
    assert [p.name for p in service.list_projects_summary()] == ["Sales"]
    assert service.get_project(project.id).name == "Sales"
    assert sorted(p.name for p in service.projects_dir.iterdir()) == sorted([f"{project.id}.json", project.directory_name])


@pytest.mark.parametrize("name", ["Sales (draft)", "売上", "Ventes été!", "2024 plan ", "x" * 300, "???"])
def test_any_name_gives_a_folder_whose_packages_can_be_installed(service, name):
    project = service.create_project(ProjectCreate(name=name))
    assert project.name == name
    assert project.directory_name.isidentifier() and len(project.directory_name) < 100
    # What uv accepts as a package name; create-dagster names the package after the folder.
    assert re.fullmatch(r"[a-z0-9]([a-z0-9._-]*[a-z0-9])?", project.directory_name)


@pytest.fixture
def elsewhere(tmp_path, service, monkeypatch):
    """A Dagster project somewhere else on this computer."""
    folder = tmp_path / "home" / "my project"
    defs = folder / "src" / "shop" / "defs"
    defs.mkdir(parents=True)
    (folder / "pyproject.toml").write_text('[project]\nname = "shop"\n[tool.dg.project]\nroot_module = "shop"\n', encoding="utf-8")
    monkeypatch.setattr(service, "_install_dependencies_with_uv", lambda project: "")
    return folder


def test_a_project_whose_python_is_gone_can_be_imported(service, elsewhere, links):
    (elsewhere / ".venv" / "bin").mkdir(parents=True)
    (elsewhere / ".venv" / "bin" / "python").symlink_to("/opt/python-that-was-removed/bin/python")
    (elsewhere / "latest.csv").symlink_to(elsewhere / "moved-away.csv")
    project = service.import_project(str(elsewhere))
    assert not (service._get_project_dir(project) / ".venv").exists()
    assert (service._get_project_dir(project) / "src" / "shop" / "defs").is_dir()


@pytest.mark.parametrize("typed", ["~/my project", "'{path}'", '"{path}"', " {path} "])
def test_a_pasted_folder_is_found(service, elsewhere, monkeypatch, typed):
    monkeypatch.setenv("HOME", str(elsewhere.parent))
    monkeypatch.setenv("USERPROFILE", str(elsewhere.parent))
    assert service.import_project(typed.format(path=elsewhere)).name == "shop"


def test_a_default_in_an_example_env_file_is_taken_without_its_remark(service, elsewhere):
    from dotenv import dotenv_values
    (elsewhere / ".env.example").write_text("# BRANCH=main -- optional, defaults to 'main'\n# HOST=my--host\n# KEY=your_key\nREGION=eu\n", encoding="utf-8")
    service._ensure_env_file_from_example(elsewhere)
    assert dict(dotenv_values(elsewhere / ".env")) == {"BRANCH": "main", "HOST": "my--host", "REGION": "eu"}
