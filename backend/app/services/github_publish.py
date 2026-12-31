"""Publish a project to Dagster+ Serverless through GitHub: save it to a repository whose workflow builds and deploys it.

Dagster's own "deploy from this computer" command refuses to run on Windows, and packages for Linux are best built on
Linux anyway. The workflow is the one `dg plus deploy configure` writes, so it stays what Dagster supports.
"""
import asyncio
import base64
import os
import re
import subprocess
import tomllib
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpx

from ..core.console_isolation import isolated_console_kwargs
from ..core.uv_binary import project_subprocess_env, venv_bin_path
from . import plus_ready, system_tools

SECRET = "DAGSTER_CLOUD_API_TOKEN"
WORKFLOW = Path(".github/workflows/dagster-plus-deploy.yml")
_GITHUB = "https://api.github.com"
_NOT_ALLOWED = ("This GitHub sign-in may not set up automatic deploys (it needs to change workflows and repository secrets). "
                "In Settings, GitHub, choose “Use my GitHub CLI sign-in”, or paste a token with the repo and workflow scopes.")

CREATE_TOKEN = """
mutation CreateAgentToken($description: String) { createAgentToken(description: $description) { ... on DagsterCloudAgentToken { token } } }
"""


_AGENT = "query DagsterPlusAgentType { currentDeployment { agentType } }"


class PublishError(RuntimeError):
    """Says what went wrong in words for the person who clicked Publish."""


class LocationTaken(PublishError):
    """Another project may be behind that name."""


def can_deploy_from_here() -> bool:
    return os.name != "nt"


_NEEDS_TORCH = re.compile(r"(torch|transformers|sentence[-_]transformers)\b(?![-_])", re.I)
_SMALL_TORCH = """
# On Linux, torch without its graphics card software: Dagster+ has no such card, and this is a few GB less to install.
[[tool.uv.index]]
name = "pytorch-cpu"
url = "https://download.pytorch.org/whl/cpu"
explicit = true

[tool.uv.sources.torch]
index = "pytorch-cpu"
marker = "sys_platform == 'linux'"
"""


def _with_small_torch(text: str) -> str:
    """The free search models run on torch, which on Linux brings about 3 GB for graphics cards. Somebody who chose where torch comes from keeps that."""
    project = tomllib.loads(text)
    needs = [d.strip() for d in (project.get("project") or {}).get("dependencies") or []]
    uv = (project.get("tool") or {}).get("uv") or {}
    if not any(_NEEDS_TORCH.match(d) for d in needs) or "torch" in (uv.get("sources") or {}) or any("pytorch" in str(i.get("url")) for i in uv.get("index") or []):
        return text
    if not any(re.match(r"torch\b(?![-_])", d, re.I) for d in needs):  # uv only looks at where the project's own packages come from
        text = re.sub(r"(?m)^(dependencies\s*=\s*\[)", r'\1 "torch",', text, count=1)
    new = text.rstrip("\n") + "\n" + _SMALL_TORCH
    try:
        tomllib.loads(new)
    except tomllib.TOMLDecodeError:  # its uv settings are written in a way this can't be added to
        return text
    return new


def pack_again(root: Path) -> bool:
    """Before a published project is sent again: what steps added since need. True when its pyproject.toml changed."""
    path = root / "pyproject.toml"
    if not path.exists():
        return False
    before = path.read_text(encoding="utf-8")
    plus_ready.pack_files(root)
    now = path.read_text(encoding="utf-8")
    new = _with_small_torch(now)
    if new != now:
        path.write_text(new, encoding="utf-8")
    return new != before


