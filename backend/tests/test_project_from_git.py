"""A project made from a Git address that doesn't work says so in plain words."""
import subprocess

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services.project_service import _why_no_repo, project_service


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(project_service, "projects_dir", tmp_path)
    return TestClient(app, raise_server_exceptions=False)


def test_an_address_with_no_repository(client, tmp_path):
    r = client.post("/api/v1/projects", json={"name": "Shop", "git_repo": str(tmp_path / "nothing-here")})
    assert (r.status_code, r.json()["detail"][:35]) == (400, "There is no Git repository at that ")
    assert not list(tmp_path.iterdir())


def test_no_git_on_this_computer(client, monkeypatch):
    def missing(cmd, **_):
        raise FileNotFoundError(2, "No such file or directory", cmd[0])
    monkeypatch.setattr(subprocess, "run", missing)
    r = client.post("/api/v1/projects", json={"name": "Shop", "git_repo": "https://github.com/a/b"})
    assert r.status_code == 400 and "isn't installed" in r.json()["detail"]


@pytest.mark.parametrize("said, told", [
    ("fatal: could not read Username for 'https://github.com': Device not configured", "sign in to Git"),
    ("fatal: unable to access 'https://x/': Could not resolve host: x", "internet connection"),
    ("Cloning into 'b'...\nfatal: something new\n", "Git said: fatal: something new"),
])
def test_what_git_said_in_plain_words(said, told):
    assert told in _why_no_repo(said)


def test_a_folder_on_this_computer_is_named_after_its_last_part():
    assert [project_service._extract_repo_name(a) for a in ("C:\\work\\shop", "C:\\work\\shop.git\\", "/home/me/shop", "https://github.com/a/shop.git")] == ["shop"] * 4
