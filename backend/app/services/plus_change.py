"""Changing a code location that is live on Dagster+: a pull request on the repository it was deployed from.

Dagster+ says which repository and commit a code location came from, so nobody has to look that up. GitHub then builds the
pull request as a branch deployment, a full copy to try, and the live one only changes when the pull request is merged.
Everything goes through GitHub's API: no clone, and no sign-in left behind in one.
"""
import asyncio
import base64
import logging
import re
import time
import tomllib
import uuid
from pathlib import PurePosixPath
from typing import Any

import httpx
import yaml

from . import promotion_config
from .github_publish import _GITHUB, _LOCATIONS, _headers, _short
from .promotion_config import RepoMapping

logger = logging.getLogger(__name__)

LIBRARY = "dagster-community-components"
# The version of the library that has a part, for those that came after changes to repositories did.
_SINCE = {"answer_ratings": "0.10.337", "agent_memory_tools": "0.10.332"}
_LIBRARY_MODULE = "dagster_community_components"
_BRANCHES = """
query DesignerBranchDeployments {
  branchDeployments(limit: 40) { nodes { deploymentName branchDeploymentGitMetadata { branchName pullRequestUrl } } }
}
"""


class ChangeError(RuntimeError):
    """Said to the user as it is."""


async def _ask(project: Any, gql: str, deployment: str | None = None, variables: dict[str, Any] | None = None, timeout: float = 30) -> dict[str, Any]:
    from .dagster_plus_client import query
    from .dagster_plus_token import project_token
    return await query(project.dagster_plus_org or "", deployment or project.dagster_plus_deployment or "", project_token(project), gql, variables,
                       region=project.dagster_plus_region, timeout=timeout)


def github_repo(url: str | None) -> str | None:
    m = re.match(r"https://github\.com/([^/\s]+/[^/\s]+?)(?:\.git)?(?:/|$)", url or "")
    return m[1] if m else None


async def locations(project: Any, deployment: str | None = None) -> dict[str, dict[str, Any]]:
    """Each code location with its repository (None when it isn't on GitHub), its Python module and what is wrong with it, if anything."""
    data = await _ask(project, _LOCATIONS, deployment)
    out = {}
    for e in (data.get("workspaceOrError") or {}).get("locationEntries") or []:
        meta = {m["key"]: m["value"] for m in e.get("displayMetadata") or []}
        now = e.get("locationOrLoadError") or {}
        out[e["name"]] = {"repository": github_repo(meta.get("url")), "module": (meta.get("module_name") or meta.get("package_name") or "").split(".")[0],
                          "commit": meta.get("commit_hash"), "loaded": now.get("__typename") == "RepositoryLocation",
                          "problem": _short(now.get("message") or "") if now.get("__typename") == "PythonError" else None}
    return out


def closed(repo: str) -> str:
    """What to do when the GitHub sign-in doesn't show a repository. GitHub doesn't say whether it's the account or the app."""
    who = promotion_config.load()
    out = f"{repo}, which {who.github_login or 'your GitHub sign-in'} can't open. Sign in to GitHub with an account that can (Settings, GitHub)."
    if who.github_token_source == "github_app":
        out += f" If {who.github_login or 'this'} is the right account, Designer's GitHub app also has to be allowed for that repository: {promotion_config.ALLOW_URL}"
    return out