def prepare_pyproject(root: Path, location: str | None = None) -> None:
    """Dagster+ needs `dagster-cloud` in the project; new projects don't have it. Without the extra, results saved on
    Serverless would quietly go to a disk that doesn't last.

    Serverless also puts its own protobuf 6 in front of the project's. Without the cap, a newer grpcio-health-checking is
    installed that refuses to start with it, and the deploy only fails after ten minutes of waiting."""
    path = root / "pyproject.toml"
    text = path.read_text(encoding="utf-8")
    project = tomllib.loads(text)
    needs = (project.get("project") or {}).get("dependencies") or []
    if not any(re.match(r"dagster[-_]cloud\b(?![-_])", d.strip(), re.I) for d in needs):
        text, n = re.subn(r"(?m)^(dependencies\s*=\s*\[)", r'\1 "dagster-cloud[serverless]",', text, count=1)
        if not n:
            raise PublishError("This project's pyproject.toml has no list of dependencies to add dagster-cloud to.")
    if not any(re.match(r"protobuf\b(?![-_])", d.strip(), re.I) for d in needs):
        text = re.sub(r"(?m)^(dependencies\s*=\s*\[)", r'\1 "protobuf<7",', text, count=1)
    if location and ((project.get("tool") or {}).get("dg") or {}).get("project", {}).get("code_location_name") != location:
        text = re.sub(r"(?m)^code_location_name\s*=.*\n", "", text)
        text = re.sub(r"(?m)^(\[tool\.dg\.project\][ \t]*\r?\n)", lambda m: f'{m[1]}code_location_name = "{location}"\n', text, count=1)
    text = _with_small_torch(text)
    tomllib.loads(text)
    path.write_text(text, encoding="utf-8")
    plus_ready.pack_files(root)


async def tools_for(project: Any) -> list[str]:
    """Programs its steps need that aren't Python packages, by the names components use."""
    from .genie_service import fetch_manifest
    if not project.components:
        return []
    kinds = {str(c.component_type).rsplit(".", 1)[-1] for c in project.components}
    needs = [f for c in (await fetch_manifest()).get("components", []) if str(c.get("component_type")).rsplit(".", 1)[-1] in kinds
             for f in ((c.get("dependencies") or {}).get("brew") or [])]
    return sorted(set(needs))


def with_tools(dockerfile: str, tools: list[str]) -> str:
    """The Dockerfile, with these programs in the image that runs. What is in it already isn't added again."""
    packages = [p for t in tools if not re.search(rf"\b{re.escape(p := system_tools.TOOLS[t][4] if t in system_tools.TOOLS else t)}(?![\w-])", dockerfile)]
    if not packages:
        return dockerfile
    last = list(re.finditer(r"(?mi)^FROM .*$", dockerfile))
    if not last:
        raise PublishError("The project's Dockerfile has no FROM line, so what its steps need couldn't be added.")
    add = f"\n# Programs the steps need\nRUN apt-get update && apt-get install -y --no-install-recommends {' '.join(packages)} && rm -rf /var/lib/apt/lists/*"
    return dockerfile[:last[-1].end()] + add + dockerfile[last[-1].end():]


def _set_fast(workflow: str, fast: bool) -> str:
    return re.sub(r'(?m)^(\s*ENABLE_FAST_DEPLOYS:\s*).*$', rf'\g<1>"{"true" if fast else "false"}"', workflow, count=1)


def write_docker_build(root: Path, org: str, region: str, deployment: str, branch: str, tools: list[str]) -> None:
    """Build an image instead of the quick way, which can only hold Python packages."""
    path, dockerfile, ignore = root / WORKFLOW, root / "Dockerfile", root / ".dockerignore"
    before = path.read_text(encoding="utf-8") if path.exists() else None
    if not dockerfile.exists():
        path.unlink(missing_ok=True)
        write_workflow(root, org, region, deployment, branch, fast=False)
        if not dockerfile.exists():
            raise PublishError("Setting up the image for Dagster+ failed: Dagster wrote no Dockerfile.")
        if before and f'DAGSTER_CLOUD_ORGANIZATION: "{org}"' in before and f'deployment: "{deployment}"' in before:
            path.write_text(before, encoding="utf-8")  # somebody may have changed it
    else:
        write_workflow(root, org, region, deployment, branch)
    path.write_text(_set_fast(path.read_text(encoding="utf-8"), False), encoding="utf-8")
    dockerfile.write_text(with_tools(dockerfile.read_text(encoding="utf-8"), tools), encoding="utf-8", newline="\n")
    # The build makes its own. The one next to it is for another computer, and would be copied over it.
    skipped = ignore.read_text(encoding="utf-8").splitlines() if ignore.exists() else []
    if ".venv" not in skipped:
        ignore.write_text("\n".join([*skipped, ".venv"]) + "\n", encoding="utf-8", newline="\n")


