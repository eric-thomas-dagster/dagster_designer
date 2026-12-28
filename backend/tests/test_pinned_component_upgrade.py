"""A component install the user agreed may upgrade a pinned dagster-community-components moves the pin (the same rule
as "Upgrade library"), instead of a bare `uv add` that leaves `==` where it was."""
from app.services import component_dependencies as cd

PKG = "dagster-community-components"


def _project(tmp_path, spec):
    (tmp_path / "pyproject.toml").write_text(f'[project]\nname = "p"\ndependencies = ["{PKG}{spec}"]\n')
    return tmp_path


def _fake(monkeypatch, provides_after=True):
    calls, state = [], {"upgraded": False}
    monkeypatch.setattr(cd, "package_provides", lambda d, c: state["upgraded"] and provides_after)

    def upgrade(project_dir, requirement=None):
        calls.append(requirement)
        state["upgraded"] = True
        return True, ""
    monkeypatch.setattr(cd, "upgrade_package", upgrade)
    return calls


def test_exact_pin_is_moved_to_the_latest_release(tmp_path, monkeypatch):
    calls = _fake(monkeypatch)
    out = cd.ensure_package_provides(_project(tmp_path, "==0.10.120"), "x", allow_pinned_upgrade=True, latest="0.11.2")
    assert out["upgraded"] and calls == [[f"{PKG}==0.11.2", "--upgrade-package", PKG]]


def test_range_pin_becomes_at_least_latest(tmp_path, monkeypatch):
    calls = _fake(monkeypatch)
    cd.ensure_package_provides(_project(tmp_path, "<0.11"), "x", allow_pinned_upgrade=True, latest="0.11.2")
    assert calls == [[f"{PKG}>=0.11.2", "--upgrade-package", PKG]]


def test_unpinned_project_keeps_the_plain_upgrade(tmp_path, monkeypatch):
    calls = _fake(monkeypatch)
    out = cd.ensure_package_provides(_project(tmp_path, ""), "x", latest="0.11.2")
    assert out["upgraded"] and calls == [None]


def test_pin_without_a_known_latest_fails_clearly_without_running_uv(tmp_path, monkeypatch):
    calls = _fake(monkeypatch)
    out = cd.ensure_package_provides(_project(tmp_path, "==0.10.120"), "x", allow_pinned_upgrade=True, latest=None)
    assert calls == [] and "pin" in out["failed"]


def test_pin_still_blocks_without_the_users_agreement(tmp_path, monkeypatch):
    calls = _fake(monkeypatch)
    out = cd.ensure_package_provides(_project(tmp_path, "==0.10.120"), "x", latest="0.11.2")
    assert calls == [] and out["blocked"]


def test_a_component_with_newer_settings_updates_the_library(tmp_path, monkeypatch):
    from app.services import library_versions as lv
    calls = _fake(monkeypatch)
    monkeypatch.setattr(cd, "package_provides", lambda d, c: True)
    monkeypatch.setattr(lv, "installed_version", lambda d: "0.11.2" if calls else "0.10.9")
    project = _project(tmp_path, "")
    assert cd.ensure_package_provides(project, "x", at_least="0.10.9") == {"upgraded": False, "blocked": None, "failed": None}
    too_new = cd.ensure_package_provides(project, "x", latest="0.11.2", at_least="0.12.0")
    assert calls == [] and "0.12.0" in too_new["failed"]
    assert cd.ensure_package_provides(project, "x", latest="0.11.2", at_least="0.11.0")["upgraded"] and calls == [None]


def test_upgrading_looks_at_the_package_index_again(tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(cd, "install_requirements", lambda d, reqs: (seen.append(reqs), (True, ""))[1])
    cd.upgrade_package(tmp_path)
    cd.upgrade_package(tmp_path, [f"{PKG}==0.11.2"])
    assert [r[-2:] for r in seen] == [["--refresh-package", PKG]] * 2 and seen[1][0] == f"{PKG}==0.11.2"
