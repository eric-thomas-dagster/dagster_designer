"""Draft promotion — takes a stored Draft and lands it as a PR
against the customer's git repo.

Flow:
  1. Clone / refresh a local checkout of the target repo
  2. Create a branch `designer/promote-<draftid>-<timestamp>`
  3. Write the draft's YAML at the code location's defs/ subdir
  4. Commit + push
  5. Open a PR via GitHub REST

Configuration lives in env vars so the demo can point at any repo the
user has PAT access to. Defaults target hooli's public data-eng repo,
which is the one deployment (`christian/editable-components` branch)
that has app-managed component types available today.
"""
from __future__ import annotations

import re
import shutil
import time
import uuid
from pathlib import Path
from typing import Optional

import httpx
from git import Repo, GitCommandError

from ..core.config import settings
from ..services.project_service import project_service
from .drafts_service import Draft, update_draft
from . import promotion_config
from . import dagster_plus_preview_service
from . import plus_change


GITHUB_API = "https://api.github.com"


def _sanitize_folder(component_id: str) -> str:
    out = []
    for ch in component_id.lower():
        if ch.isalnum():
            out.append(ch)
        elif ch in ("_", "-"):
            out.append(ch)
        elif ch in ("[", "]", " "):
            out.append("_")
    return "".join(out).strip("_") or "component"


def _repos_root() -> Path:
    root = settings.data_dir / "promote-clones"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _clone_url(owner_repo: str) -> str:
    token = promotion_config.get_github_token()
    if not token:
        raise RuntimeError(
            "No GitHub token configured. Open the Drafts drawer and click the "
            "settings gear to add a personal access token (repo scope required)."
        )
    return f"https://{token}@github.com/{owner_repo}.git"


def _ensure_clone(owner_repo: str, base_branch: str) -> Repo:
    """Reuse a cached clone across promotions; fresh-fetch the base branch."""
    repo_name = owner_repo.replace("/", "__")
    repo_path = _repos_root() / repo_name
    if repo_path.exists() and (repo_path / ".git").exists():
        repo = Repo(repo_path)
        # Reset to a clean state on the base branch, then pull latest.
        try:
            repo.git.reset("--hard")
            repo.git.checkout(base_branch)
            repo.remotes.origin.pull()
        except GitCommandError:
            # If anything goes wrong (stale ref, upstream force-push),
            # nuke + re-clone rather than fight a corrupt local state.
            shutil.rmtree(repo_path, ignore_errors=True)
            repo = Repo.clone_from(_clone_url(owner_repo), repo_path, branch=base_branch)
        return repo
    return Repo.clone_from(_clone_url(owner_repo), repo_path, branch=base_branch)


async def _open_pr(owner_repo: str, head_branch: str, base_branch: str, title: str, body: str) -> str:
    """Open a pull request via GitHub REST. Returns the PR web URL."""
    token = promotion_config.get_github_token()
    async with httpx.AsyncClient(timeout=30.0) as client:
        r = await client.post(
            f"{GITHUB_API}/repos/{owner_repo}/pulls",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
            json={"title": title, "body": body, "head": head_branch, "base": base_branch},
        )
        if r.status_code >= 300:
            raise RuntimeError(f"GitHub PR create failed ({r.status_code}): {r.text[:400]}")
        return r.json().get("html_url", "")