def write_workflow(root: Path, org: str, region: str, deployment: str, branch: str, fast: bool = True) -> None:
    """Dagster's own workflow, unless the project has one for this deployment already (somebody may have changed it).
    `fast`: Python packages only, ready in a minute or two. Otherwise it also writes a Dockerfile."""
    path = root / WORKFLOW
    if path.exists():
        now = path.read_text(encoding="utf-8")
        if f'DAGSTER_CLOUD_ORGANIZATION: "{org}"' in now and f'deployment: "{deployment}"' in now:
            return
    dg = venv_bin_path(root / ".venv", "dg")
    if not dg.exists():
        raise PublishError("This project isn't set up yet. Open it and let it finish, then publish again.")
    from .serverless_publish_service import detect_python_version
    python = detect_python_version(root)
    cmd = [str(dg), "plus", "deploy", "configure", "serverless", "--git-provider", "github", "--organization", org, "--deployment", deployment,
           "--python-version", python, "--git-root", str(root), "--pex-deploy" if fast else "--no-pex-deploy", "--yes"]
    if region == "eu":
        cmd += ["--url", f"https://{org}.eu.dagster.cloud"]
    done = subprocess.run(cmd, cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
                          stdin=subprocess.DEVNULL, env=project_subprocess_env(root), **isolated_console_kwargs())
    if done.returncode or not path.exists():
        raise PublishError("Setting up the automatic deploy failed: " + "\n".join((done.stderr or done.stdout or "").splitlines()[-6:]))
    text = path.read_text(encoding="utf-8")
    # The command writes its own idea of a Python version, whatever it's told.
    text = re.sub(r'PYTHON_VERSION: ".*?"', f'PYTHON_VERSION: "{python}"', text, count=1)
    if branch not in ("main", "master"):
        text = text.replace('- "main"', f'- "{branch}"', 1)
    path.write_text(with_room(text), encoding="utf-8")


_ROOM = """      # Big packages (machine learning, for one) can fill the disk of GitHub's machine while they are packed.
      - name: Make room on the disk
        if: runner.os == 'Linux'
        run: sudo rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc /usr/local/.ghcup || true

"""


def with_room(workflow: str) -> str:
    """Takes programs nobody needs here off the build machine first: with little left, packing stops without a reason to read."""
    first = re.search(r"(?m)^    steps:[ \t]*\n", workflow)
    return workflow if not first or "Make room on the disk" in workflow else workflow[:first.end()] + _ROOM + workflow[first.end():]


def _headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}


async def check_sign_in(http: httpx.AsyncClient, token: str) -> None:
    """Fail before anything is made, where GitHub tells what a sign-in may do. A fine-grained token doesn't tell."""
    r = await http.get(f"{_GITHUB}/user", headers=_headers(token))
    if r.status_code == 401:
        raise PublishError("GitHub doesn't accept this sign-in any more. Sign in again under Settings, GitHub.")
    scopes = {s.strip() for s in (r.headers.get("X-OAuth-Scopes") or "").split(",") if s.strip()}
    if scopes and not {"repo", "workflow"} <= scopes:
        raise PublishError(_NOT_ALLOWED)
    if token.startswith("ghu_"):
        found = await http.get(f"{_GITHUB}/user/installations", headers=_headers(token))
        given = [i.get("permissions") or {} for i in (found.json().get("installations") or [])] if found.status_code == 200 else []
        if not any(p.get("workflows") == "write" and p.get("secrets") == "write" for p in given):
            raise PublishError(_NOT_ALLOWED)


