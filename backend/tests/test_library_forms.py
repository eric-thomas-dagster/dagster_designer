"""One quiet process works out every library form, so the next ones open without starting Python."""
import json
import sys

import pytest

from app.core.config import settings
from app.services import library_forms
from scripts.inspect_component import inspect_all


@pytest.fixture
def project_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    site = tmp_path / "proj" / ".venv" / "Lib" / "site-packages"
    (site / library_forms.PACKAGE).mkdir(parents=True)
    (site / f"{library_forms.PACKAGE}-1.0.dist-info").mkdir()
    return tmp_path / "proj"


def test_adding_another_package_keeps_the_answers_and_an_upgrade_does_not(project_dir):
    at = library_forms.folder(project_dir)
    site = project_dir / ".venv" / "Lib" / "site-packages"
    (site / "pandas-2.0.dist-info").mkdir()
    assert library_forms.folder(project_dir) == at
    (site / f"{library_forms.PACKAGE}-1.0.dist-info").rename(site / f"{library_forms.PACKAGE}-1.1.dist-info")
    assert library_forms.folder(project_dir) != at


def test_only_library_components_are_looked_up(project_dir):
    at = library_forms.folder(project_dir)
    at.mkdir(parents=True)
    (at / "Rank.json").write_text(json.dumps({"schema": {"properties": {}}}), encoding="utf-8")
    assert library_forms.load(project_dir, f"{library_forms.PACKAGE}.Rank") == {"schema": {"properties": {}}}
    assert library_forms.load(project_dir, f"{library_forms.PACKAGE}.Other") is None
    assert library_forms.load(project_dir, "mine.components.Rank") is None


def test_each_component_is_written_and_a_broken_one_is_left_out(tmp_path, monkeypatch):
    package = tmp_path / "forms_pkg"
    package.mkdir()
    (package / "__init__.py").write_text(
        "import dagster as dg\n_CLASS_PATHS = {'Good': '', 'Broken': ''}\n"
        "class Good(dg.Component, dg.Model, dg.Resolvable):\n    title: str\n    def build_defs(self, context): ...\n", encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))
    out = tmp_path / "out"
    out.mkdir()
    pytest.importorskip("dagster")
    inspect_all("forms_pkg", str(out))
    sys.modules.pop("forms_pkg", None)
    assert sorted(p.name for p in out.iterdir()) == [".done", "Good.json"]
    assert json.loads((out / "Good.json").read_text(encoding="utf-8"))["schema"]["required"] == ["title"]


def test_the_rest_is_worked_out_right_after_an_install(tmp_path, monkeypatch):
    started = []
    monkeypatch.setattr(library_forms, "start", lambda project_dir, python, env: started.append(python.name))
    library_forms.start_for(tmp_path)
    assert started == []  # no packages yet
    from app.core.uv_binary import venv_bin_path
    python = venv_bin_path(tmp_path / ".venv", "python")
    python.parent.mkdir(parents=True)
    python.write_text("")
    library_forms.start_for(tmp_path)
    assert started == [python.name]
    monkeypatch.setattr(library_forms, "start", lambda *a: 1 / 0)
    library_forms.start_for(tmp_path)  # never fails the install it follows