class GitHub:
    """The few calls a change needs, on one repository."""

    def __init__(self, repo: str, token: str | None = None):
        """`token` is a connection's own key, to use instead of the GitHub sign-in."""
        self.repo, self.token = repo, token or promotion_config.get_github_token()
        self.refused = (f"The key of this GitHub connection may not change {repo}. It needs permission to write contents and pull requests there."
                        if token else f"Your GitHub sign-in may not change {repo}. Sign in with an account that can (Settings, GitHub).")
        if not self.token:
            raise ChangeError("Sign in to GitHub first (Settings, GitHub), so the change can be sent as a pull request.")
        self.http = httpx.AsyncClient(timeout=30, headers=_headers(self.token))

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.http.aclose()

    async def call(self, method: str, path: str, **kw: Any) -> Any:
        try:
            r = await self.http.request(method, f"{_GITHUB}/repos/{self.repo}{path}", **kw)
        except httpx.HTTPError as e:
            raise ChangeError(f"GitHub couldn't be reached: {type(e).__name__}.") from None
        if r.status_code == 404 and method == "GET":
            return None
        if r.status_code in (401, 403, 404):
            raise ChangeError(self.refused)
        if r.status_code >= 300:
            raise ChangeError(f"GitHub didn't take the change (it answered {r.status_code}): {(r.json() or {}).get('message', '')[:300]}")
        return r.json() if r.content else {}

    async def files(self, ref: str) -> list[str]:
        tree = await self.call("GET", f"/git/trees/{ref}", params={"recursive": "1"})
        return [t["path"] for t in (tree or {}).get("tree") or [] if t["type"] == "blob"]

    async def read(self, path: str, ref: str) -> str | None:
        found = await self.call("GET", f"/contents/{path}", params={"ref": ref})
        return base64.b64decode(found["content"]).decode("utf-8") if isinstance(found, dict) and found.get("content") is not None else None

    async def commit(self, branch: str, start: str | None, files: dict[str, str | None], message: str) -> str:
        """One commit on `branch`, made from `start` when it doesn't exist yet. None takes a file away."""
        head = await self.call("GET", f"/git/ref/heads/{start or branch}")
        if head is None:
            raise ChangeError(f"{self.repo} has no branch '{start or branch}'.")
        parent = head["object"]["sha"]
        tree = await self.call("POST", "/git/trees", json={"base_tree": (await self.call("GET", f"/git/commits/{parent}"))["tree"]["sha"], "tree": [
            {"path": p, "mode": "100644", "type": "blob", **({"sha": None} if text is None else {"content": text})} for p, text in files.items()]})
        made = await self.call("POST", "/git/commits", json={"message": message, "tree": tree["sha"], "parents": [parent]})
        if start:
            await self.call("POST", "/git/refs", json={"ref": f"refs/heads/{branch}", "sha": made["sha"]})
        else:
            await self.call("PATCH", f"/git/refs/heads/{branch}", json={"sha": made["sha"]})
        return made["sha"]


def defs_folder(paths: list[str], module: str) -> str | None:
    """Where a code location's steps are: the defs folder inside its Python package."""
    folders = {str(PurePosixPath(*parts[: i + 1])) for parts in (PurePosixPath(p).parts for p in paths) for i, x in enumerate(parts[:-1])
               if x == "defs" and i and (not module or parts[i - 1] == module)}
    return min(folders, key=lambda f: (f.count("/"), f)) if folders else None


async def home_of(project: Any, location: str, deployment: str | None = None) -> RepoMapping:
    """The repository, branch and folder a code location's steps live in: as the user set it, or else as Dagster+ and GitHub tell."""
    saved = promotion_config.find_mapping(project.dagster_plus_org or "", location)
    if saved:
        return saved
    here = await locations(project, deployment)
    if location not in here:
        raise ChangeError(f"There is no code location called '{location}'. There are: {', '.join(sorted(here)) or 'none'}.")
    about = here[location]
    if not about["repository"]:
        raise ChangeError(f"Dagster+ doesn't say which GitHub repository '{location}' comes from, so it can't be changed from here.")
    async with GitHub(about["repository"]) as gh:
        info = await gh.call("GET", "")
        if info is None:
            raise ChangeError(f"'{location}' comes from {closed(about['repository'])}")
        folder = defs_folder(await gh.files(info["default_branch"]), about["module"])
    if not folder:
        raise ChangeError(f"{about['repository']} has no defs folder for '{location}', so its steps are written in Python and can't be changed from here.")
    return RepoMapping(org=project.dagster_plus_org or "", location=location, owner_repo=about["repository"], default_branch=info["default_branch"], defs_subdir=folder)


