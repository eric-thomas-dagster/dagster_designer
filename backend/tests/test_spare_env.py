"""The ready-made environment for the next new project."""
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import spare_env as se


@pytest.fixture
def uv(monkeypatch, tmp_path):
    seen = SimpleNamespace(versions="1", ran=[], folder=tmp_path / se.FOLDER)

    def run(cmd, cwd, **k):
        seen.ran.append(cmd[1])
        if cmd[1] == "lock":
            assert '"dagster-community-components"' in (Path(cwd) / "pyproject.toml").read_text(encoding="utf-8")
            (Path(cwd) / "uv.lock").write_text(seen.versions, encoding="utf-8")
        if cmd[1] == "venv":
            (Path(cwd) / ".venv").mkdir()
            (Path(cwd) / ".venv" / "pyvenv.cfg").write_text(seen.versions, encoding="utf-8")
        return SimpleNamespace(returncode=0, stderr="")
    monkeypatch.setattr(se.subprocess, "run", run)
    monkeypatch.setattr(se.offline_bundle, "offline_mode_active", lambda: False)
    monkeypatch.setattr(se, "precompile", lambda d: None)
    return seen


def test_one_is_made_before_the_first_project_and_again_only_when_versions_change(uv, tmp_path):
    assert se.freshen(tmp_path) and (uv.folder / "ready" / "pyvenv.cfg").read_text(encoding="utf-8") == "1"
    uv.ran.clear()
    assert not se.freshen(tmp_path) and uv.ran == ["lock"]
    uv.versions = "2"
    assert se.freshen(tmp_path) and (uv.folder / "ready" / "pyvenv.cfg").read_text(encoding="utf-8") == "2"
    assert sorted(p.name for p in uv.folder.iterdir()) == ["ready", "uv.lock"]


def test_the_next_project_takes_it_and_another_is_made(uv, tmp_path):
    se.freshen(tmp_path)
    (tmp_path / "shop").mkdir()
    assert se.take(tmp_path, tmp_path / "shop") and (tmp_path / "shop" / ".venv" / "pyvenv.cfg").is_file()
    assert not se.take(tmp_path, tmp_path / "other") and se.freshen(tmp_path)


def test_it_tries_again_when_windows_holds_the_new_files(uv, tmp_path, monkeypatch):
    real, refused = se.os.rename, []

    def rename(a, b):
        if not refused:
            refused.append(a)
            raise PermissionError("Access is denied")
        real(a, b)
    monkeypatch.setattr(se.os, "rename", rename)
    monkeypatch.setattr(se.time, "sleep", lambda s: None)
    assert se.freshen(tmp_path) and refused
