"""The dagster-community-components skill for the user's Claude Code.

It lives next to the CLI in github.com/eric-thomas-dagster/dagster-community-components-cli (skills/dagster-community-components)
and is a plain Claude Code skill: a folder with SKILL.md and reference/ under ~/.claude/skills. Installing it means copying that
folder there, which this module does only when the user has agreed (the frontend asks first).
"""
from __future__ import annotations

import io
import shutil
import tarfile
from pathlib import Path, PurePosixPath

import httpx

SKILL_NAME = "dagster-community-components"
TARBALL = "https://codeload.github.com/eric-thomas-dagster/dagster-community-components-cli/tar.gz/refs/heads/main"
_MAX_FILE_BYTES = 2 * 1024 * 1024
_MAX_FILES = 200


def skills_root() -> Path:
    return Path.home() / ".claude" / "skills"


def skill_dir(name: str = SKILL_NAME) -> Path:
    return skills_root() / name


def installed(name: str = SKILL_NAME) -> bool:
    return (skill_dir(name) / "SKILL.md").is_file()


def extract_skill(tar_bytes: bytes, dest: Path, name: str = SKILL_NAME, max_files: int = _MAX_FILES) -> int:
    """Write skills/<name>/** (a slim one: plugins/<name>/skills/<name>/**) from a repo tarball into `dest`. Returns the file count.

    Only regular files under that folder are taken, with every path checked to stay inside `dest`. The CLI repo holds the
    dagster-community-components skill and the migrating-*-to-dagster skills side by side, so any of them installs this way.
    """
    prefix = ("plugins", name, "skills", name) if name.endswith("-slim") else ("skills", name)
    count = 0
    with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:gz") as tf:
        for m in tf:
            if not m.isfile() or m.size > _MAX_FILE_BYTES:
                continue
            parts = PurePosixPath(m.name).parts[1:]  # drop the "<repo>-main" top folder
            if parts[: len(prefix)] != prefix or len(parts) <= len(prefix):
                continue
            rel = PurePosixPath(*parts[len(prefix):])
            if ".." in rel.parts or rel.is_absolute():
                continue
            target = dest.joinpath(*rel.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            f = tf.extractfile(m)
            if f is None:
                continue
            target.write_bytes(f.read())
            count += 1
            if count > max_files:
                raise RuntimeError("The skill download was unexpectedly large; stopping.")
    return count


async def install(name: str = SKILL_NAME, max_files: int = _MAX_FILES, root: Path | None = None) -> dict:
    """Download the current skill and put it in ~/.claude/skills (or `root`), replacing an older copy."""
    root = root or skills_root()
    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=120.0) as client:
            r = await client.get(TARBALL)
            r.raise_for_status()
    except httpx.HTTPError as e:
        raise RuntimeError(f"Couldn't download the skill from GitHub: {e}") from e

    root.mkdir(parents=True, exist_ok=True)
    staging = root / f".{name}.new"
    shutil.rmtree(staging, ignore_errors=True)
    try:
        if extract_skill(r.content, staging, name, max_files) == 0 or not (staging / "SKILL.md").is_file():
            raise RuntimeError("The download didn't contain the skill (its location in the repo may have moved).")
        shutil.rmtree(root / name, ignore_errors=True)
        staging.replace(root / name)
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    return {"installed": True, "path": str(root / name)}


GUIDANCE_BUDGET = 9500
_guidance_cache: tuple[tuple[float, float], str] | None = None


def _strip_frontmatter(text: str) -> str:
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            return text[end + 4:].lstrip("\n")
    return text


def _section(text: str, start: str, stop: str | None) -> str:
    """The text from the `start` heading up to (not including) the `stop` heading."""
    i = text.find(start)
    if i == -1:
        return ""
    j = text.find(stop, i + len(start)) if stop else -1
    return text[i: j if j != -1 else len(text)].strip()


def planner_guidance(root: Path | None = None) -> str:
    """The installed skill's working rules, ready to put in the Genie planner's prompt, or '' when it isn't installed.

    Claude Code could load the skill itself, but that costs a turn, and the planner's whole run is already about a minute. The
    parts that change how a plan gets made are small: the skill's hard rules, its registry-first decision table and CLI quick
    reference, plus how to read a component's fields and write its YAML. They are read from the user's installed copy, so the
    planner improves whenever the skill does, with no app release.
    """
    global _guidance_cache
    d = (root / SKILL_NAME) if root else skill_dir()
    skill_md, yaml_md = d / "SKILL.md", d / "reference" / "writing-yaml.md"
    try:
        stamp = (skill_md.stat().st_mtime, yaml_md.stat().st_mtime if yaml_md.is_file() else 0.0)
        if _guidance_cache and _guidance_cache[0] == stamp and root is None:
            return _guidance_cache[1]
        core = _section(_strip_frontmatter(skill_md.read_text(errors="replace")), "## Hard rules", "## Reference index")
        yaml_text = yaml_md.read_text(errors="replace").strip() if yaml_md.is_file() else ""
    except OSError:
        return ""
    if not core:
        return ""
    body = core + ("\n\n" + yaml_text if yaml_text else "")
    if len(body) > GUIDANCE_BUDGET:
        body = body[:GUIDANCE_BUDGET].rsplit("\n", 1)[0] + "\n...[trimmed]"
    out = (
        "Guidance from the person's installed dagster-community-components skill. Follow it. You are only planning, so never run "
        "`dagster-component add`, `update`, `remove`, `init` or `sync-deps`, and ignore any advice to write files or load other skills:\n\n"
        + body
    )
    if root is None:
        _guidance_cache = (stamp, out)
    return out