def _base(requirement: str) -> str:
    return re.split(r"[\s\[<>=!~;@]", requirement.strip(), maxsplit=1)[0].lower().replace("_", "-")


def _raised(have: str, wanted: str) -> str | None:
    """`have` from the version in `wanted` (name>=version) on, or None when it needs no change. One from an address is left alone."""
    from packaging.requirements import Requirement
    from packaging.version import Version
    least = next((Version(s.version) for s in Requirement(wanted).specifier if s.operator == ">="), None)
    now = Requirement(have)
    if least is None or now.url:
        return None
    if any(s.operator in (">=", ">", "==", "~=", "===") and Version(s.version.removesuffix(".*")) >= least for s in now.specifier):
        return None
    extras = "[" + ",".join(sorted(now.extras)) + "]" if now.extras else ""
    return f"{now.name}{extras}>={least}" + (f"; {str(now.marker).replace(chr(34), chr(39))}" if now.marker else "")


def with_requirements(pyproject: str, wanted: list[str]) -> str:
    """The same file with what is missing from its dependencies added, and those that allow an older version than one asked for with >= raised to it."""
    have = {_base(d): d for d in (tomllib.loads(pyproject).get("project") or {}).get("dependencies") or []}
    for w in wanted:
        if (old := have.get(_base(w))) and (raised := _raised(old, w)):
            pyproject = re.sub(rf"""(["']){re.escape(old)}\1""", lambda m, new=raised: f"{m[1]}{new}{m[1]}", pyproject, count=1)
    # Two parts may ask for the same package. The one that says which version counts.
    once: dict[str, str] = {}
    for w in wanted:
        if len(w) > len(once.get(_base(w), "")):
            once[_base(w)] = w
    new = [w for b, w in once.items() if b not in have]
    if not new:
        return pyproject
    out, done = re.subn(r"(?m)^(dependencies\s*=\s*\[)", lambda m: m[1] + "".join(f'\n    "{w}",' for w in new), pyproject, count=1)
    if not done:
        raise ChangeError("This project's pyproject.toml has no list of dependencies to add to.")
    tomllib.loads(out)
    return out


def _library_line(pyproject: str) -> str | None:
    have = (tomllib.loads(pyproject).get("project") or {}).get("dependencies") or [] if pyproject else []
    return next((d for d in have if _base(d) == _base(LIBRARY)), None)


def has_library(pyproject: str) -> bool:
    return _library_line(pyproject) is not None


def allows(pyproject: str, version: str) -> bool:
    """Whether the project's own line lets this version of the library in."""
    from packaging.requirements import Requirement
    line = _library_line(pyproject)
    return bool(line) and Requirement(line).specifier.contains(version, prereleases=True)


# The component library brings these itself.
_BROUGHT = {"dagster", "pandas", _base(LIBRARY)}


def packages_of(entry: dict[str, Any]) -> list[str]:
    """What a library part runs on. It says so in two places, and neither has everything."""
    said = [*((entry.get("dependencies") or {}).get("pip") or []), *((entry.get("agent_hints") or {}).get("requires_pip") or [])]
    first: dict[str, str] = {}
    for d in said:
        name = "scikit-learn" if _base(d) == "sklearn" else _base(d)
        if name not in _BROUGHT:
            first.setdefault(name, d if _base(d) == name else name)
    return list(first.values())


