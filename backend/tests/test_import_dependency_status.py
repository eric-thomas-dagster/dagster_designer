from types import SimpleNamespace
from unittest.mock import patch

from app.services import project_service as ps


def test_install_without_preexisting_status_entry_does_not_keyerror(tmp_path):
    svc = ps.ProjectService.__new__(ps.ProjectService)
    project = SimpleNamespace(id="pid-xyz", directory_name="d", is_imported=True)
    ps._dependency_status.pop("pid-xyz", None)
    with patch.object(ps.ProjectService, "_get_project_dir", lambda self, p: tmp_path):
        try:
            svc._install_dependencies_with_uv(project)
        except KeyError as e:
            raise AssertionError(f"KeyError {e}")
        except Exception:
            pass  # anything else (no pyproject, no uv...) is irrelevant to this regression
    assert "pid-xyz" in ps._dependency_status


def test_an_imported_project_is_not_left_installing(tmp_path, monkeypatch):
    """The app went on saying it was, with everything there."""
    source = tmp_path / "shop"
    (source / "src" / "shop" / "defs").mkdir(parents=True)
    (source / "src" / "shop" / "__init__.py").write_text("")
    (source / "pyproject.toml").write_text('[project]\nname = "shop"\nversion = "0.1.0"\n\n[tool.dg]\ndirectory_type = "project"\n\n[tool.dg.project]\nroot_module = "shop"\n')
    monkeypatch.setattr(ps.settings, "projects_dir", tmp_path / "projects")
    svc = ps.ProjectService()
    monkeypatch.setattr(ps.offline_bundle, "refresh_network_mode", lambda: None)
    monkeypatch.setattr(svc, "_discover_components", lambda p: None)

    def install(project):
        ps._dependency_status.setdefault(project.id, {"status": "installing", "error": None, "output": ""})
        return "installed"

    monkeypatch.setattr(svc, "_install_dependencies_with_uv", install)
    project = svc.import_project(str(source))
    assert svc.get_dependency_status(project.id) == {"status": "success", "error": None, "output": "installed"}
