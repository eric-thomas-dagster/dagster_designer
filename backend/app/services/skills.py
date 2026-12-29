"""Skills (a folder with SKILL.md, in the layout Claude, Codex and others share) that can become agents here."""
import json
import os
import re
import shutil
import stat
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

import yaml

from ..core.config import settings
from .claude_tasks import LONGEST_PROMPT, _id

MOST_FILES, MOST_BYTES = 500, 100_000_000
_SKIP = {".git", "__pycache__", "node_modules", ".DS_Store", "__MACOSX"}


def split(text: str) -> tuple[dict[str, Any], str]:
    """What the head of a SKILL.md says about it, and its instructions."""
    head = re.match(r"---\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)(.*)", text, re.S)
    try:
        about = yaml.safe_load(head[1]) if head else {}
    except yaml.YAMLError:  # a description with a colon in it is common, and Claude takes it
        about = dict(re.findall(r"^(name|description):[ \t]*(.+)$", head[1], re.M))
    return about if isinstance(about, dict) else {}, (head[2] if head else text).strip()


def _files(folder: Path) -> list[str]:
    found: list[str] = []
    for here, folders, names in os.walk(folder):
        folders[:] = sorted(f for f in folders if f not in _SKIP)
        found += [Path(here, n).relative_to(folder).as_posix() for n in sorted(names) if n not in _SKIP]
        if len(found) > MOST_FILES:
            break
    return [f for f in found if f.lower() != "skill.md"][:MOST_FILES]


def _unpacked(file: Path) -> Path:
    """A downloaded skill (.zip or .skill), unpacked in Designer's own folder. Nothing in it is run."""
    target = settings.data_dir / "skills" / f"{re.sub(r'[^A-Za-z0-9_-]+', '-', file.stem)[:60]}-{_id(f'{file.resolve()}{file.stat().st_mtime_ns}')[:6]}"
    if target.is_dir():
        return target
    new = target.with_name(target.name + ".new")
    shutil.rmtree(new, ignore_errors=True)
    try:
        with zipfile.ZipFile(file) as packed:
            wanted = [i for i in packed.infolist() if not i.is_dir() and not _SKIP & set(PurePosixPath(i.filename).parts)]
            if len(wanted) > MOST_FILES or sum(i.file_size for i in wanted) > MOST_BYTES:
                raise ValueError("That file is too large for a skill.")
            for i in wanted:
                parts = PurePosixPath(i.filename.replace("\\", "/"))
                if parts.is_absolute() or ".." in parts.parts or ":" in i.filename or stat.S_ISLNK(i.external_attr >> 16):
                    raise ValueError("That file has names in it that aren't safe to unpack.")
            for i in wanted:
                packed.extract(i, new)
    except zipfile.BadZipFile as e:
        raise ValueError("That isn't a skill: it can't be opened as a zip file.") from e
    except BaseException:
        shutil.rmtree(new, ignore_errors=True)
        raise
    new.replace(target)
    return target


def read(path: str) -> dict[str, Any]:
    """A skill's name, instructions and other files. `path`: its folder, its SKILL.md, or the zip it was downloaded as."""
    given = Path(path.strip().strip('"')).expanduser()
    if not given.is_absolute() or str(given).startswith(("\\\\", "//")) or not given.exists():
        raise ValueError("There is nothing at that place on this computer.")
    if given.is_file():
        given = given.parent if given.name.lower() == "skill.md" else _unpacked(given) if given.suffix.lower() in (".zip", ".skill") else given
    if given.is_file():
        raise ValueError("Pick the skill's folder, its SKILL.md, or the .zip or .skill file it came as.")
    file = next((f for f in (given / "SKILL.md", *sorted(given.glob("*/SKILL.md"))) if f.is_file()), None)
    if file is None:
        raise ValueError("There is no SKILL.md in that folder.")
    try:
        about, prompt = split(file.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeDecodeError) as e:
        raise ValueError("Its SKILL.md couldn't be read.") from e
    if not prompt:
        raise ValueError("Its SKILL.md has no instructions.")
    if len(prompt) > LONGEST_PROMPT:
        raise ValueError("Its instructions are too long.")
    return {"name": str(about.get("name") or file.parent.name)[:120], "description": " ".join(str(about.get("description") or "").split())[:1000], "prompt": prompt,
            "folder": file.parent.as_posix(), "files": _files(file.parent)}


def _homes() -> list[Path]:
    """Where Claude Code finds skills: the person's own, and those of the plugins they installed."""
    home = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    places = [home / "skills", Path.home() / ".agents" / "skills"]
    try:
        plugins = json.loads((home / "plugins" / "installed_plugins.json").read_text(encoding="utf-8")).get("plugins") or {}
        places += [Path(p["installPath"]) / "skills" for rows in plugins.values() for p in (rows if isinstance(rows, list) else [rows]) if p.get("installPath")]
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return places


def found() -> list[dict[str, Any]]:
    out, seen = [], set()
    for place in _homes():
        for file in sorted(place.glob("*/SKILL.md")):
            key = os.path.normcase(file.resolve())
            if key in seen:
                continue
            seen.add(key)
            try:
                s = read(str(file))
            except ValueError:
                continue
            out.append({k: s[k] for k in ("name", "description", "folder")} | {"files": len(s["files"])})
    return out