async def files_for_steps(gh: GitHub, home: RepoMapping, ref: str, steps: dict[str, tuple[str, dict[str, Any]]], packages: list[str] | None = None,
                          since: list[str] | None = None) -> dict[str, str]:
    """The files that add or change steps ({folder: (component id, settings)}). A library step needs the library, and what it runs on, in
    the project's dependencies; a project that has the library's installer lists it there instead. `packages`: others it needs.
    `since`: library versions that what is set here needs."""
    from . import genie_service
    catalog = {c["id"]: c for c in (await genie_service.fetch_manifest()).get("components") or [] if c.get("id")}
    paths = set(await gh.files(ref))
    files: dict[str, str] = {}
    installer = f"{home.defs_subdir}/community_component_installer/defs.yaml"
    listed = (yaml.safe_load(await gh.read(installer, ref) or "") or {}) if installer in paths else None
    needs = list(packages or [])
    for name, (component, settings) in steps.items():
        if component not in catalog:
            raise ChangeError(f"The list of the component library's parts on this computer doesn't have '{component}' yet. Try again in a few minutes.")
        entry = catalog[component]
        kind = f"{_LIBRARY_MODULE}.{str(entry.get('component_type') or '').split('.')[-1]}"
        files[f"{home.defs_subdir}/{name}/defs.yaml"] = yaml.safe_dump({"type": kind, "attributes": settings}, sort_keys=False, allow_unicode=True, width=120)
        needs += packages_of(entry)
        if listed is not None:
            names = listed.setdefault("attributes", {}).setdefault("components", [])
            if component not in names:
                names.append(component)
                files[installer] = yaml.safe_dump(listed, sort_keys=False, allow_unicode=True)
    if (listed is None and steps) or packages:
        folder = PurePosixPath(home.defs_subdir)
        toml = next((t for t in (str(p / "pyproject.toml") for p in folder.parents) if t in paths), None)
        if toml is None:
            raise ChangeError(f"{home.owner_repo} has no pyproject.toml above {home.defs_subdir}, so the component library can't be added to it.")
        before = await gh.read(toml, ref) or ""
        oldest = max([*(_SINCE[c] for c, _ in steps.values() if c in _SINCE), *(since or [])], key=lambda v: [int(n) for n in v.split(".")], default="")
        library = [f"{LIBRARY}>={oldest}" if oldest else LIBRARY] if listed is None and steps else []
        after = with_requirements(before, [*library, *needs])
        if after != before:
            files[toml] = after
    return files


async def send(home: RepoMapping, files: dict[str, str | None], title: str, body: str, *, gh: GitHub, base: str | None = None,
               number: int | None = None) -> dict[str, Any]:
    """Open a pull request with these files, or add them to the open one with this number."""
    from . import setting_versions
    if not files:
        raise ChangeError("There is nothing to change.")
    if number:
        pull = await gh.call("GET", f"/pulls/{number}")
        if pull is None or pull["state"] != "open" or (pull["head"].get("repo") or {}).get("full_name", "").lower() != gh.repo.lower():
            raise ChangeError(f"Pull request {number} of {gh.repo} isn't open any more. Leave it out to start a new one.")
        files, library = await setting_versions.bring_along(gh, pull["head"]["ref"], files)
        commit = await gh.commit(pull["head"]["ref"], None, files, title)
        return {"pull_request": pull["html_url"], "number": number, "branch": pull["head"]["ref"], "commit": commit, "library": library}
    base = base or home.default_branch
    files, library = await setting_versions.bring_along(gh, base, files)
    if library:
        body = f"{library}\n\n{body}"
    branch = f"designer/{re.sub(r'[^a-z0-9]+', '-', title.lower()).strip('-')[:40]}-{time.strftime('%Y%m%d')}-{uuid.uuid4().hex[:6]}"
    commit = await gh.commit(branch, base, files, title)
    pull = await gh.call("POST", "/pulls", json={"title": title, "body": body, "head": branch, "base": base})
    return {"pull_request": pull["html_url"], "number": pull["number"], "branch": branch, "commit": commit, "library": library}


_next_wake: dict[tuple[str, str], float] = {}
UNDERWAY = ("waiting", "building", "starting")