async def _resolve_target_git_branch(
    dagster_plus_org: str,
    token: str,
    deployment_name: str | None,
    default_branch: str,
    region: str | None = None,
) -> str:
    """Which git branch should we PR into?

    - Long-lived deployment (or no deployment specified) → mapping's default_branch
    - Branch deployment → the git branch the BD is tracking (from Dagster+'s
      branchDeployments metadata). Christian's editable-components BD, for
      example, tracks the git branch `christian/editable-components`.

    If we can't determine the BD's git branch we fall back to default_branch
    with a warning printed to logs — better than opening PRs to the wrong branch.
    """
    if not deployment_name:
        return default_branch
    from .dagster_plus_client import query as dp_query, DagsterPlusError
    q = """
    query DeploymentBranch {
      currentDeployment {
        deploymentType
        branchDeploymentGitMetadata { branchName }
      }
    }
    """
    try:
        data = await dp_query(dagster_plus_org, deployment_name, token, q, region=region)
    except DagsterPlusError:
        print(f"[promote] Could not resolve git branch for {deployment_name!r}, using {default_branch!r}")
        return default_branch
    cur = data.get("currentDeployment") or {}
    if cur.get("deploymentType") != "BRANCH":
        return default_branch
    branch = ((cur.get("branchDeploymentGitMetadata") or {}).get("branchName")) or ""
    if not branch:
        print(f"[promote] BD {deployment_name!r} has no git branch metadata, using {default_branch!r}")
        return default_branch
    return branch


async def add_file_to_repo_via_pr(
    owner_repo: str,
    base_branch: str,
    file_relative_path: str,
    file_content: str,
    commit_message: str,
    pr_title: str,
    pr_body: str,
) -> dict:
    """Write a single new file into a repo and open a PR — the
    general-purpose version of promote_draft's git mechanics, for
    callers that just need "put this file in that repo, open a PR"
    without the component-installer/type-resolution machinery a Draft
    promote needs. First user: adding a dbt model to a REMOTE git dbt
    project (dagster_dbt.DbtProjectComponent's RemoteGitDbtProjectManager)
    that isn't colocated with the Dagster project at all — the existing
    add_dbt_model endpoint only knows how to write into this project's
    own local files.

    Refuses to overwrite an existing file, matching add_dbt_model's own
    local-write behavior.
    """
    repo = _ensure_clone(owner_repo, base_branch)
    repo_root = Path(repo.working_dir)

    target_path = (repo_root / file_relative_path).resolve()
    if not str(target_path).startswith(str(repo_root.resolve())):
        raise RuntimeError(f"{file_relative_path!r} escapes the repository root")
    if target_path.exists():
        raise RuntimeError(f"{file_relative_path} already exists in {owner_repo}@{base_branch}")

    ts = time.strftime("%Y%m%d-%H%M%S")
    short = uuid.uuid4().hex[:6]
    branch_name = f"designer/add-file-{ts}-{short}"
    repo.git.checkout("-b", branch_name)

    target_path.parent.mkdir(parents=True, exist_ok=True)
    target_path.write_text(file_content, encoding="utf-8")

    with repo.config_writer() as cfg:
        cfg.set_value("user", "name", "Dagster Designer")
        cfg.set_value("user", "email", "designer@dagsterlabs.com")
    repo.index.add([file_relative_path])
    repo.index.commit(commit_message)
    repo.remotes.origin.push(branch_name)

    pr_url = await _open_pr(owner_repo, branch_name, base_branch, pr_title, pr_body)
    return {"pr_url": pr_url, "branch": branch_name, "base_branch": base_branch, "file": file_relative_path}


