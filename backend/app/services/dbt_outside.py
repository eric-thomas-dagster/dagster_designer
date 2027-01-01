"""dbt projects that don't live in the Dagster project that runs them. Two kinds: a folder somewhere else on this computer, which is read and
changed where it is, and a Git repository. Dagster copies a repository in by itself and replaces that copy on every refresh, so the copy is
only ever read: a change goes to the repository, as a pull request."""

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

import yaml

from ..core.project_files import SKIP_DIRS, find_files

_SKIP = SKIP_DIRS | {"target", "dbt_packages"}
_ROOT = re.compile(r"\{\{\s*project_root\s*\}\}")
_ENV = re.compile(r"""^\{\{\s*env(?:\.(\w+)|\(\s*['"](\w+)['"]\s*\))\s*\}\}$""")


class OutsideError(RuntimeError):
    """Said to the user as it is."""


@dataclass
class Repository:
    """A dbt project in a Git repository, as its step in the Dagster project names it."""
    url: str
    folder: str  # of the dbt project in the repository; "" at the top
    token: str | None = None
    profile: str | None = None
    target: str | None = None

    @property
    def state_key(self) -> str:
        return f"DbtProjectComponent[{self.url}]"  # the name Dagster keeps its copy under

    @property
    def github(self) -> str | None:
        found = re.match(r"(?:https?://(?:[^@/]*@)?|(?:ssh://)?git@)github\.com[/:]([^/\s]+/[^/\s]+?)(?:\.git)?/?$", self.url)
        return found[1] if found else None

    @property
    def shown(self) -> str:
        return re.sub(r"^(\w+://|git@)([^@/]*@)?", "", self.url).replace(":", "/", 1).removesuffix(".git")


def _project_of(defs_yaml: Path) -> Any:
    try:
        text = defs_yaml.read_text(encoding="utf-8")
        found = yaml.safe_load(text) if "DbtProjectComponent" in text else None
    except (OSError, UnicodeDecodeError, yaml.YAMLError):
        return None
    if not isinstance(found, dict) or "DbtProjectComponent" not in str(found.get("type")):
        return None
    return (found.get("attributes") or {}).get("project")


def _steps(root: Path) -> Iterator[tuple[Path, Any]]:
    for p in find_files(root, "defs.yaml", _SKIP):
        project = _project_of(p)
        if project:
            yield p, project


def folders(root: Path) -> dict[str, Path]:
    """{how its step names it: folder} of the dbt projects elsewhere on this computer that this project runs."""
    out: dict[str, Path] = {}
    for _, project in _steps(root):
        where = project.get("project_dir") if isinstance(project, dict) else project
        if not isinstance(where, str):
            continue
        named = re.sub(r"^\./", "", _ROOT.sub(".", where).replace("\\", "/")).rstrip("/")
        folder = (root / named).resolve() if "{{" not in named else None
        if folder and not folder.is_relative_to(root.resolve()) and folder not in out.values() and (folder / "dbt_project.yml").is_file():
            out[named] = folder
    return out


def repository(root: Path, rel: str) -> Repository | None:
    """The repository of the dbt project that is listed as `rel`, the folder of its step. None when it's a folder on this computer."""
    at = root / rel / "defs.yaml"
    project = _project_of(at) if at.is_file() else None
    if not isinstance(project, dict) or not project.get("repo_url"):
        return None
    given = {k: str(project[k]) for k in ("token", "profile", "target") if project.get(k)}
    return Repository(str(project["repo_url"]), str(project.get("repo_relative_path") or ".").strip("/").removeprefix("./").removesuffix("."), **given)


def copy_of(root: Path, rel: str) -> Path | None:
    """Dagster's own copy of a dbt project that lives in a repository, to read. None while Dagster hasn't made one."""
    repo = repository(root, rel)
    if not repo:
        return None
    for above in (root / rel).parents:
        kept = above / ".local_defs_state" / re.sub(r"[^A-Za-z0-9._-]", "__", repo.state_key) / "project" / repo.folder
        if (kept / "dbt_project.yml").is_file():
            return kept.resolve()
        if above == root:
            break
    return None


def folder_to_read(root: Path, rel: str) -> Path:
    """Where the files of a listed dbt project are, to read."""
    return copy_of(root, rel) or (root / rel).resolve()


def dbt_options(root: Path, rel: str) -> list[str]:
    """The profile and target a step asks for. dbt takes them from the command line."""
    repo = repository(root, rel)
    given = {"--profile": repo.profile, "--target": repo.target} if repo else {}
    return [x for flag, value in given.items() if value and "{{" not in value for x in (flag, value)]