async def _wake(project: Any, deployment: str, location: str, commit: str) -> None:
    """Start the server of a copy that Dagster+ left without one. It can stay "loading" for good until somebody opens it or
    reloads it. Only some of Dagster+'s agents act on a reload, so it is asked again until one does. A copy that is starting is
    left alone, and so is one that was only just sent."""
    key, now = (deployment, commit), time.monotonic()
    if now < _next_wake.setdefault(key, now + 45):
        return
    _next_wake[key] = now + 60
    try:
        agents = (await _ask(project, "{ agents { codeServerStates { locationName status } } }", deployment)).get("agents") or []
        if not any(s["locationName"] == location for a in agents for s in a.get("codeServerStates") or []):
            await _ask(project, "mutation DesignerWake($name: String!) { reloadRepositoryLocation(repositoryLocationName: $name) { __typename } }",
                       deployment, {"name": location})
    except Exception as e:  # The sign-in may not be allowed to. It can still start by itself.
        logger.info("Could not wake %s in %s: %s", location, deployment, e)


async def progress(project: Any, location: str, repo: str, number: int) -> dict[str, Any]:
    """How a pull request is doing. state: waiting, building, starting, ready, failed, merged or closed."""
    async with GitHub(repo) as gh:
        pull = await gh.call("GET", f"/pulls/{number}")
        if pull is None:
            raise ChangeError(f"{repo} has no pull request {number}.")
        out = {"pull_request": pull["html_url"], "branch": pull["head"]["ref"]}
        if pull["state"] != "open":
            return {**out, "state": "merged" if pull.get("merged_at") else "closed"}
        commit = pull["head"]["sha"]
        try:
            runs = (await gh.call("GET", "/actions/runs", params={"head_sha": commit, "event": "pull_request"}) or {}).get("workflow_runs") or []
        except ChangeError:
            runs = None  # a sign-in may change code and not see builds; Dagster+ still tells when its copy is ready
    nodes = ((await _ask(project, _BRANCHES)).get("branchDeployments") or {}).get("nodes") or []
    name = next((n["deploymentName"] for n in nodes if (n.get("branchDeploymentGitMetadata") or {}).get("pullRequestUrl") == pull["html_url"]), None)
    now = (await locations(project, name)).get(location) if name else None
    if now and now["commit"] == commit:
        # What Dagster+ says counts, as with publishing: GitHub can call a deploy failed that is running after all.
        where = f"https://{project.dagster_plus_org}{'.eu' if project.dagster_plus_region == 'eu' else ''}.dagster.plus/{name}/locations/{location}"
        if now["loaded"]:
            return {**out, "state": "ready", "deployment": name, "open": where}
        if now["problem"]:
            return {**out, "state": "failed", "deployment": name, "reason": now["problem"], "details": where}
        await _wake(project, name, location, commit)
        # It is built, and only has no server yet. GitHub gives up waiting for that after an hour; the copy can still start.
        return {**out, "state": "starting", "deployment": name, "open": where}
    if runs is None:
        return {**out, "state": "building", "details": f"{pull['html_url']}/checks"}
    if not runs:
        return {**out, "state": "waiting"}
    bad = next((r for r in runs if r["status"] == "completed" and r["conclusion"] not in ("success", "skipped", "neutral")), None)
    return {**out, "state": "failed" if bad else "building", "details": (bad or runs[0])["html_url"]}


_watched: set[asyncio.Task] = set()


def see_through(project: Any, location: str, pull_request: str, minutes: int = 120) -> None:
    """Look after a new pull request's copy until it runs, whether or not anybody has its page open."""
    async def watch() -> None:
        repo, number = pull_request.removeprefix("https://github.com/").split("/pull/")
        until = time.monotonic() + minutes * 60
        while time.monotonic() < until:
            try:
                if (await progress(project, location, repo, int(number)))["state"] not in UNDERWAY:
                    return
            except Exception as e:  # A connection that drops for a moment.
                logger.info("Could not look at %s: %s", pull_request, e)
            await asyncio.sleep(20)

    task = asyncio.create_task(watch())
    _watched.add(task)
    task.add_done_callback(_watched.discard)


async def follow(project: Any, location: str, repo: str, number: int, minutes: int = 15) -> dict[str, Any]:
    until = time.monotonic() + minutes * 60
    while True:
        now = await progress(project, location, repo, number)
        if now["state"] not in UNDERWAY or time.monotonic() > until:
            return now
        await asyncio.sleep(10)
