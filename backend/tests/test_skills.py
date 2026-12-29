"""Finding and reading skills, so they can become agents."""
import json
import zipfile

import pytest

from app.core.config import settings
from app.services import skills

TEXT = "---\nname: Reply to reviews\ndescription: Use when: a review comes in\n---\n\nRead rules.md first. Café.\n"


@pytest.fixture
def skill(tmp_path):
    folder = tmp_path / "home" / "skills" / "reply"
    (folder / "scripts").mkdir(parents=True)
    (folder / "SKILL.md").write_text(TEXT, encoding="utf-8")
    (folder / "rules.md").write_text("Be kind.", encoding="utf-8")
    (folder / "scripts" / "count.py").write_text("", encoding="utf-8")
    (folder / "__pycache__").mkdir()
    (folder / "__pycache__" / "x.pyc").write_text("", encoding="utf-8")
    return folder


def test_a_skill_is_read_from_its_folder_or_file(skill):
    got = skills.read(str(skill))
    assert got == skills.read(f'"{skill / "SKILL.md"}"')
    assert got["name"] == "Reply to reviews" and got["description"] == "Use when: a review comes in"
    assert got["prompt"] == "Read rules.md first. Café." and got["files"] == ["rules.md", "scripts/count.py"]


def test_a_downloaded_one_is_unpacked_once(skill, tmp_path, monkeypatch):
    monkeypatch.setattr(type(settings), "data_dir", property(lambda self: tmp_path / "data"), raising=False)
    packed = tmp_path / "reply.skill"
    with zipfile.ZipFile(packed, "w") as z:
        for name in ("SKILL.md", "rules.md"):
            z.write(skill / name, f"reply/{name}")
    got = skills.read(str(packed))
    assert got["files"] == ["rules.md"] and got == skills.read(str(packed))
    assert len(list((tmp_path / "data" / "skills").iterdir())) == 1


def test_nothing_is_written_outside_its_folder(tmp_path, monkeypatch):
    monkeypatch.setattr(type(settings), "data_dir", property(lambda self: tmp_path / "data"), raising=False)
    packed = tmp_path / "bad.zip"
    with zipfile.ZipFile(packed, "w") as z:
        z.writestr("SKILL.md", TEXT)
        z.writestr("../../out.txt", "x")
    with pytest.raises(ValueError, match="aren't safe"):
        skills.read(str(packed))
    assert not (tmp_path / "out.txt").exists() and not (tmp_path / "data").exists()


@pytest.mark.parametrize("make, says", [(lambda p: p / "gone", "nothing at that place"), (lambda p: p, "no SKILL.md"), (lambda p: "skills/x", "nothing at that place")])
def test_what_is_not_a_skill(tmp_path, make, says):
    with pytest.raises(ValueError, match=says):
        skills.read(str(make(tmp_path)))


def test_the_ones_claude_has(skill, tmp_path, monkeypatch):
    home = tmp_path / "home"
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(home))
    monkeypatch.setattr(skills.Path, "home", lambda: tmp_path / "nobody")
    plugin = tmp_path / "plugin" / "skills" / "count"
    plugin.mkdir(parents=True)
    (plugin / "SKILL.md").write_text("Count it.", encoding="utf-8")
    (home / "plugins").mkdir()
    (home / "plugins" / "installed_plugins.json").write_text(json.dumps({"plugins": {"counter@me": [{"installPath": str(tmp_path / "plugin")}]}}), encoding="utf-8")
    assert [(s["name"], s["files"]) for s in skills.found()] == [("Reply to reviews", 2), ("count", 0)]