async def promote_draft(project_id: str, draft: Draft, dagster_plus_org: str, token: str) -> dict:
    """Land a Draft as a PR against the customer's repo.

    The PR base branch depends on the draft's target deployment:
    long-lived → mapping.default_branch, branch deployment → the BD's
    tracked git branch. This keeps promote consistent with preview:
    if you previewed against christian's BD, your PR opens into
    christian's git branch, not into `master`.

    Returns `{ pr_url, branch, files_written, base_branch }`.
    """
    import yaml as _yaml

    project = project_service.get_project(project_id)
    home = await plus_change.home_of(project, draft.location_name, draft.deployment_name)
    base_branch = await _resolve_target_git_branch(
        dagster_plus_org, token, draft.deployment_name, home.default_branch, project.dagster_plus_region,
    )
    if draft.edit:
        return await _promote_edit(project_id, draft, home, base_branch)
    if draft.pieces:
        return await _promote_pieces(project_id, draft, home, base_branch)
    doc = _yaml.safe_load(draft.attributes) or {}
    if not isinstance(doc, dict):
        raise RuntimeError("This draft's settings can't be read. Open it and save it again.")
    attributes = dagster_plus_preview_service._normalize_asset_selection(doc.get("attributes") or {})
    component = await _library_component(draft.component_type)
    rewrote_type: str | None = None
    async with plus_change.GitHub(home.owner_repo) as gh:
        folder = f"{home.defs_subdir}/{_free_folder(draft, attributes, home.defs_subdir, await gh.files(base_branch))}"
        if component:
            files = await plus_change.files_for_steps(gh, home, base_branch, {folder.rsplit("/", 1)[-1]: (component, attributes)})
        else:
            # The customer's own component: Dagster+ knows it by another name than the one Python imports.
            kind = draft.component_type
            if draft.deployment_name:
                try:
                    kind = await dagster_plus_preview_service.resolve_defs_yaml_type(
                        project=project, base_deployment=draft.deployment_name, location_name=draft.location_name,
                        state_component_type=draft.component_type,
                    ) or kind
                except Exception as e:
                    print(f"[promote] type resolution errored (non-fatal): {e}")
            rewrote_type = kind if kind != draft.component_type else None
            files = {f"{folder}/defs.yaml": _yaml.safe_dump({**doc, "type": kind, "attributes": attributes}, sort_keys=False, allow_unicode=True)}
        sent = await plus_change.send(home, files, f"Add {folder.rsplit('/', 1)[-1]}", _pr_body(draft, list(files)), gh=gh, base=base_branch)

    resource_check: Optional[dict] = None
    if draft.deployment_name:
        try:
            from . import genie_service as _genie
            entry = next((c for c in ((await _genie.fetch_manifest()).get("components") or []) if c.get("id") == component), None) if component else None
            required = [c.split(":", 1)[1] for c in (entry or {}).get("consumes") or [] if isinstance(c, str) and c.startswith("resource:")]
            if required:
                resource_check = await dagster_plus_preview_service.check_resources_for_promote(
                    project=project, base_deployment=draft.deployment_name, location_name=draft.location_name, required_services=required,
                )
        except Exception as e:
            print(f"[promote] resource pre-check errored (non-fatal): {e}")

    # A preview put the draft in a deployment's own state. The pull request's code would then define it twice.
    cleared_state: Optional[dict] = None
    if draft.deployment_name:
        try:
            cleared_state = await dagster_plus_preview_service.clear_preview_state_for_draft(
                project=project, base_deployment=draft.deployment_name, location_name=draft.location_name, component_id=draft.component_id,
            )
        except Exception as e:
            print(f"[promote] state cleanup errored (non-fatal): {e}")

    update_draft(project_id, draft.id, status="promoted", promoted_pr_url=sent["pull_request"])
    return {
        "pr_url": sent["pull_request"],
        "branch": sent["branch"],
        "files_written": list(files),
        "owner_repo": home.owner_repo,
        "base_branch": base_branch,
        "cleared_state": cleared_state,
        "rewrote_type": {"from": draft.component_type, "to": rewrote_type} if rewrote_type else None,
        "resource_check": resource_check,
    }


async def _promote_edit(project_id: str, draft: Draft, home, base_branch: str) -> dict:
    """A change to some files, new ones where `before` is empty. Never over what somebody else wrote in them since."""
    files = draft.edit.get("files") or [draft.edit]
    async with plus_change.GitHub(home.owner_repo) as gh:
        for f in files:
            now = await gh.read(f["path"], base_branch)
            if (now is None and f["before"]) or (now or "").replace("\r\n", "\n") != f["before"].replace("\r\n", "\n"):
                raise RuntimeError(f"{f['path']} was changed on GitHub since you made this draft. Delete the draft and make it again.")
        sent = await plus_change.send(home, {f["path"]: f["after"] for f in files}, draft.title or f"Change {draft.component_id}",
                                      (f"{draft.edit['why']}\n\n" if draft.edit.get("why") else "") + f"```diff\n{draft.attributes}\n```\n\nSuggested with Dagster Designer. Dagster+ builds it as a branch deployment to try; merging makes it live.", gh=gh, base=base_branch)
    update_draft(project_id, draft.id, status="promoted", promoted_pr_url=sent["pull_request"])
    return {"pr_url": sent["pull_request"], "branch": sent["branch"], "files_written": [f["path"] for f in files], "owner_repo": home.owner_repo, "base_branch": base_branch,
            "cleared_state": None, "rewrote_type": None, "resource_check": None}


