"""Programs a step needs besides Python packages."""
import subprocess

import pytest

from app.services import system_tools


@pytest.fixture
def windows(monkeypatch, tmp_path):
    monkeypatch.setattr(system_tools.sys, "platform", "win32")
    monkeypatch.setenv("ProgramFiles", str(tmp_path))
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "own"))
    monkeypatch.setenv("PATH", "")
    return tmp_path


def test_windows_is_told_about_winget_not_homebrew(windows, monkeypatch):
    monkeypatch.setattr(system_tools.shutil, "which", lambda name, path=None: "winget" if name == "winget" else None)
    said = system_tools.how(["tesseract"])
    assert said["commands"] == ["winget install --id tesseract-ocr.tesseract --exact"] and said["can_install"]
    assert said["tools"][0]["name"] == "Tesseract"


def test_mac_still_gets_homebrew(monkeypatch):
    monkeypatch.setattr(system_tools.sys, "platform", "darwin")
    monkeypatch.setattr(system_tools.shutil, "which", lambda name, path=None: None)
    said = system_tools.how(["tesseract", "poppler"])
    assert said["commands"] == ["brew install tesseract poppler"] and not said["can_install"]


def test_found_where_its_installer_puts_it(windows, monkeypatch):
    seen = {}
    monkeypatch.setattr(system_tools.shutil, "which", lambda name, path=None: seen.update({name: path}))
    (windows / "Tesseract-OCR").mkdir()
    system_tools.missing(["tesseract", "poppler"])
    assert str(windows / "Tesseract-OCR") in seen["tesseract"] and "pdftoppm" in seen


def test_installing_says_when_it_did_not_work(windows, monkeypatch):
    ran = []
    monkeypatch.setattr(system_tools.shutil, "which", lambda name, path=None: "winget" if name == "winget" else None)
    monkeypatch.setattr(system_tools.subprocess, "run", lambda c, **k: ran.append(c) or subprocess.CompletedProcess(c, 1, "", "No network.\n"))
    with pytest.raises(ValueError, match="Tesseract still isn't here. No network."):
        system_tools.install(["tesseract"])
    assert ran[0][:2] == ["winget", "install"] and "--silent" in ran[0]
    monkeypatch.setattr(system_tools.shutil, "which", lambda name, path=None: name)
    system_tools.install(["tesseract"])  # winget also fails when it is there already


def test_programs_are_found_when_opened_from_the_dock(monkeypatch, tmp_path):
    monkeypatch.setattr(system_tools.sys, "platform", "darwin")
    monkeypatch.setattr(system_tools.Path, "home", lambda: tmp_path)
    own = tmp_path / ".local" / "bin"
    own.mkdir(parents=True)
    monkeypatch.setenv("PATH", system_tools.os.pathsep.join(["/usr/bin", "/bin"]))
    system_tools.add_usual_folders_to_path()
    first = system_tools.os.environ["PATH"].split(system_tools.os.pathsep)
    assert first[:2] == ["/usr/bin", "/bin"] and str(own) in first  # what was there still comes first
    system_tools.add_usual_folders_to_path()
    assert system_tools.os.environ["PATH"].split(system_tools.os.pathsep) == first  # and nothing is added twice


def test_path_is_left_alone_on_windows(windows, monkeypatch):
    monkeypatch.setenv("PATH", "as it was")
    system_tools.add_usual_folders_to_path()
    assert system_tools.os.environ["PATH"] == "as it was"