def _key_of(root: Path, repo: Repository) -> str | None:
    """The step's own key for the repository, for somebody who isn't signed in to GitHub."""
    from . import promotion_config
    from .warehouse_recipe_service import read_env_file

    if promotion_config.get_github_token() or not repo.token:
        return None
    named = _ENV.match(repo.token.strip())
    return read_env_file(root).get(named[1] or named[2]) if named else None if "{{" in repo.token else repo.token


def _same(a: str | None, b: str | None) -> bool:
    return (a or "").replace("\r\n", "\n").strip() == (b or "").replace("\r\n", "\n").strip()


async def send_model(root: Path, rel: str, file: str, text: str, name: str, *, was: str | None = None, about: str = "") -> dict[str, Any]:
    """A pull request that puts a model in the repository of its dbt project. `file`: in the dbt project. `was`: the text it replaces, as
    Dagster's copy has it; None for a new model. While an earlier pull request for the model is open, the change joins that one."""
    from . import plus_change
    from .promotion_config import RepoMapping

    repo = repository(root, rel)
    if not repo:
        raise OutsideError("This dbt project isn't in a repository of its own.")
    if not repo.github:
        raise OutsideError(f"Designer can only send changes to GitHub, and this dbt project is at {repo.shown}. Add the model there yourself.")
    path = "/".join(x for x in (repo.folder, file) if x)
    title = f"dbt model {name}"
    try:
        async with plus_change.GitHub(repo.github, _key_of(root, repo)) as gh:
            about_repo = await gh.call("GET", "")
            if about_repo is None:
                raise OutsideError(f"GitHub doesn't show {repo.github} to your sign-in. Sign in with an account that can see it (Settings, GitHub).")
            base = about_repo["default_branch"]
            pulls = await gh.call("GET", "/pulls", params={"state": "open", "base": base, "per_page": "100"}) or []
            # One from a fork can have the same title, and it isn't ours to add to.
            waiting = next((p for p in pulls if p["title"] == title and p["head"]["ref"].startswith("designer/")
                            and ((p["head"].get("repo") or {}).get("full_name") or "").lower() == repo.github.lower()), None)
            if not waiting:
                there = await gh.read(path, base)
                if was is None and there is not None:
                    raise OutsideError(f"{repo.github} already has a model called {name}. Get the latest version to see it here, or pick another name.")
                if was is not None and there is None:
                    raise OutsideError(f"{name} isn't in {repo.github} any more. Get the latest version first.")
                if was is not None and not _same(there, was):
                    raise OutsideError(f"Somebody changed {name} in {repo.github} since Dagster last copied it. Get the latest version first, so "
                                       "their change isn't lost.")
            home = RepoMapping(org="", location=rel, owner_repo=repo.github, default_branch=base, defs_subdir="")
            sent = await plus_change.send(home, {path: text}, title, about, gh=gh, base=base, number=waiting["number"] if waiting else None)
    except plus_change.ChangeError as e:
        raise OutsideError(str(e)) from None
    return {**sent, "file": path, "base_branch": base, "added_to_open": bool(waiting)}


def get_latest(root: Path, rel: str, timeout: int = 600) -> None:
    """Has Dagster copy the repository again."""
    import subprocess

    from ..core.console_isolation import isolated_console_kwargs
    from ..core.uv_binary import project_subprocess_env, venv_bin_path

    repo = repository(root, rel)
    if not repo:
        raise OutsideError("This dbt project isn't in a repository of its own.")
    dg = venv_bin_path(root / ".venv", "dg")
    if not dg.exists():
        raise OutsideError("This project's packages aren't installed yet.")
    try:
        r = subprocess.run([str(dg), "utils", "refresh-defs-state", "--defs-state-key", repo.state_key], cwd=str(root), env=project_subprocess_env(root),
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, **isolated_console_kwargs())
    except subprocess.TimeoutExpired:
        raise OutsideError(f"{repo.shown} took too long to copy.") from None
    if r.returncode:
        said = re.sub(r"(https?://)[^/\s'\"@]+@", r"\1", r.stderr or r.stdout or "")
        why = next((line.strip(" │") for line in reversed(said.splitlines()) if re.search(r"fatal:|Error|Failed", line)), said.strip()[-300:])
        raise OutsideError(f"Dagster couldn't copy {repo.shown}: {why[:400]}")