async def _give_secret(http: httpx.AsyncClient, token: str, repo: str, make: Callable[[], Awaitable[str]]) -> None:
    """The token the workflow deploys with, once per repository. GitHub only takes it encrypted with the repository's key."""
    base = f"{_GITHUB}/repos/{repo}/actions/secrets"
    if (await http.get(f"{base}/{SECRET}", headers=_headers(token))).status_code == 200:
        return
    key = await http.get(f"{base}/public-key", headers=_headers(token))
    if key.status_code != 200:
        raise PublishError(_NOT_ALLOWED)
    from nacl.public import PublicKey, SealedBox
    sealed = SealedBox(PublicKey(base64.b64decode(key.json()["key"]))).encrypt((await make()).encode("utf-8"))
    r = await http.put(f"{base}/{SECRET}", headers=_headers(token), json={"encrypted_value": base64.b64encode(sealed).decode("ascii"), "key_id": key.json()["key_id"]})
    if r.status_code not in (201, 204):
        raise PublishError(_NOT_ALLOWED if r.status_code in (403, 404) else f"GitHub didn't take the Dagster+ token (it answered {r.status_code}).")


def _repo_of(url: str) -> str | None:
    m = re.search(r"github\.com[/:]([^/]+/[^/]+?)(?:\.git)?/?$", url)
    return m[1] if m else None


def last_published(root: Path, org: str) -> str | None:
    """The deployment of this organization that the project's workflow sends it to."""
    try:
        now = (root / WORKFLOW).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    of = re.search(r'DAGSTER_CLOUD_ORGANIZATION: "(.+?)"', now)
    to = re.search(r'(?m)^\s*deployment: "(.+?)"', now)
    return to[1] if of and to and of[1].lower() == org.lower() else None


async def publish(target: Any, org: str, region: str, token: str, deployment: str, location: str, *, replace: bool = False,
                  send_keys: bool = False) -> dict[str, Any]:
    from . import mcp_tools, plus_keys, promotion_config
    from .dagster_plus_client import REPOSITORIES_QUERY, DagsterPlusError, query

    root = mcp_tools.project_service._get_project_dir(target).resolve()
    github = promotion_config.get_github_token()
    if not github:
        raise PublishError("Sign in to GitHub first.")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", location):
        raise PublishError("The name on Dagster+ can only have letters, digits, - and _.")
    try:
        found = await query(org, deployment, token, REPOSITORIES_QUERY, region=region)
    except DagsterPlusError as e:
        raise PublishError(f"Dagster+ didn't answer for the deployment '{deployment}': {str(e).replace(token, '***')}") from None
    there = {(n.get("location") or {}).get("name") for n in ((found.get("repositoriesOrError") or {}).get("nodes") or [])}
    if location in there and not replace and not (root / WORKFLOW).exists():
        raise LocationTaken(f"'{deployment}' already has a code location called '{location}'. Publishing replaces it.")

    try:
        kind = ((await query(org, deployment, token, _AGENT, region=region)).get("currentDeployment") or {}).get("agentType")
    except DagsterPlusError:
        kind = None  # it is told again when the deploy runs
    if kind == "HYBRID":
        raise PublishError(f"'{deployment}' is a Hybrid deployment: its code runs on your own servers, from a Docker image in your own registry. "
                           "Designer can only publish to Serverless so far.")
    tools = await tools_for(target)

    async def deploy_token() -> str:
        """One of its own, so that the workflow doesn't act as a person. Only an admin may make one; anybody else's own is used."""
        try:
            made = await query(org, deployment, token, CREATE_TOKEN, {"description": f"GitHub deploys of {target.name} (Dagster Designer)"}, region=region)
            return (made.get("createAgentToken") or {}).get("token") or token
        except DagsterPlusError:
            return token

    keys: dict[str, Any] = {}
    async with httpx.AsyncClient(timeout=30) as http:
        await check_sign_in(http, github)

        async def before(repo: Any) -> None:
            name = _repo_of(repo.remote("origin").url)
            if not name:
                raise PublishError("This project is saved somewhere other than GitHub, so GitHub can't deploy it.")
            await _give_secret(http, github, name, deploy_token)
            prepare_pyproject(root, location)
            if tools:
                await asyncio.to_thread(write_docker_build, root, org, region, deployment, repo.active_branch.name, tools)
            else:
                await asyncio.to_thread(write_workflow, root, org, region, deployment, repo.active_branch.name)
            # Before the push: the deploy it starts reads them.
            keys.update(await plus_keys.send(target, org, region, token, deployment, location, wanted=send_keys))

        sent = await mcp_tools.send_to_github(target, "Publish to Dagster+", before=before, undo=[WORKFLOW, *map(Path, ("pyproject.toml", "Dockerfile", "build.yaml", ".dockerignore"))])
    return {"repository": sent["repository"], "commit": sent["commit"], "code_location": location, "deployment": deployment, "organization": org,
            "region": region, "keys": keys}


