"""Opening a project doesn't start dg to find its own components when nothing changed."""
import asyncio
import json
import subprocess
from types import SimpleNamespace

import pytest

from app.api import components
from app.core.config import settings
from app.core.uv_binary import venv_bin_path
from app.services import project_service as ps


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data", raising=False)
    home = tmp_path / "p"
    dg = venv_bin_path(home / ".venv", "dg")
    dg.parent.mkdir(parents=True)
    dg.write_text("")
    (home / ".venv" / "Lib" / "site-packages").mkdir(parents=True)
    (home / "src" / "shop").mkdir(parents=True)
    (home / "src" / "shop" / "parts.py").write_text("class Mine: ...")
    service = ps.project_service
    monkeypatch.setattr(service, "get_project", lambda *_: SimpleNamespace(id="p", dagster_package_subdir=None))
    monkeypatch.setattr(service, "_get_project_dir", lambda *_: home)
    monkeypatch.setattr(service, "get_project_root_module", lambda *_: "shop")
    asked = []
    said = SimpleNamespace(returncode=0, stdout=json.dumps({"items": [{"key": "shop.parts.Mine", "summary": "Mine."}, {"key": "dagster.Other"}]}))

    def run(cmd, **_):
        asked.append(cmd)
        return said
    monkeypatch.setattr(subprocess, "run", run)
    return SimpleNamespace(home=home, asked=asked, said=said)


def _names():
    return [c["name"] for c in asyncio.run(components.list_project_custom_components("p"))["components"]]


def test_it_looks_again_only_after_a_change(project):
    assert _names() == _names() == ["Mine"] and len(project.asked) == 1
    code = project.home / "src" / "shop" / "parts.py"
    code.write_text("class Mine: ...  # changed")
    _names()
    assert len(project.asked) == 2
    (project.home / ".venv" / "Lib" / "site-packages" / "new-1.0.dist-info").mkdir()
    _names()
    assert len(project.asked) == 3


@pytest.mark.parametrize("change", [{"returncode": 1}, {"stdout": '{"items": []}'}])
def test_a_failed_look_is_not_kept(project, change):
    vars(project.said).update(change)
    assert _names() == _names() == [] and len(project.asked) == 2
