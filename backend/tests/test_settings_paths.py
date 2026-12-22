"""Storage paths in settings are absolute, even when configured as relative ones."""

from pathlib import Path

from app.core.config import Settings


def test_relative_storage_paths_become_absolute(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    s = Settings(projects_dir=Path("./projects"), data_dir=Path("data"))
    assert s.projects_dir.is_absolute()
    assert s.data_dir.is_absolute()
    assert s.projects_dir == (tmp_path / "projects").resolve()
    assert s.data_dir == (tmp_path / "data").resolve()


def test_default_storage_paths_are_absolute(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROJECTS_DIR", raising=False)
    monkeypatch.delenv("DATA_DIR", raising=False)
    s = Settings(_env_file=None)
    assert s.projects_dir == (tmp_path / "projects").resolve()
    assert s.data_dir == (tmp_path / "data").resolve()


def test_absolute_storage_paths_are_kept(tmp_path):
    s = Settings(projects_dir=tmp_path / "p")
    assert s.projects_dir == (tmp_path / "p").resolve()