_LOCATIONS = """
query DagsterPlusLocationErrors {
  workspaceOrError {
    ... on Workspace { locationEntries { name displayMetadata { key value } locationOrLoadError { __typename ... on PythonError { message } } } }
  }
}
"""


def _short(message: str) -> str:
    """What stopped it, out of a long report: the last error in the program's own output, or else the first line."""
    lines = [re.sub(r"^\d{4}-\d\d-\d\dT[\d:.]+Z ?", "", x).rstrip() for x in message.partition("\nWarning events:")[0].splitlines()]
    errors = [x for x in lines if re.match(r"[\w.]*(Error|Exception)\b", x)]
    return (errors[-1] if errors else next((x for x in lines if x), ""))[:600]


async def on_dagster_plus(org: str, region: str, token: str, deployment: str, location: str, commit: str) -> dict[str, Any]:
    """What Dagster+ says about a commit whose deploy failed on GitHub. A failed build never gets there. One that did can be running
    after all: GitHub gives up when it hears about a problem, which may be the last one of the version before."""
    from .dagster_plus_client import DagsterPlusError, query
    try:
        data = await query(org, deployment, token, _LOCATIONS, region=region)
    except DagsterPlusError:
        return {}
    for entry in (data.get("workspaceOrError") or {}).get("locationEntries") or []:
        meta = {m["key"]: m["value"] for m in entry.get("displayMetadata") or []}
        problem = entry.get("locationOrLoadError") or {}
        if entry["name"] == location and meta.get("commit_hash") == commit:
            if problem.get("__typename") == "RepositoryLocation":
                return {"state": "done"}
            if problem.get("__typename") == "PythonError":
                return {"reason": _short(problem.get("message") or "")}
    return {}


async def progress(repository: str, commit: str) -> dict[str, Any]:
    """How the deploy of one commit is going: waiting, running, done or failed, and where to look."""
    from . import promotion_config
    repo = _repo_of(repository)
    if not repo or not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise PublishError("There is no such deploy.")
    async with httpx.AsyncClient(timeout=20) as http:
        r = await http.get(f"{_GITHUB}/repos/{repo}/actions/runs", params={"head_sha": commit}, headers=_headers(promotion_config.get_github_token()))
    runs = [x for x in (r.json().get("workflow_runs") or []) if str(x.get("path", "")).startswith(WORKFLOW.as_posix())] if r.status_code == 200 else []
    if not runs:
        return {"state": "waiting", "url": f"https://github.com/{repo}/actions"}
    run = runs[0]
    state = "running" if run["status"] != "completed" else "done" if run["conclusion"] == "success" else "failed"
    return {"state": state, "url": run["html_url"]}
