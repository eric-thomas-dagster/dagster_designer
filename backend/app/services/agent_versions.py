"""Earlier versions of an agent: its own defs.yaml as the project's git repository has it, each with the name its runs carry.

Nothing is kept anywhere else, and nothing is put in the repository unless the person asks for it.
"""
import json
import subprocess
from pathlib import Path
from typing import Any

import yaml
from git import GitCommandError, InvalidGitRepositoryError, NoSuchPathError, Repo

from ..core.uv_binary import project_subprocess_env
from .agent_history import version_of
from .warehouse_recipe_service import read_env_file

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "agent_versions.py"
MOST = 50
_names: dict[str, str | None] = {}


def file_of(folder: Path, component: str) -> Path | None:
    return next((f for f in [*folder.glob("src/*/defs/*/defs.yaml"), *folder.glob("*/defs/*/defs.yaml")] if f.parent.name == component), None)


def _settings(text: str) -> dict[str, Any] | None:
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    found = doc.get("attributes") if isinstance(doc, dict) and str(doc.get("type")).endswith("AgenticPipelineComponent") else None
    return found if isinstance(found, dict) else None


def _repository(file: Path) -> tuple[Repo, str] | None:
    """The repository the file belongs in, and its path there. None when it has none, or git is told to leave the file out of it."""
    try:
        repo = Repo(file.parent, search_parent_directories=True)
        inside = file.resolve().relative_to(Path(str(repo.working_tree_dir)).resolve()).as_posix()
        return None if repo.ignored(inside) else (repo, inside)
    except (InvalidGitRepositoryError, NoSuchPathError, GitCommandError, ValueError, OSError):
        return None


def state(file: Path) -> dict[str, Any]:
    """{versions, more, now, kept, can_keep}, newest first. `more`: there are older ones than these."""
    now = {"at": file.stat().st_mtime, "settings": _settings(file.read_text(encoding="utf-8")) or {}}
    place = _repository(file)
    versions: list[dict[str, Any]] = []
    more = False
    if place and place[0].head.is_valid():
        repo, inside = place
        found = list(repo.iter_commits("HEAD", paths=inside, max_count=MOST + 1))
        more = len(found) > MOST or (Path(repo.common_dir) / "shallow").exists()
        for commit in found[:MOST]:
            try:
                settings = _settings((commit.tree / inside).data_stream.read().decode("utf-8"))
            except (KeyError, UnicodeDecodeError):  # taken away in this one
                settings = None
            if settings is None:
                continue
            if versions and versions[-1]["settings"] == settings:
                versions.pop()  # only the way it is written changed after this one
            versions.append({"id": commit.hexsha, "at": commit.committed_date, "note": _note(str(commit.summary)), "settings": settings})
    return {"versions": versions, "more": more, "now": now, "kept": bool(versions) and versions[0]["settings"] == now["settings"], "can_keep": place is not None}


def _note(said: str) -> str:
    """What a person wrote with it, and not what Designer did."""
    return "" if "Designer" in said or said.startswith(KEPT) else said


KEPT = "Keep this version of "


def keep(file: Path, name: str) -> None:
    """Puts the agent's file as it is now in the repository on this computer: that file only, and nothing is sent anywhere."""
    place = _repository(file)
    if place is None:
        raise ValueError("This project isn't in a git repository, so there is nowhere to keep it.")
    repo, inside = place
    # Git itself says so: GitPython looks for the settings in fewer places than git does.
    known = all(repo.git.config("--get", f"user.{x}", with_exceptions=False) for x in ("name", "email"))
    # The same name as the project's first version, on a computer where git doesn't know who this is.
    me = () if known else ("-c", "user.name=Dagster Designer", "-c", "user.email=designer@dagsterlabs.com")
    try:
        repo.git.add("--", inside)
        if repo.git.status("--porcelain", "--", inside):
            repo.git.execute(["git", *me, "commit", "--only", "-m", f"{KEPT}{name}", "--", inside])
    except GitCommandError as e:
        raise ValueError(f"Git couldn't keep it. {str(e.stderr or '').replace('stderr:', '').strip()[:300]}") from e


def name_them(python: Path, folder: Path, each: list[dict[str, Any]]) -> list[str | None]:
    """What the runs with these settings say they are, by asking the project's own library. None: it can't tell."""
    env = read_env_file(folder)
    keys = [json.dumps([str(python), a, sorted(env.items())], sort_keys=True, default=str) for a in each]
    if new := [i for i, k in enumerate(keys) if k not in _names]:
        try:
            done = subprocess.run([str(python), str(SCRIPT)], cwd=str(folder), env={**project_subprocess_env(folder), **env}, input=json.dumps({"each": [each[i] for i in new]}, default=str),
                                  capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (subprocess.TimeoutExpired, OSError):
            return [_names.get(k) for k in keys]
        line = next((x for x in reversed(done.stdout.splitlines()) if x.startswith("@@VERSIONS ")), None)
        if line is None:
            return [_names.get(k) for k in keys]
        for i, found in zip(new, json.loads(line[len("@@VERSIONS "):])):
            _names[keys[i]] = version_of({"agentic_prompt_versions": json.dumps(found)}) if found else None
    return [_names.get(k) for k in keys]