async def _promote_pieces(project_id: str, draft: Draft, home, base_branch: str) -> dict:
    """Components that go together (a job and what starts it), in one pull request, so the project never has only some of them."""
    from . import genie_service
    known = {c["id"] for c in (await genie_service.fetch_manifest()).get("components") or [] if c.get("id")}
    strange = [p["component_id"] for p in draft.pieces if p["component_id"] not in known]
    if strange:
        raise RuntimeError(f"Eric's component library has no {', '.join(strange)}.")
    async with plus_change.GitHub(home.owner_repo) as gh:
        taken = {p[len(home.defs_subdir) + 1:].split("/")[0] for p in await gh.files(base_branch) if p.startswith(f"{home.defs_subdir}/")}
        steps: dict[str, tuple[str, dict]] = {}
        for p in draft.pieces:
            first = _sanitize_folder(p["name"])
            name = next(n for n in (first, *(f"{first}_{i}" for i in range(2, 1000))) if n not in taken and n not in steps)
            steps[name] = (p["component_id"], p["attributes"])
        files = await plus_change.files_for_steps(gh, home, base_branch, steps)
        sent = await plus_change.send(home, files, f"Add {draft.title or draft.component_id}", _pr_body(draft, list(files)), gh=gh, base=base_branch)
    update_draft(project_id, draft.id, status="promoted", promoted_pr_url=sent["pull_request"])
    return {"pr_url": sent["pull_request"], "branch": sent["branch"], "files_written": list(files), "owner_repo": home.owner_repo, "base_branch": base_branch,
            "cleared_state": None, "rewrote_type": None, "resource_check": None}


async def _library_component(component_type: str) -> str | None:
    """The library component a draft uses, by whichever name: its id, a sandbox's copy of it, or its class in the library."""
    from . import genie_service
    catalog = {c["id"]: c for c in (await genie_service.fetch_manifest()).get("components") or [] if c.get("id")}
    parts = component_type.split(".")
    found = next((p for p in parts if p in catalog), None)
    if found is None and parts[0] in ("dagster_community_components", "dagster_component_templates"):
        found = next((i for i, c in catalog.items() if str(c.get("component_type") or "").split(".")[-1] == parts[-1]), None)
    return None if found == "community_component_installer" else found


def _free_folder(draft: Draft, attributes: dict, defs_subdir: str, paths: list[str]) -> str:
    """A folder of its own, named after what the step makes. Never one that is there already: that would replace somebody's step."""
    name = str(attributes.get("asset_name") or attributes.get("resource_key") or "")
    first = _sanitize_folder(re.sub(r"[^A-Za-z0-9_]+", "_", name) or draft.component_id)
    taken = {p[len(defs_subdir) + 1:].split("/")[0] for p in paths if p.startswith(f"{defs_subdir}/")}
    return next(n for n in (first, *(f"{first}_{i}" for i in range(2, 1000))) if n not in taken)


def _pr_body(draft: Draft, files: list[str]) -> str:
    return (
        f"## Component added via Dagster Designer\n\n"
        f"- **Type:** `{draft.component_type}`\n"
        f"- **Instance id:** `{draft.component_id}`\n"
        f"- **Target location:** `{draft.location_name}`"
        + (f" (deployment `{draft.deployment_name}`)" if draft.deployment_name else "")
        + "\n"
        f"- **Files:** {', '.join(f'`{f}`' for f in files)}\n\n"
        f"### defs.yaml\n\n"
        f"```yaml\n{draft.attributes}\n```\n\n"
        f"---\n"
        f"_Draft authored in [Dagster Designer](https://github.com/dagster-io/dagster) — "
        f"reviewed and shipped through your normal PR workflow._\n"
    )
