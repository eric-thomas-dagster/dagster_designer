"""API endpoints for project management."""

import sys
import json
import re
import asyncio
import time
import os
import subprocess
from ..core.console_isolation import isolated_console_kwargs
from ..core.project_files import SKIP_DIRS, find_defs_dir, find_files
from pathlib import Path
from typing import Any, Literal

import httpx
from urllib.parse import urlencode
from fastapi import APIRouter, Depends, HTTPException, BackgroundTasks
from pydantic import BaseModel, Field

from ..models.project import (
    Project,
    ProjectCreate,
    ProjectUpdate,
    ProjectListResponse,
    ProjectSummaryListResponse,
    LateRule,
)
from ..core.uv_binary import venv_bin_path
from ..services.project_service import project_service
from ..services.asset_introspection_service import asset_introspection_service
from ..services.git_service import git_service
from ..services import dbt_outside, dbt_steps, promotion_config, step_settings
from ..services.dagster_plus_token import project_token as project_dagster_plus_token, token_to_store
from ..services.ingestion_history import row_count_from_metadata
from ..services.local_only import local_only, local_run_only

router = APIRouter(prefix="/projects", tags=["projects"])


# Tracks the background asset-generation step of _install_dependencies_and_generate_assets
# separately from dependency-status, which only covers `uv sync`. The frontend used to
# infer "asset generation is done" from heuristics on the saved project (node count,
# whether project.components was populated) polled on a short, arbitrary timer -- for a
# project whose first `dg list defs` has to build a dbt manifest from scratch, that step
# alone commonly takes 20-30+ seconds, well past any heuristic's grace period, causing a
# false "this project has no assets" conclusion before generation had actually finished.
# Polling this explicit status instead removes the guessing entirely.
_asset_generation_status: dict[str, dict[str, Any]] = {}


class CloneRepoRequest(BaseModel):
    """Request to clone a git repository."""
    git_repo: str
    git_branch: str = "main"


class CloneRepoResponse(BaseModel):
    """Response from cloning a repository."""
    project: Project
    repo_name: str


class ProjectImportRequest(BaseModel):
    """Request to import an existing Dagster project."""
    path: str = Field(..., description="Absolute path to existing Dagster project directory")


class ProjectsMigrateRequest(BaseModel):
    """Request to move or delete every project under the current projects
    folder, ahead of switching to a new one (desktop app's Settings >
    Projects folder)."""
    target_dir: str = Field(..., description="Destination folder (only used when action is 'move')")
    action: Literal["move", "delete"]


async def _install_dependencies_and_generate_assets(project: Project):
    """Install dependencies and then generate assets automatically."""
    # Designer's own work, but not a request, so the file watcher would take what it writes for someone else's edits.
    from ..services import project_watcher
    project_watcher.mark_busy([project.id])
    try:
        await _install_and_generate(project)
    finally:
        project_watcher.mark_done([project.id])
    if project_service.get_dependency_status(project.id)["status"] == "success":
        from ..services import spare_env
        project_dir = project_service._get_project_dir(project)
        await asyncio.to_thread(spare_env.precompile, project_dir)
        # Whoever made this project is adding their first steps now; filling the spare would compete with that.
        await asyncio.sleep(spare_env.WAIT_BEFORE_FILLING)
        await asyncio.to_thread(spare_env.freshen, project_service.projects_dir)


def _has_definitions(project_dir: Path, module: str) -> bool:
    """Whether anything has been put in the project's defs folder yet (True when it can't be told)."""
    defs = project_dir / "src" / module / "defs"
    if not defs.is_dir():
        return True
    return any(f.is_file() and f.name != "__init__.py" and f.suffix != ".pyc" for f in defs.rglob("*"))


async def _install_and_generate(project: Project):
    # Install dependencies first
    await project_service.install_dependencies_async(project)

    if not _has_definitions(project_service._get_project_dir(project), project_service.get_project_root_module(project)):
        # Brand new and empty: there is nothing to read, so don't make anyone wait for Dagster to say so.
        _asset_generation_status[project.id] = {"status": "success", "error": None, "node_count": 0}
        return

    # After dependencies are installed, regenerate assets
    print(f"[Background] Dependencies installed for {project.name}. Generating assets...")
    _asset_generation_status[project.id] = {"status": "generating", "error": None, "node_count": None}
    try:
        asset_introspection_service.clear_cache(project.id)
        asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project, recalculate_layout=True)

        # Save the generated assets to the project as it is now: something may have been added while this ran.
        project = project_service.get_project(project.id) or project
        project.graph.nodes = asset_nodes
        project.graph.edges = asset_edges
        project_service._save_project(project)

        print(f"[Background] ✅ Assets generated and saved for {project.name}: {len(asset_nodes)} nodes, {len(asset_edges)} edges")
        _asset_generation_status[project.id] = {"status": "success", "error": None, "node_count": len(asset_nodes)}
    except Exception as e:
        print(f"[Background] ❌ Failed to generate assets for {project.name}: {e}")
        _asset_generation_status[project.id] = {"status": "error", "error": str(e), "node_count": None}


@router.post("", response_model=Project, status_code=201)
async def create_project(project_create: ProjectCreate, background_tasks: BackgroundTasks):
    """Create a new pipeline project.

    NOTE: Project is returned immediately! Dependency installation and asset generation
    happen in the background. Use the /dependency-status endpoint to check progress.
    """
    try:
        project = await asyncio.to_thread(project_service.create_project, project_create)  # ~10s: keep answering meanwhile
    except ValueError as e:  # an address of a repository that isn't there
        raise HTTPException(status_code=400, detail=str(e)) from None

    # Return project immediately - dependencies will be installed and assets generated in background
    print(f"✅ Project created: {project.name}. Starting background dependency installation and asset generation...")

    # Start dependency installation and asset generation in background
    background_tasks.add_task(_install_dependencies_and_generate_assets, project)

    return project


class StarterCreate(BaseModel):
    """The browser's IANA time zone (Intl.DateTimeFormat().resolvedOptions().timeZone), so a starter's schedule runs at
    the hour the person reads on its card, not in UTC."""
    timezone: str | None = None


@router.post("/sample", response_model=Project, status_code=201)
async def create_sample_project(background_tasks: BackgroundTasks, body: StarterCreate | None = None):
    """Create the first-run sample project: a small offline pipeline (assets, a check, a schedule) so a new user has something real
    to open. Created like any project; the sample files are written before the background dependency install loads the definitions."""
    from ..services import sample_project_service as sample

    name = sample.unique_name([p.name for p in project_service.list_projects()])
    project = await asyncio.to_thread(project_service.create_project, ProjectCreate(name=name, description=sample.SAMPLE_DESCRIPTION))
    defs_dir = project_service._get_project_dir(project) / "src" / project_service.get_project_root_module(project) / "defs"
    sample.add_sample_files(defs_dir, body.timezone if body else None)
    project.graph.nodes, project.graph.edges = sample.preview()
    project_service._save_project(project)
    background_tasks.add_task(_install_dependencies_and_generate_assets, project)
    return project


@router.get("/starters")
async def list_starter_templates():
    """Outcome-based starter projects ("Daily sales summary", "Clean up a spreadsheet", ...) for the welcome screen."""
    from ..services import starter_templates_service as starters
    return {"starters": starters.list_starters()}


@router.post("/starters/{starter_id}", response_model=Project, status_code=201)
async def create_starter_project(starter_id: str, body: StarterCreate, background_tasks: BackgroundTasks):
    """Create a working project from a starter: community-library components reading sample data from a public URL, so
    it runs here right away and deploys to Dagster+ unchanged. Created like the sample project: files first, then the
    background install (which also installs the starter's packages, added to pyproject.toml here) loads the definitions."""
    from ..services import sample_project_service as sample
    from ..services import starter_templates_service as starters

    starter = starters.STARTERS.get(starter_id)
    if not starter:
        raise HTTPException(status_code=404, detail=f"Unknown starter '{starter_id}'")
    name = sample.unique_name([p.name for p in project_service.list_projects()], base=starter["project_name"])
    project = await asyncio.to_thread(project_service.create_project, ProjectCreate(name=name, description=starter["description"]))
    project_dir = project_service._get_project_dir(project)
    starters.add_packages(project_dir / "pyproject.toml")
    defs_dir = project_dir / "src" / project_service.get_project_root_module(project) / "defs"
    starters.add_starter_files(defs_dir, starter_id, body.timezone)
    # Register the files just written as the project's components. Without this the starter's steps reached the
    # canvas (from Dagster's own definitions) but Designer listed "No components added yet" and couldn't edit them.
    project = project_service.discover_components_for_project(project.id) or project
    # Its steps are known already: show them now instead of an empty canvas until everything is installed. The real
    # definitions replace these at the end of the background install.
    project.graph.nodes, project.graph.edges = starters.steps_preview(project.components)
    project_service._save_project(project)
    background_tasks.add_task(_install_dependencies_and_generate_assets, project)
    return project


class ComponentSourceYamlUpdate(BaseModel):
    """Request to patch a component instance's `attributes:` block directly
    in its own defs.yaml, for a project whose normal component-save path
    (regenerate YAML from Designer's own bookkeeping) is a no-op --
    imported projects, where that file is hand-written and Designer has no
    business regenerating it wholesale."""
    source_path: str = Field(..., description="'path/to/defs.yaml' or 'path/to/defs.yaml:line', as carried on a GraphNode's data.source")
    attributes: dict[str, Any] = Field(..., description="The full current attributes from the config form")
    original_attributes: dict[str, Any] = Field(default_factory=dict, description="Attributes as loaded, before this edit -- only keys that actually changed get written")
    # Settings to take out of the file again: undoing an edit that added them. Never set by an ordinary save.
    remove: list[str] = []


@router.put("/{project_id}/component-source-yaml", dependencies=[Depends(local_only)])
async def update_component_source_yaml(project_id: str, request: ComponentSourceYamlUpdate):
    """Patch just the changed top-level `attributes:` keys of a component
    instance directly in its own defs.yaml file, preserving everything
    else -- comments, key order, unrelated fields -- via ruamel.yaml's
    round-trip mode.

    This is deliberately narrow: it only rewrites keys that differ from
    `original_attributes`, and it replaces each changed key's value
    wholesale rather than trying to merge nested structures, so an edit
    inside a big nested field (e.g. a JSON-textarea edit to
    assets_by_item_name) loses comments WITHIN that one field but nothing
    else in the file. That's the same tradeoff the config modal's own
    nested-object editor already makes (raw JSON textarea), just carried
    through to the write.
    """
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project).resolve()
    file_path_str = request.source_path.split(":")[0]
    yaml_path = (project_dir / file_path_str).resolve()

    if not yaml_path.is_relative_to(project_dir):
        raise HTTPException(status_code=400, detail="Source path escapes the project directory")
    if yaml_path.suffix not in (".yaml", ".yml"):
        raise HTTPException(status_code=400, detail="Source path is not a YAML file")
    if not yaml_path.exists():
        raise HTTPException(status_code=404, detail=f"Source file not found: {file_path_str}")

    try:
        from ruamel.yaml import YAML
        yaml = YAML()
        yaml.preserve_quotes = True
        # Matches the "extra-indented dash" convention these hand-written
        # defs.yaml files use (mapping key at col N, list dash at N+2,
        # content at N+4) -- ruamel's own un-configured default is
        # "dash flush with the parent key," which round-trip mode doesn't
        # always override per-node, and re-indented an untouched nested
        # list on a real file when left unset. Confirmed live: without
        # this, saving an unrelated scalar field also silently reformatted
        # a completely different block-sequence field elsewhere in the
        # same file.
        yaml.indent(mapping=2, sequence=4, offset=2)
        yaml.width = 4096  # avoid ruamel re-wrapping long lines it never touched

        with open(yaml_path, encoding="utf-8") as f:
            doc = yaml.load(f)

        if doc is None or "attributes" not in doc:
            raise HTTPException(status_code=400, detail="This file has no 'attributes:' block to update")

        changed_keys = []
        for key, new_value in request.attributes.items():
            old_value = request.original_attributes.get(key)
            if new_value != old_value:
                doc["attributes"][key] = new_value
                changed_keys.append(key)
        for key in request.remove:
            if key in doc["attributes"]:
                del doc["attributes"][key]
                changed_keys.append(key)

        if changed_keys:
            with open(yaml_path, "w", encoding="utf-8") as f:
                yaml.dump(doc, f)

        return {"success": True, "changed_keys": changed_keys, "path": file_path_str}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to update {file_path_str}: {e}")


# ---------------------------------------------------------------------------
# Dagster+ (cloud) connections. A "Dagster+ project" is a project
# record with is_dagster_plus=True and a stored user token — no local
# codebase, no venv, no manifest. The tabs read from the deployment's
# GraphQL API instead of local files.
# ---------------------------------------------------------------------------

class ConnectDagsterPlusRequest(BaseModel):
    name: str                          # display name for the project card
    description: str | None = None
    org: str                           # subdomain (e.g. 'acme' or 'acme.dagster.plus')
    deployment: str = "prod"           # deployment name — usually 'prod'
    token: str = ""                    # Dagster+ user token (read scope is enough); blank = the signed-in account's
    region: str = "us"                 # 'us' or 'eu' -- picked once, up front, at connect time


class TestDagsterPlusDeploymentHint(BaseModel):
    """Lightweight deployment descriptor surfaced on Test-connection so
    the dialog can show users which deployments exist under the org.
    Same shape as DagsterPlusDeployment below -- kept as a separate type
    to avoid re-ordering that model above the ConnectDagsterPlusRequest."""
    deployment_name: str
    deployment_type: str | None = None
    deployment_status: str | None = None


class TestDagsterPlusResponse(BaseModel):
    ok: bool
    version: str | None = None
    detail: str | None = None
    # When deployment is left blank at test time, we enumerate the org's
    # full deployment list so the dialog can show what's available.
    # `default_deployment` is the org-level endpoint's redirect target
    # (see probe_default_deployment) -- deploymentType is 'PRODUCTION'
    # for every full deployment, so the list alone can't say which one
    # Dagster+ treats as default; the redirect can. This is also exactly
    # what connect_dagster_plus pins as the deployment when the field is
    # left blank, so what's shown here matches what "Connect" will do.
    deployments: list[TestDagsterPlusDeploymentHint] = []
    default_deployment: str | None = None


@router.post("/dagster-plus/test", response_model=TestDagsterPlusResponse)
async def test_dagster_plus_connection(request: ConnectDagsterPlusRequest):
    """Validate a Dagster+ connection without creating a project. Called
    by the connect dialog's "Test connection" button so users get an
    early ping/pong before we commit anything.

    On success, we also enumerate the org's deployments so the dialog
    can show users what's available, and resolve the org's actual
    default via the org-level endpoint's redirect target (see
    probe_default_deployment) -- deploymentType is 'PRODUCTION' for
    every full deployment, so the list alone can't tell us which one
    Dagster+ treats as default."""
    from ..services.dagster_plus_client import (
        query, DagsterPlusError, PING_QUERY, DEPLOYMENTS_QUERY, probe_default_deployment,
    )
    try:
        request = _with_signed_in_token(request)
    except HTTPException as e:
        return TestDagsterPlusResponse(ok=False, detail=str(e.detail))
    try:
        data = await query(request.org, request.deployment, request.token, PING_QUERY, region=request.region)
    except DagsterPlusError as e:
        # str(e) can contain non-ASCII characters that fail to encode
        # when the HTTP layer (or some downstream serializer) picks
        # ASCII. Sanitize eagerly so the dialog always shows readable
        # text instead of a coder-visible unicode escape crash.
        return TestDagsterPlusResponse(ok=False, detail=_safe(str(e)))
    except Exception as e:
        return TestDagsterPlusResponse(ok=False, detail=_safe(f"Unexpected error: {e}"))

    version = str(data.get("version") or "unknown")

    # Best-effort deployment enumeration. Runs at the org level (empty
    # deployment) so it works whether or not the user filled in a
    # specific one. Failure here is non-fatal -- the connection still
    # validated.
    deployments: list[TestDagsterPlusDeploymentHint] = []
    default_deployment: str | None = None
    try:
        dep_data = await query(request.org, "", request.token, DEPLOYMENTS_QUERY, region=request.region)
        for d in (dep_data.get("fullDeployments") or []):
            deployments.append(TestDagsterPlusDeploymentHint(
                deployment_name=d.get("deploymentName") or "",
                deployment_type=d.get("deploymentType"),
                deployment_status=d.get("deploymentStatus"),
            ))
    except Exception as e:
        # Not fatal -- ping succeeded, we just can't enrich.
        print(f"[dagster+] deployment enumeration during test failed: {e}", flush=True)

    # Resolve the org's actual default the same way connect_dagster_plus
    # does when the deployment field is left blank, so what this dialog
    # shows matches what "Connect" will actually pin.
    try:
        default_deployment = await probe_default_deployment(request.org, request.token, region=request.region)
    except Exception as e:
        print(f"[dagster+] default deployment probe failed: {e}", flush=True)

    return TestDagsterPlusResponse(
        ok=True,
        version=version,
        deployments=deployments,
        default_deployment=default_deployment,
    )


def _with_signed_in_token(request: ConnectDagsterPlusRequest) -> ConnectDagsterPlusRequest:
    """A blank token means "use the account signed in through the browser" (Settings / Sign in to Dagster+)."""
    if (request.token or "").strip():
        return request
    from .dagster_plus_auth import signed_in_account

    account = signed_in_account()
    if not account:
        raise HTTPException(status_code=400, detail="Sign in to Dagster+ or paste a user token.")
    org = request.org.strip() or account["organization"]
    return request.model_copy(update={"token": account["token"], "org": org, "region": request.region or account["region"]})


def _safe(s: str) -> str:
    """Best-effort ASCII sanitization for messages that flow through
    HTTP headers or ASCII-only encoders. Preserves human-readable
    punctuation by mapping curly quotes + em/en dashes to their ASCII
    equivalents, then drops anything else."""
    if not s:
        return s
    return (
        s.replace('—', '--')
         .replace('–', '-')
         .replace('‘', "'").replace('’', "'")
         .replace('“', '"').replace('”', '"')
         .replace('…', '...')
         .encode('ascii', 'ignore').decode('ascii')
    )


@router.post("/dagster-plus/connect", response_model=Project, status_code=201)
async def connect_dagster_plus(request: ConnectDagsterPlusRequest):
    """Create a new project record backed by a live Dagster+ deployment.
    Validates the token first via a ping query, resolves an explicit
    deployment to pin, then stores the connection metadata and returns
    the new project."""
    from ..services.dagster_plus_client import query, DagsterPlusError, PING_QUERY, probe_default_deployment

    request = _with_signed_in_token(request)
    # Verify the token round-trips before we persist anything.
    try:
        await query(request.org, request.deployment, request.token, PING_QUERY, region=request.region)
    except DagsterPlusError as e:
        raise HTTPException(status_code=400, detail=f"Couldn't connect to Dagster+: {e}")

    deployment = (request.deployment or "").strip() or None
    if not deployment:
        # User left the field blank -- resolve the org's actual default
        # via the org-level endpoint's redirect target (varies per org
        # -- e.g. hooli's is `data-eng-prod`, not `prod`) and PIN it,
        # rather than saving None. Saving None used to mean every
        # single later GraphQL call (assets, repos, schedules x N,
        # sensors x N) independently re-did this same redirect
        # round-trip from scratch, which was slow -- and the deployment
        # picker could only ever show a vague "org default" label
        # instead of the actual deployment name in use. Resolving once,
        # here, fixes both. If the org endpoint doesn't redirect (rare
        # -- e.g. some Hybrid setups), this falls back to None exactly
        # like before: still functional, just back to the slower,
        # per-query resolution.
        deployment = await probe_default_deployment(request.org, request.token, region=request.region)

    # Create a project record but flag it as a cloud connection.
    proj_create = ProjectCreate(
        name=request.name.strip() or f"{request.org} ({deployment or 'default'})",
        description=request.description,
    )
    project = project_service.create_project(proj_create)
    # Patch the extra Dagster+ fields directly on the stored project
    # since ProjectCreate doesn't carry them.
    project.is_dagster_plus = True
    project.dagster_plus_org = request.org.strip()
    project.dagster_plus_region = (request.region or "us").strip().lower()
    project.dagster_plus_deployment = deployment
    # The signed-in account's token stays in the environment (the OS keychain on the desktop), not in the project file.
    project.dagster_plus_token = token_to_store(project.dagster_plus_org, request.token)
    project_service._save_project(project)
    return _strip_token(project)


class UpdateDagsterPlusTokenRequest(BaseModel):
    token: str = ""
    # Use the signed-in Dagster+ account ("Sign in to Dagster+") instead of a pasted token: the project then stores none.
    use_account: bool = False


@router.put("/{project_id}/dagster-plus/token", response_model=Project)
async def update_dagster_plus_token(project_id: str, request: UpdateDagsterPlusTokenRequest):
    """Set/replace the Dagster+ token on an already-connected project.

    connect_dagster_plus only ever runs once, at project creation --
    there was no path to add or rotate a token afterward (confirmed:
    a project connected without one, or whose token later went stale,
    had no way back in short of deleting and recreating the whole
    project). Reuses the same org/deployment/region already stored so
    the user only has to paste the token itself.
    """
    from ..services.dagster_plus_client import query, DagsterPlusError, PING_QUERY

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not project.is_dagster_plus:
        raise HTTPException(status_code=400, detail="Not a Dagster+-connected project.")

    token = request.token.strip()
    if request.use_account:
        from ..services.dagster_plus_token import account_token_for
        token = account_token_for(project.dagster_plus_org) or ""
        if not token:
            raise HTTPException(status_code=400, detail=f"Sign in to Dagster+ as {project.dagster_plus_org} first.")
    if not token:
        raise HTTPException(status_code=400, detail="Token cannot be empty.")

    try:
        await query(
            project.dagster_plus_org or "",
            project.dagster_plus_deployment,
            token,
            PING_QUERY,
            region=project.dagster_plus_region or "us",
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=400, detail=f"Couldn't connect to Dagster+ with this token: {e}")

    project.dagster_plus_token = token_to_store(project.dagster_plus_org, token)
    project_service._save_project(project)
    return _strip_token(project)


def _strip_token(project: Project) -> Project:
    """Return a copy of the project with the Dagster+ token nulled out
    so it's never sent to the frontend. Modifying the instance in-place
    would leak into the on-disk copy on next save."""
    copy = project.model_copy(deep=True)
    copy.dagster_plus_token = None
    return copy


class DagsterPlusRunsResponse(BaseModel):
    runs: list[dict]
    total: int


class DagsterPlusDeployment(BaseModel):
    deployment_name: str
    deployment_id: str | None = None
    deployment_type: str | None = None
    deployment_status: str | None = None


class DagsterPlusDeploymentsResponse(BaseModel):
    current: str | None
    deployments: list[DagsterPlusDeployment]
    # Which of the above is the org's actual default (the /graphql
    # redirect target) -- lets the picker mark it with a "default" badge
    # instead of offering a separate, unnamed "org default" pseudo-entry.
    default_deployment: str | None = None


@router.get("/{project_id}/dagster-plus/deployments", response_model=DagsterPlusDeploymentsResponse)
async def list_dagster_plus_deployments(project_id: str):
    """List every deployment in the org so the ribbon picker can offer
    a switch. Reads at the org level (no deployment path in the URL)."""
    from ..services.dagster_plus_client import query, DagsterPlusError, DEPLOYMENTS_QUERY, probe_default_deployment
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    try:
        data = await query(
            project.dagster_plus_org or "",
            "",  # org-level endpoint
            project_dagster_plus_token(project),
            DEPLOYMENTS_QUERY,
            region=project.dagster_plus_region,
        )
    except DagsterPlusError as e:
        # Sanitize -- str(e) can contain em-dashes / curly quotes that
        # blow up when Starlette encodes them through downstream layers.
        raise HTTPException(status_code=502, detail=_safe(str(e)))
    except Exception as e:
        # Any other unexpected error surfaces as 500 to the frontend;
        # log the traceback here so we can debug from server logs
        # instead of a blind "Request failed with status code 500".
        import traceback
        print(f"[dagster+] list_deployments unexpected error: {e}\n{traceback.format_exc()}", flush=True)
        raise HTTPException(status_code=500, detail=_safe(f"Unexpected error listing deployments: {e}"))
    deps = [
        DagsterPlusDeployment(
            deployment_name=d.get("deploymentName") or "",
            # Dagster+ returns deploymentId as an int in newer schema
            # versions; our model types it as str | None so coerce.
            deployment_id=(str(d.get("deploymentId")) if d.get("deploymentId") is not None else None),
            deployment_type=d.get("deploymentType"),
            deployment_status=d.get("deploymentStatus"),
        )
        for d in (data.get("fullDeployments") or [])
    ]
    default_deployment: str | None = None
    try:
        default_deployment = await probe_default_deployment(
            project.dagster_plus_org or "", project_dagster_plus_token(project), region=project.dagster_plus_region,
        )
    except Exception as e:
        # Non-fatal -- the picker just won't show a "default" badge.
        print(f"[dagster+] default deployment probe failed during list: {e}", flush=True)
    return DagsterPlusDeploymentsResponse(
        current=project.dagster_plus_deployment,
        deployments=deps,
        default_deployment=default_deployment,
    )


class SwitchDeploymentRequest(BaseModel):
    deployment: str


def _forget_what_was_read(project_id: str) -> None:
    """Answers kept for a project are about the deployment it was on."""
    from ..services.asset_introspection_service import _assets_cache
    from .primitives import _definitions_cache
    for kept in (_definitions_cache, _assets_cache, _partition_info_cache, _partition_summary_cache):
        for key in [k for k in kept if project_id in k]:
            del kept[key]


@router.post("/{project_id}/dagster-plus/switch-deployment", response_model=Project)
async def switch_dagster_plus_deployment(project_id: str, request: SwitchDeploymentRequest):
    """Switch which Dagster+ deployment this project is pointed at.
    Refreshes project.graph from the new deployment before returning."""
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    try:
        deployment = (request.deployment or "").strip() or None
        if not deployment:
            # Same resolve-and-pin rule as connect_dagster_plus: don't
            # leave this None (which would mean re-resolving the org's
            # redirect target on every later query) -- pin the actual
            # deployment name now.
            from ..services.dagster_plus_client import probe_default_deployment
            deployment = await probe_default_deployment(
                project.dagster_plus_org or "", project_dagster_plus_token(project), region=project.dagster_plus_region
            )
        if deployment != project.dagster_plus_deployment:
            # Not the other deployment's assets under this one's name, if this one can't be read.
            from ..models.graph import PipelineGraph
            project.graph = PipelineGraph(nodes=[], edges=[])
            project.discovered_primitives = {"schedules": [], "sensors": [], "jobs": []}
            project.dagster_plus_graph_hydrated_at = None
            _forget_what_was_read(project_id)
        project.dagster_plus_deployment = deployment
        project_service._save_project(project)
        try:
            await _hydrate_cloud_graph(project, force=True)
            project.dagster_plus_last_error = None
        except Exception as e:
            # Non-fatal: hydrate can fail if the new deployment is bad;
            # we still want the picker to update the pinned choice so
            # the user can pick a different one without contorting. But
            # surface WHY so the UI doesn't just show an empty graph with
            # no explanation.
            import traceback
            print(f"[dagster+] hydrate after switch failed: {e}\n{traceback.format_exc()}", flush=True)
            project.dagster_plus_last_error = str(e)
        return _strip_token(project)
    except HTTPException:
        raise
    except Exception as e:
        import traceback
        print(f"[dagster+] switch_deployment unexpected error: {e}\n{traceback.format_exc()}", flush=True)
        raise HTTPException(status_code=500, detail=_safe(f"Failed to switch deployment: {e}"))


@router.get("/{project_id}/dagster-plus/runs", response_model=DagsterPlusRunsResponse)
async def get_dagster_plus_runs(project_id: str, limit: int = 25):
    """Latest run history from the deployment."""
    from ..services.dagster_plus_client import query, DagsterPlusError, RUNS_QUERY
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    try:
        data = await query(
            project.dagster_plus_org or "",
            project.dagster_plus_deployment or "",
            project_dagster_plus_token(project),
            RUNS_QUERY,
            variables={"limit": max(1, min(limit, 100))},
            region=project.dagster_plus_region,
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))
    node = data.get("runsOrError") or {}
    if node.get("__typename") == "PythonError":
        raise HTTPException(status_code=502, detail=f"Dagster+ error: {node.get('message')}")
    runs = []
    for r in (node.get("results") or []):
        stats = r.get("stats") or {}
        runs.append({
            "run_id": r.get("runId"),
            "status": r.get("status"),
            "pipeline_name": r.get("pipelineName"),
            "start_time": r.get("startTime"),
            "end_time": r.get("endTime"),
            "steps_succeeded": stats.get("stepsSucceeded"),
            "steps_failed": stats.get("stepsFailed"),
            "materializations": stats.get("materializations"),
        })
    return DagsterPlusRunsResponse(runs=runs, total=len(runs))


@router.get("/{project_id}/dependency-status")
async def get_dependency_status(project_id: str):
    """Get the dependency installation status for a project.

    Returns:
        {
            "status": "idle" | "installing" | "success" | "error",
            "error": str | null
        }
    """
    status = project_service.get_dependency_status(project_id)
    return status


@router.get("/{project_id}/asset-generation-status")
async def get_asset_generation_status(project_id: str):
    """Get the status of the background asset-generation step that follows
    dependency installation for a project created from a git repo.

    Returns:
        {
            "status": "idle" | "generating" | "success" | "error",
            "error": str | null,
            "node_count": int | null
        }

    "idle" means this project never went through the automatic
    install-then-generate background flow (e.g. it was imported from a local
    path, or the backend restarted and lost in-memory status) -- callers
    should not treat that as "definitely no assets," just "nothing to wait on
    here."
    """
    return _asset_generation_status.get(project_id, {"status": "idle", "error": None, "node_count": None})


@router.post("/import", response_model=Project, status_code=201)
async def import_project(request: ProjectImportRequest):
    """Import an existing Dagster project from disk.

    This will:
    1. Validate the path is a valid Dagster project
    2. Copy the project to the projects directory
    3. Create a project record in the backend

    NOTE: Asset introspection is NOT performed during import to avoid timeouts.
    The frontend should call the regenerate-assets endpoint after import to discover assets.
    """
    try:
        project = project_service.import_project(request.path)

        # Return project immediately - assets will be generated by frontend calling regenerate-assets
        print(f"✅ Project imported: {project.name}. Frontend should call regenerate-assets to discover assets.")

        return project
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to import project: {str(e)}")


@router.post("/migrate-folder")
async def migrate_projects(request: ProjectsMigrateRequest):
    """Move or delete every project currently in the projects folder, ahead
    of the desktop app switching to a new one. Must be called BEFORE that
    switch happens -- it acts on whatever projects_dir this running backend
    is currently pointed at.
    """
    try:
        return project_service.migrate_projects(Path(request.target_dir), request.action)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to migrate projects: {str(e)}")


@router.get("/summary", response_model=ProjectSummaryListResponse)
async def list_projects_summary():
    """List all projects with minimal metadata (optimized for large lists).

    This endpoint is much faster than /projects for displaying project lists
    because it only loads essential metadata without graphs, components, etc.
    """
    projects = project_service.list_projects_summary()
    return ProjectSummaryListResponse(projects=projects, total=len(projects))


@router.get("", response_model=ProjectListResponse)
async def list_projects():
    """List all projects with full data."""
    projects = project_service.list_projects()
    return ProjectListResponse(projects=projects, total=len(projects))


def _project_file_version(project_id: str):
    """Changes whenever the stored project changes -- keys the large-project graph index cache."""
    try:
        st = project_service._get_project_file(project_id).stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _graph_index_for(project_id: str):
    from ..services import graph_index
    raw = project_service.get_raw_project_json(project_id)
    if raw is None:
        raise HTTPException(status_code=404, detail="Project not found")
    version, data = raw
    from ..models.graph import PipelineGraph
    return graph_index.get_index(project_id, version, lambda: PipelineGraph(**(data.get("graph") or {})))


def _lazy_project_view(project_id: str):
    """The project with its graph replaced by a group summary, if it is large enough to be served in pieces;
    None otherwise (the caller then takes the normal path). Works from the stored JSON directly so a 100k-asset
    project never has its graph turned into 100k pydantic nodes just to be thrown away."""
    from ..services import graph_index
    from ..models.graph import PipelineGraph
    raw = project_service.get_raw_project_json(project_id)
    if raw is None:
        return None
    version, data = raw
    if data.get("is_dagster_plus"):
        return None
    graph_dict = data.get("graph") or {}
    if graph_index.count_assets_raw(project_id, version, graph_dict) <= graph_index.LAZY_THRESHOLD:
        return None
    idx = graph_index.get_index(project_id, version, lambda: PipelineGraph(**graph_dict))
    project = Project(**{**data, "graph": {"nodes": [], "edges": []}})
    try:
        project.root_module = project_service.get_project_root_module(project)
    except Exception:
        project.root_module = project.directory_name
    project.graph = graph_index.lazy_graph(idx)
    return project


@router.get("/{project_id}/graph/groups/{group:path}")
async def get_graph_group(project_id: str, group: str):
    """One group's assets (in full) and every edge touching it -- what the UI loads when a group is expanded in
    a large project that is served in pieces."""
    from ..services import graph_index
    idx = await asyncio.to_thread(_graph_index_for, project_id)
    return graph_index.group_slice(idx, group)


@router.get("/{project_id}/graph-search")
async def search_graph_assets(project_id: str, q: str = "", group: str | None = None, kind: str | None = None,
                              offset: int = 0, limit: int = 100):
    """Page through a large project's assets by text / group / kind (the Catalog and asset search)."""
    from ..services import graph_index
    idx = await asyncio.to_thread(_graph_index_for, project_id)
    return graph_index.search_assets(idx, q=q, group=group, kind=kind, offset=max(0, offset), limit=max(1, min(limit, 500)))


_dep_jobs: dict[str, dict] = {}


async def _run_ensure_dependencies(project_id: str, project_dir: Path) -> None:
    from ..services.component_dependencies import ensure_dependencies, used_components
    from .templates_registry import _install_lock_for
    job = _dep_jobs[project_id]
    try:
        while job.pop("again", True):  # a step saved meanwhile may need more
            used = await asyncio.to_thread(used_components, project_dir)
            async with _install_lock_for(project_id):  # same lock installs hold: both rewrite pyproject.toml / the venv
                job["result"] = await asyncio.to_thread(ensure_dependencies, project_dir, {cid for cid, _ in used}, used)
            job.setdefault("again", False)
    except Exception as e:  # never leave a job 'running' forever
        job["result"] = {"checked": [], "installed": [], "failed": f"{type(e).__name__}: {str(e)[:200]}"}
    finally:
        job["state"] = "done"


def _install_for_saved_steps(project) -> None:
    """Start installing what the steps just saved need: the Map saves them without going through an install."""
    project_dir = project_service._get_project_dir(project)
    if project.is_dagster_plus or not project_dir.exists():
        return
    job = _dep_jobs.get(project.id)
    if job and job["state"] == "running":
        job["again"] = True
        return
    job = _dep_jobs[project.id] = {"state": "running", "result": None}
    job["task"] = asyncio.create_task(_run_ensure_dependencies(project.id, project_dir))


async def _packages_ready(project_id: str) -> None:
    """A run started right after a step was saved waits for that step's packages."""
    task = (_dep_jobs.get(project_id) or {}).get("task")
    if task and not task.done():
        await asyncio.wait([task])


@router.post("/{project_id}/ensure-dependencies")
async def ensure_project_dependencies(project_id: str):
    """Start installing the Python packages the project's community components need but its venv lacks (components
    installed as a package never had theirs installed). Returns IMMEDIATELY -- an install can take minutes, and a request held
    open that long ties up one of the UI's few connections, so every click behind it (a delete confirmation, say) sat waiting.
    Poll GET .../ensure-dependencies for the outcome. Idempotent: cheap when nothing is missing."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if project.is_dagster_plus:
        return {"state": "done", "result": {"checked": [], "installed": [], "failed": None}}
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")
    job = _dep_jobs.get(project_id)
    if not job or job["state"] != "running":
        job = _dep_jobs[project_id] = {"state": "running", "result": None}
        job["task"] = asyncio.create_task(_run_ensure_dependencies(project_id, project_dir))
    return {"state": job["state"], "result": job["result"]}


@router.get("/{project_id}/ensure-dependencies")
async def ensure_project_dependencies_status(project_id: str):
    job = _dep_jobs.get(project_id)
    if not job:
        return {"state": "idle", "result": None}
    return {"state": job["state"], "result": job["result"]}


@router.get("/{project_id}/asset-live-status")
async def get_asset_live_status(project_id: str):
    """Live per-asset status (stale / freshness / last run) for a LOCAL project.

    Split out of GET /projects/{id}: those lookups (a Dagster GraphQL query -- up to seconds for staleness --
    plus a subprocess that reads run history) used to run before EVERY project load returned, even though the
    stored project is a few KB. The UI now loads the project immediately (`live=false`) and merges this in
    when it arrives."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if project.is_dagster_plus:
        return {"statuses": {}}
    async def _safe(fn, label):
        try:
            await fn(project)
        except Exception as e:
            print(f"[local] {label} merge failed for {project.id}: {e}", flush=True)

    # Independent sources writing different fields -- run them side by side, not one after the other.
    async def _checks(p):
        from ..services.local_check_results import apply_to_asset_nodes
        await asyncio.to_thread(apply_to_asset_nodes, project_service._get_project_dir(p), p.graph.nodes if p.graph else [])

    await asyncio.gather(_safe(_merge_local_asset_status, "asset status"), _safe(_merge_local_last_run_status, "last-run-status"), _safe(_checks, "check results"))
    statuses: dict[str, dict] = {}
    for node in (project.graph.nodes if project.graph else []):
        if node.node_kind != "asset":
            continue
        d = {k: node.data[k] for k in ("stale_status", "freshness_status", "last_run_status") if node.data.get(k)}
        # The saved map only knows how a check went when the project was last read, not what a later run found.
        checks = {c["name"]: {"last_status": c["last_status"], "last_run_at": c.get("last_run_at")} for c in node.data.get("checks") or [] if c.get("name") and c.get("last_status")}
        if checks:
            d["check_results"] = checks
        if d:
            statuses[node.data.get("asset_key") or node.id] = d
    return {"statuses": statuses}


_LAST_MADE_QUERY = """
query DesignerLastMade($keys: [AssetKeyInput!]!) {
  assetsLatestInfo(assetKeys: $keys) { assetKey { path } latestRun { id status endTime } latestMaterialization { timestamp runId } }
}
"""


def _last_made(infos: list[dict]) -> dict[str, dict]:
    """{asset: {at, ok, run_id}}. `at` (seconds): when it was last made, None when it never was. `ok`: false when it was tried after that and failed."""
    out: dict[str, dict] = {}
    for info in infos:
        made, run = info.get("latestMaterialization") or {}, info.get("latestRun") or {}
        at = float(made["timestamp"]) / 1000 if made.get("timestamp") else None
        # A run can fail after making this one: only one that didn't make it says something about it.
        failed = run.get("status") == "FAILURE" and run.get("id") != made.get("runId")
        if at is None and not failed:
            continue
        out["/".join((info.get("assetKey") or {}).get("path") or [])] = {"at": at, "ok": not failed, "run_id": run.get("id") if failed else made.get("runId")}
    return out


async def _ask_last_made(project: Project, keys: list[str]) -> dict[str, dict] | None:
    """`_last_made` of these assets. None when Dagster didn't answer."""
    parts = await asyncio.gather(*(_run_dagster_graphql(project, _LAST_MADE_QUERY, {"keys": [{"path": k.split("/")} for k in keys[i:i + 1000]]}) for i in range(0, len(keys), 1000)))
    return None if any(p is None for p in parts) else _last_made([i for p in parts for i in p.get("assetsLatestInfo") or []])


_COLUMNS_QUERY = """query Columns($keys: [AssetKeyInput!]) {
  assetNodes(assetKeys: $keys) {
    assetKey { path }
    metadataEntries { ... on TableSchemaMetadataEntry { schema { columns { name } } } }
    assetMaterializations(limit: 1) { metadataEntries { ... on TableSchemaMetadataEntry { schema { columns { name } } } } }
  }
}"""


async def _columns_of(project, asset_keys: list[str]) -> dict[str, list[str]]:
    """What Dagster knows of the columns of these: from the last time each was made, or from its definition."""
    found = await _run_dagster_graphql(project, _COLUMNS_QUERY, {"keys": [{"path": k.split("/")} for k in asset_keys]})
    columns: dict[str, list[str]] = {}
    for node in (found or {}).get("assetNodes") or []:
        said = [*((node.get("assetMaterializations") or [{}])[0].get("metadataEntries") or []), *(node.get("metadataEntries") or [])]
        names = next(([c["name"] for c in e["schema"]["columns"]] for e in said if (e.get("schema") or {}).get("columns")), [])
        key = "/".join(node["assetKey"]["path"])
        columns[key] = names or columns.get(key, [])
    return columns


@router.get("/{project_id}/asset-columns")
async def get_asset_columns(project_id: str, asset_key: str):
    """The columns of a table or file as Dagster knows them: from the last time it was made, or from its definition."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return {"columns": (await _columns_of(project, [asset_key])).get(asset_key, [])}


@router.get("/{project_id}/last-made")
async def get_last_made(project_id: str):
    """When each asset was last made, for the catalog. Not `ready`: Dagster is still starting for a project on this computer."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    keys = list(dict.fromkeys(str(n.data["asset_key"]) for n in (project.graph.nodes if project.graph else []) if n.node_kind == "asset" and n.data.get("asset_key")))
    if not keys:
        return {"assets": {}, "ready": True}
    from ..services import remembered

    home = project_service._get_project_dir(project) / ".designer_dagster_home"
    mark = None if project.is_dagster_plus else await asyncio.to_thread(remembered.runs_mark, home)
    if mark and (kept := await asyncio.to_thread(remembered.recall, home, "last-made", keys)) is not None:
        return {"assets": kept, "ready": True}  # nothing has been made since
    found = await _ask_last_made(project, keys)
    if found is None:
        return {"assets": {}, "ready": False}
    if mark:
        await asyncio.to_thread(remembered.keep, home, "last-made", keys, found, mark)
    return {"assets": found, "ready": True}


@router.get("/{project_id}/folder")
async def get_project_folder(project_id: str):
    """The project's folder on this machine, for "reveal in Finder" and "open in editor" in the desktop app.

    A Dagster+ project is a connection, not a folder, so it has none (404).
    """
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    folder = project_service._get_project_dir(project).resolve()
    if getattr(project, "is_dagster_plus", False) or not folder.is_dir():
        raise HTTPException(status_code=404, detail="This project has no folder on this machine")
    return {"path": str(folder)}


@router.get("/{project_id}", response_model=Project)
async def get_project(project_id: str, live: bool = True, lazy: bool = False):
    """Get a project by ID.

    For Dagster+ (cloud) projects we hydrate `project.graph` from the
    live GraphQL API before returning — so every existing frontend
    panel that reads project.graph (Assets tab, lineage, etc.) works
    against cloud data without needing a cloud-specific UI."""
    if lazy:
        # Very large project: answer with the group summary without ever materializing the whole graph.
        view = await asyncio.to_thread(_lazy_project_view, project_id)
        if view is not None:
            return view

    project = project_service.get_project(project_id)

    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    if project.is_dagster_plus:
        try:
            await _hydrate_cloud_graph(project)
            project.dagster_plus_last_error = None
        except Exception as e:
            # Non-fatal — return the last known graph if the cloud call fails,
            # but tell the frontend WHY so a stale/empty graph isn't silent.
            print(f"[dagster+] hydrate failed for {project.id}: {e}", flush=True)
            project.dagster_plus_last_error = str(e)
    else:
        try:
            from ..services.component_type_resolver import fill_missing_io
            await asyncio.to_thread(fill_missing_io, project_service._get_project_dir(project), project.graph.nodes)
        except Exception as e:
            print(f"[local] couldn't fill in step types for {project.id}: {e}", flush=True)
    if live and not project.is_dagster_plus:
        try:
            await _merge_local_asset_status(project)
        except Exception as e:
            # Non-fatal -- the common case is no local dg dev running at
            # all (the user hasn't opened the Dagster UI for this project),
            # which just means no stale/freshness lens data this request.
            print(f"[local] asset status merge failed for {project.id}: {e}", flush=True)
        try:
            # Deliberately separate from the call above, not chained onto
            # it -- _merge_local_asset_status returns early whenever no
            # dg dev webserver is running (the common case), which would
            # otherwise skip this too even though it doesn't need one at
            # all (reads .designer_dagster_home directly). Confirmed live
            # as a real bug: last_run_status never populated for a project
            # with a real, successful materialize on record, purely
            # because dg dev wasn't separately running for it.
            await _merge_local_last_run_status(project)
        except Exception as e:
            print(f"[local] last-run-status merge failed for {project.id}: {e}", flush=True)

    # Never leak the Dagster+ token to the frontend — server-side only.
    return _strip_token(project) if project.is_dagster_plus else project


def _parse_check_history_response(data: dict, monitor_id: str) -> list[dict]:
    """Shared parser for assetCheckExecutions -- same Dagster GraphQL
    shape whether it came from Dagster+ or a local `dagster dev`
    instance, so cloud and local both funnel through this."""
    from ..services.dagster_plus_client import numeric_metadata_value, normalize_metadata_entries
    from datetime import datetime, timezone

    events: list[dict] = []
    for exec_ in (data.get("assetCheckExecutions") or []):
        evl = exec_.get("evaluation") or {}
        ts_epoch = exec_.get("timestamp") or evl.get("timestamp")
        if ts_epoch is None:
            ts_iso = ""
        else:
            try:
                ts_iso = datetime.fromtimestamp(float(ts_epoch), tz=timezone.utc).isoformat()
            except Exception:
                ts_iso = str(ts_epoch)
        raw_metadata = evl.get("metadataEntries") if evl else None
        numeric = numeric_metadata_value(raw_metadata)
        event: dict = {
            "ts": ts_iso,
            "monitor_id": monitor_id,
            "kind": "asset_check",
            "status": (exec_.get("status") or "").lower() or "unknown",
            "message": evl.get("description") or ("This check couldn't run. Its run says why." if exec_.get("status") == "EXECUTION_FAILED" else None),
            "run_id": exec_.get("runId"),
            "metadata": normalize_metadata_entries(raw_metadata),
        }
        if numeric is not None:
            event["value"], event["value_label"] = numeric
        events.append(event)
    # Return chronological order to match local behavior.
    events.reverse()
    return events


async def _run_dagster_graphql(project: Project, query_str: str, variables: dict) -> dict | None:
    """Dispatch a Dagster GraphQL query to the right endpoint --
    Dagster+ for cloud projects, local `dg dev` (localhost:3000) for
    OSS. Returns the `data` dict on success, or None on any failure
    (network, timeout, non-2xx, GraphQL errors). Shared by
    `_asset_check_history` below and by assets.py's asset events/
    partitions/materializations endpoints."""
    if project.is_dagster_plus:
        from ..services.dagster_plus_client import query as dp_query
        try:
            return await dp_query(
                project.dagster_plus_org or "",
                project.dagster_plus_deployment or "",
                project_dagster_plus_token(project),
                query_str,
                variables=variables,
                region=project.dagster_plus_region,
                timeout=10.0,
            )
        except Exception as e:
            print(f"[monitors] cloud graphql failed for {project.id}: {e}", flush=True)
            return None
    # Local `dg dev` -- exposes the same GraphQL surface as Dagster+, so
    # the same queries just work, once resolved to the port it's
    # actually bound to (not necessarily 3000).
    from .runs import _run_local_query
    from .dagster_webserver import resolve_local_graphql_port
    try:
        port = await asyncio.to_thread(resolve_local_graphql_port, project.id)  # may look through every program that runs
        return await _run_local_query(port, query_str, variables)
    except Exception:
        # `dg dev` not running or unreachable -- caller falls back to
        # jsonl-based history for local.
        return None


async def _asset_check_history(project: Project, monitor_id: str, limit: int) -> list[dict]:
    """Fetch asset check execution history from Dagster's GraphQL --
    Dagster+ for cloud projects, local `dagster dev` for OSS. Same
    query shape either way (`assetCheckExecutions`), so the caller
    doesn't need to know which endpoint served the response.
    `monitor_id` is "<asset_key>::<check_name>"."""
    from ..services.dagster_plus_client import ASSET_CHECK_HISTORY_QUERY
    if '::' not in monitor_id:
        return []
    asset_key_str, check_name = monitor_id.rsplit('::', 1)
    asset_key = {"path": asset_key_str.split('/')}
    variables = {"assetKey": asset_key, "checkName": check_name, "limit": max(1, min(limit, 500)), "cursor": None}
    data = await _run_dagster_graphql(project, ASSET_CHECK_HISTORY_QUERY, variables)
    if data is None:
        return []
    return _parse_check_history_response(data, monitor_id)


_CLOUD_HYDRATE_TTL_SECONDS = 60
_cloud_refreshes: dict[str, asyncio.Task] = {}


def _cloud_graph_is_fresh(project: Project) -> bool:
    return bool(project.graph and project.graph.nodes and time.time() - (project.dagster_plus_graph_hydrated_at or 0) < _CLOUD_HYDRATE_TTL_SECONDS)


def _refresh_cloud_graph(project_id: str) -> asyncio.Task:
    """Read this project's deployment again, once at a time however many pages ask."""
    task = _cloud_refreshes.get(project_id)
    if task is None or task.done() or task.get_loop() is not asyncio.get_running_loop():
        async def run() -> None:
            project = project_service.get_project(project_id)
            if project:
                await _load_cloud_graph(project)
        task = _cloud_refreshes[project_id] = asyncio.create_task(run())
        # Whoever waits for it hears what went wrong. When nobody does, this keeps asyncio from complaining.
        task.add_done_callback(lambda t: t.cancelled() or t.exception())
    return task


async def _hydrate_cloud_graph(project: Project, force: bool = False) -> None:
    """Put the deployment's assets, checks, schedules and sensors in `project.graph`, in the shape local projects use.

    A large deployment takes 10 to 30 seconds to read, so what was read last is answered at once and, when it's older than
    `_CLOUD_HYDRATE_TTL_SECONDS`, read again in the background (`dagster_plus_refreshing` says so, and
    /dagster-plus/refresh waits for it). Only a deployment that was never read is waited for here, or `force`, for right
    after switching deployments."""
    if not project.dagster_plus_org or not project_dagster_plus_token(project):
        return
    if force or not (project.graph and project.graph.nodes):
        await _load_cloud_graph(project)
    project.dagster_plus_refreshing = not _cloud_graph_is_fresh(project)
    if project.dagster_plus_refreshing and project.graph.nodes:
        _refresh_cloud_graph(project.id)
    # The sandbox is a local subprocess whose state changes independently (e.g. right after a component install), so it's
    # merged in memory on every request and never saved.
    await _merge_sandbox_graph(project)


@router.post("/{project_id}/dagster-plus/refresh")
async def refresh_dagster_plus_graph(project_id: str):
    """Wait until what's saved about the deployment is up to date."""
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    if not _cloud_graph_is_fresh(project):
        try:
            await asyncio.shield(_refresh_cloud_graph(project_id))
        except Exception as e:
            print(f"[dagster+] refresh failed for {project_id}: {e}", flush=True)
            raise HTTPException(status_code=502, detail=str(e))
    return {"ok": True}


def _automation_links(raw_assets: list[dict], repos: list[dict]) -> tuple[list[dict], list[dict], dict[str, list[dict]], dict[str, list[dict]]]:
    """The deployment's schedules and sensors, and for each asset those that start or watch it.

    Dagster+ can say per asset what targets it, but that alone takes 10 seconds on a large deployment. Each schedule and sensor
    knows the assets or the jobs it starts, which comes to the same. An automation condition sensor names every asset of its
    code location, and only starts those with a condition."""
    in_job: dict[tuple, list[str]] = {}
    has_condition: set[str] = set()
    for a in raw_assets:
        key = "/".join((a.get("assetKey") or {}).get("path") or [])
        repo = a.get("repository") or {}
        for job in a.get("jobNames") or []:
            in_job.setdefault(((repo.get("location") or {}).get("name"), repo.get("name"), job), []).append(key)
        if a.get("automationCondition"):
            has_condition.add(key)
    schedules: list[dict] = []
    sensors: list[dict] = []
    schedules_of: dict[str, list[dict]] = {}
    sensors_of: dict[str, list[dict]] = {}

    def keys_of(found: dict | None) -> list[str]:
        return ["/".join(k.get("path") or []) for k in (found or {}).get("assetKeys") or []]

    for repo in repos:
        location, name = (repo.get("location") or {}).get("name") or "", repo.get("name") or ""

        def started(selection: dict | None, jobs: list[str | None]) -> list[str]:
            named = [k for job in jobs if job and not job.startswith("__") for k in in_job.get((location, name, job), [])]
            return list(dict.fromkeys(keys_of(selection) + named))

        where = {"repository": f"{location}::{name}", "code_location": location}
        for s in repo.get("schedules") or []:
            schedules.append({
                "name": s.get("name"), "cron": s.get("cronSchedule"), "timezone": s.get("executionTimezone") or "UTC",
                "description": s.get("description"), "status": (s.get("scheduleState") or {}).get("status"),
                "pipeline_name": s.get("pipelineName"), **where,
            })
            for k in started(s.get("assetSelection"), [s.get("pipelineName")]):
                schedules_of.setdefault(k, []).append({
                    "name": s.get("name"), "cron": s.get("cronSchedule"), "timezone": s.get("executionTimezone") or "UTC", "pipeline_name": s.get("pipelineName")})
        for s in repo.get("sensors") or []:
            watched = keys_of(s.get("metadata"))
            sensors.append({
                "name": s.get("name"), "description": s.get("description"), "sensor_type": s.get("sensorType"),
                "status": (s.get("sensorState") or {}).get("status"), "linked_asset_keys": watched, **where,
            })
            starts = started(s.get("assetSelection"), [t.get("pipelineName") for t in s.get("targets") or []])
            if s.get("sensorType") in ("AUTOMATION", "AUTO_MATERIALIZE"):
                starts = [k for k in starts if k in has_condition]
            for k in dict.fromkeys([*starts, *watched]):
                sensors_of.setdefault(k, []).append({"name": s.get("name"), "sensor_type": s.get("sensorType")})
    return schedules, sensors, schedules_of, sensors_of


async def _load_cloud_graph(project: Project) -> None:
    """Read the deployment and save what it holds. Assets, checks, and schedules with sensors are three queries at the same
    time; one query for all of it takes about twice as long."""
    from ..services.dagster_plus_client import query, ASSETS_QUERY, CHECKS_BY_ASSET_QUERY, AUTOMATIONS_QUERY
    from ..services import live_resources
    from ..models.graph import GraphNode, GraphEdge, PipelineGraph

    org = project.dagster_plus_org or ""
    dep = project.dagster_plus_deployment or ""
    tok = project_dagster_plus_token(project)
    reg = project.dagster_plus_region

    async def _or_none(gql: str, what: str) -> dict | None:
        try:
            return await query(org, dep, tok, gql, timeout=90.0, region=reg)
        except Exception as e:  # The map is still right without it, only less complete.
            print(f"[dagster+] {what} not read: {e}", flush=True)
            return None

    # Without the assets or their checks there is nothing right to show, so those raise and the caller says why.
    assets_data, checks_data, automations_data, resources_data = await asyncio.gather(
        query(org, dep, tok, ASSETS_QUERY, timeout=90.0, region=reg),
        query(org, dep, tok, CHECKS_BY_ASSET_QUERY, timeout=90.0, region=reg),
        _or_none(AUTOMATIONS_QUERY, "schedules and sensors"),
        _or_none(live_resources.RESOURCES_QUERY, "resources"),
    )
    raw_assets = assets_data.get("assetNodes") or []
    checks_of = {tuple((n.get("assetKey") or {}).get("path") or []): n.get("assetChecksOrError") for n in checks_data.get("assetNodes") or []}
    for a in raw_assets:
        a["assetChecksOrError"] = checks_of.get(tuple((a.get("assetKey") or {}).get("path") or []))
    resources_used = live_resources.used_by_asset(raw_assets, resources_data or {})
    resource_reaches = live_resources.reaches(resources_data or {})
    repos = ((automations_data or {}).get("repositoriesOrError") or {}).get("nodes")
    all_schedules, all_sensors, per_asset_schedules, per_asset_sensors = _automation_links(raw_assets, repos or [])
    if repos is None:
        # Not read this time: what was known before is nearer the truth than none at all.
        before = project.discovered_primitives or {}
        all_schedules, all_sensors = before.get("schedules") or [], before.get("sensors") or []
        for n in project.graph.nodes if project.graph else []:
            per_asset_schedules[n.data.get("asset_key")] = n.data.get("schedules") or []
            per_asset_sensors[n.data.get("asset_key")] = n.data.get("sensors") or []

    from datetime import datetime as _dt, timezone as _tz
    def _epoch_to_iso(ts) -> str | None:
        if ts is None:
            return None
        try:
            return _dt.fromtimestamp(float(ts), tz=_tz.utc).isoformat()
        except Exception:
            return None

    checks_by_asset: dict[str, list[dict]] = {}
    for node in raw_assets:
        key = "/".join(((node.get("assetKey") or {}).get("path") or []))
        if not key:
            continue
        chk_or = (node.get("assetChecksOrError") or {})
        if chk_or.get("__typename") == "AssetChecks":
            for c in (chk_or.get("checks") or []):
                last = c.get("executionForLatestMaterialization") or {}
                evl = last.get("evaluation") if last else None
                checks_by_asset.setdefault(key, []).append({
                    "name": c.get("name"),
                    "key": f"{key}::{c.get('name')}",
                    "description": c.get("description"),
                    "source": None,
                    "blocking": bool(c.get("blocking")),
                    "job_names": list(c.get("jobNames") or []),
                    "last_status": (last.get("status") if last else None),
                    # Dagster+ returns timestamp as a Unix-epoch float;
                    # convert to ISO-8601 UTC so the Monitor model's
                    # `last_run_at: str | None` accepts it.
                    "last_run_at": _epoch_to_iso(last.get("timestamp")) if last else None,
                    "last_severity": (evl.get("severity") if evl else None),
                    "last_success": (evl.get("success") if evl else None),
                })

    # Layout — longest-path layer assignment across the DAG so the
    # frontend has stable, readable coordinates.
    # Node IDs must be safe for the frontend, which normalizes edge
    # source/target by replacing '/' with '_'. If our node IDs contain
    # slashes, the normalization mismatches and edges get dropped
    # silently (React Flow can't find the target). Pre-sanitize here
    # so node.id and edge.source/target line up after the frontend's
    # own normalization pass.
    def _safe_id(raw: str) -> str:
        return raw.replace('/', '_').replace('.', '_')

    key_to_id: dict[str, str] = {}
    upstream: dict[str, list[str]] = {}
    for a in raw_assets:
        # Under assetNodes: assetKey + dependencyKeys live at the top
        # level of each node (no `definition` sub-object like
        # assetsOrError uses).
        key = "/".join(((a.get("assetKey") or {}).get("path") or []))
        if not key:
            continue
        key_to_id[key] = _safe_id(a.get("id") or key)
        upstream[key] = ["/".join(k.get("path") or []) for k in (a.get("dependencyKeys") or [])]

    depth: dict[str, int] = {}
    visiting: set[str] = set()

    def compute(k: str) -> int:
        if k in depth: return depth[k]
        if k in visiting: return 0
        visiting.add(k)
        ups = [u for u in upstream.get(k, []) if u in key_to_id]
        d = 0 if not ups else max(compute(u) for u in ups) + 1
        visiting.discard(k)
        depth[k] = d
        return d

    for k in key_to_id:
        compute(k)

    # Group keys by layer + sort so positions are deterministic.
    by_layer: dict[int, list[str]] = {}
    for k, d in depth.items():
        by_layer.setdefault(d, []).append(k)
    for arr in by_layer.values():
        arr.sort()

    X, Y = 260, 90
    nodes: list[GraphNode] = []
    # Kinds that should surface on the Ingestions tab. The existing
    # IngestionsPanel matches on component_type substrings, so we
    # synthesize a matching type for cloud sources so those assets
    # appear where users expect them.
    _INGESTION_KINDS = {
        'fivetran', 'airbyte', 'dlt', 'sling', 'stitch', 'meltano',
        'stripe', 'salesforce', 'hubspot', 'shopify', 'zendesk', 'jira',
        'slack', 'servicenow', 'workday', 'mailchimp', 'marketo',
        's3', 'gcs', 'adls', 'sftp', 'http', 'rest',
    }

    # Path-segment prefixes that read as "this is a raw/ingested stage" --
    # checked against EVERY segment of the asset key (not just the first
    # or last), since real-world keys put this anywhere: `RAW_DATA/orders`
    # (first segment, and "raw_data" not literally "raw"), `foo/stg_bar`
    # (last segment), `a/staging/b` (middle segment).
    _INGESTION_SEGMENT_HINTS = ("raw", "source", "src", "seed", "stg", "staging", "ingest", "landing", "bronze")

    def _segment_hints_ingestion(seg: str) -> bool:
        return seg in _INGESTION_KINDS or seg.startswith(_INGESTION_SEGMENT_HINTS)

    def _component_type_for(defn: dict, key: str, has_upstream: bool) -> str:
        """Give cloud assets a component_type that lines up with the
        heuristics existing frontend panels rely on.

        Cast a wider net for ingestion-like assets:
          • computeKind matches a known ingestion tool (fivetran /
            airbyte / dlt / s3 / stripe / ...)
          • any segment of the asset key looks like a raw / source /
            staging stage (raw_data/orders, foo/stg_bar, a/staging/b, ...)
          • description mentions "ingest" / "raw source" / "external source"
          • the asset has NO upstream in this deployment AND its group
            name reads the same way (leaf sources like external API
            pulls or Snowflake raw tables)
        """
        kind = (defn.get("computeKind") or "").lower()
        desc = (defn.get("description") or "").lower()
        key_l = (key or "").lower()
        group = ((defn or {}).get("groupName") or "").lower()
        looks_source = (
            kind in _INGESTION_KINDS
            or any(_segment_hints_ingestion(seg) for seg in key_l.split('/') if seg)
            or "ingest" in desc or "raw source" in desc or "external source" in desc or "raw table" in desc
            or (not has_upstream and group and _segment_hints_ingestion(group))
        )
        if looks_source:
            k = kind or "cloud_source"
            return f"dagster_plus.{k}_ingest"
        return "dagster_plus.CloudAsset"

    # Fast key → assetNode index so the layered layout loop doesn't
    # do a linear scan per position.
    assets_by_key = {"/".join(((a.get("assetKey") or {}).get("path") or [])): a for a in raw_assets}

    for layer in sorted(by_layer.keys()):
        for i, key in enumerate(by_layer[layer]):
            a = assets_by_key.get(key) or {}
            # assetNodes flattens definition fields to the top level.
            defn = a
            code_location = ((defn.get("repository") or {}).get("location") or {}).get("name") or None

            # Normalize the two possible internalFreshnessPolicy shapes
            # (a GraphQL union: TimeWindowFreshnessPolicy | CronFreshnessPolicy)
            # into one flat dict so the frontend doesn't need to branch on
            # __typename. None when the asset has no freshness policy set.
            freshness_policy = None
            ifp = defn.get("internalFreshnessPolicy")
            if ifp:
                kind = ifp.get("__typename")
                if kind == "TimeWindowFreshnessPolicy":
                    freshness_policy = {
                        "type": "time_window",
                        "fail_window_seconds": ifp.get("failWindowSeconds"),
                        "warn_window_seconds": ifp.get("warnWindowSeconds"),
                    }
                elif kind == "CronFreshnessPolicy":
                    freshness_policy = {
                        "type": "cron",
                        "deadline_cron": ifp.get("deadlineCron"),
                        "lower_bound_delta_seconds": ifp.get("lowerBoundDeltaSeconds"),
                        "timezone": ifp.get("timezone"),
                    }
            freshness_status_info = defn.get("freshnessStatusInfo") or {}
            freshness_status = freshness_status_info.get("freshnessStatus")
            freshness_last_materialized = (freshness_status_info.get("freshnessStatusMetadata") or {}).get("lastMaterializedTimestamp")
            # Dagster+ marks connection/observed-only assets (e.g.
            # information_schema, external BigQuery tables) with
            # isExecutable=false + isMaterializable=false + empty
            # jobNames. Real, project-defined assets are the opposite.
            is_external = not (a.get("isExecutable") or a.get("isMaterializable")) and not (a.get("jobNames") or [])

            # Normalize dagster tags into two arrays:
            #  • kinds:  everything under dagster/kind/* (dbt, snowflake, bigquery, ...)
            #  • tags:   flat "key" or "key=value" list for filter chips
            raw_tags = a.get("tags") or []
            kinds_from_tags: list[str] = []
            flat_tags: list[str] = []
            for t in raw_tags:
                k = (t.get("key") or "")
                v = (t.get("value") or "")
                if k.startswith("dagster/kind/"):
                    kinds_from_tags.append(k.rsplit("/", 1)[-1])
                elif k.startswith("dagster/"):
                    continue   # internal Dagster tags aren't user-actionable
                else:
                    flat_tags.append(f"{k}={v}" if v else k)

            # is_connection = a stricter classifier. Not every external
            # asset is a "connection" -- BI dashboards (Tableau/Looker/
            # Hex), orchestrator adapters (Airflow/dbt Cloud), and
            # cross-project Dagster refs all show up as external too,
            # and none of them are warehouse-catalog scrapes.
            #
            # We use a small allowlist of pure-storage kinds and flag
            # an asset as a connection only when EVERY kind it carries
            # is in that list. If any kind is something else (tableau,
            # airflow, dbt, python, sql, etc.), it's not a scrape.
            # This is much more defensible than trying to enumerate
            # every "compute" kind Dagster+ might emit.
            STORAGE_KINDS = {
                'snowflake', 'bigquery', 'databricks', 'redshift',
                'postgres', 'mysql', 'gcs', 's3', 'azureblob',
                'iceberg', 'duckdb', 'clickhouse', 'trino',
                'delta', 'unity', 'catalog',
            }
            path_parts = ((a.get("assetKey") or {}).get("path") or [])
            has_info_schema = any(p == 'information_schema' for p in path_parts)
            kinds_lower = [k.lower() for k in kinds_from_tags]
            only_storage_kinds = bool(kinds_lower) and all(k in STORAGE_KINDS for k in kinds_lower)
            # Top-level path segment tests. Dagster+ prefixes true
            # connection assets with the connection id; real Dagster
            # asset keys effectively never lead with these tokens.
            CONNECTION_TOP_PREFIXES = (
                'databricks', 'snowflake', 'bigquery', 'iceberg', 'redshift',
                'gcp_', 'aws_', 'azure_',
            )
            top_seg = (path_parts[0] if path_parts else '').lower()
            looks_like_connection_top = any(top_seg == p or top_seg.startswith(p) for p in CONNECTION_TOP_PREFIXES)
            # Hard override: any asset participating in lineage (has
            # upstream OR downstream dependencies) is definitely not a
            # warehouse scrape. Scrapes are terminal observations --
            # they don't reference or get referenced by project code.
            # Applied AFTER the positive tells so a definitive path like
            # 'Databricks/.../information_schema/x' still counts as a
            # connection when it's a true leaf.
            participates_in_lineage = (
                bool(a.get("dependencyKeys") or [])
                or bool(a.get("dependedByKeys") or [])
            )
            is_connection = (
                not participates_in_lineage
                and (
                    has_info_schema
                    or looks_like_connection_top
                    or (is_external and only_storage_kinds)
                )
            )
            # Connection source = the top-level path segment ("Databricks",
            # "GCP_SALESENG", ...). Used to group these in the catalog.
            connection_source = path_parts[0] if is_connection and path_parts else None
            # Owners → list of email/team strings
            owner_strs: list[str] = []
            for o in (a.get("owners") or []):
                if isinstance(o, dict):
                    owner_strs.append(o.get("email") or o.get("team") or "")
            # Column schema from asset metadata. Dagster+ surfaces column
            # info via TableSchemaMetadataEntry -- we pull it here so the
            # cloud dbt view can show the columns tab (and the schema
            # cache benefits the ComponentConfigModal column-picker too).
            cols_dict: dict[str, dict] = {}
            for me in (a.get("metadataEntries") or []):
                if me and me.get("__typename") == "TableSchemaMetadataEntry":
                    schema = me.get("schema") or {}
                    for c in (schema.get("columns") or []):
                        cn = c.get("name")
                        if not cn:
                            continue
                        cols_dict[cn] = {
                            "description": c.get("description") or None,
                            "data_type": c.get("type") or None,
                            "tests": [],
                        }
                    break  # first TableSchema entry is authoritative
            nodes.append(GraphNode(
                id=key_to_id[key],
                type="asset",
                node_kind="asset",
                data={
                    "label": key.split("/")[-1] or key,
                    "asset_key": key,
                    "name": key,
                    "description": defn.get("description") or "",
                    "group_name": defn.get("groupName"),
                    "code_location": code_location,
                    "freshness_policy": freshness_policy,
                    "freshness_status": freshness_status,
                    "freshness_last_materialized": freshness_last_materialized,
                    "owners": owner_strs,
                    "kinds": kinds_from_tags or ([defn.get("computeKind")] if defn.get("computeKind") else []),
                    "tags": flat_tags,
                    "is_executable": bool(defn.get("isExecutable")) if defn else False,
                    "is_materializable": bool(defn.get("isMaterializable")),
                    "is_observable": bool(defn.get("isObservable")),
                    "is_external": is_external,
                    "is_connection": is_connection,
                    "connection_source": connection_source,
                    "automation_condition": None,
                    "deps": upstream.get(key, []),
                    "checks": checks_by_asset.get(key, []),
                    "jobs": [],
                    # Attach ALL schedules/sensors to every asset for cloud —
                    # coarser than we'd like but the GraphQL response
                    # doesn't tell us which assets each schedule targets.
                    # Accurately-attributed schedules/sensors via
                    # assetNodes.targetingInstigators + sensor
                    # metadata.assetKeys (empty when the asset isn't
                    # a direct target of any schedule/sensor).
                    "schedules": per_asset_schedules.get(key, []),
                    "sensors": per_asset_sensors.get(key, []),
                    "component_icon": "cloud",
                    "component_attributes": {},
                    "component_type": _component_type_for(defn, key, bool(upstream.get(key))),
                    "component_id": "cloud",
                    "io_input_type": None,
                    "io_output_type": None,
                    "io_input_required": False,
                    "io_expected_columns": None,
                    "io_output_columns": list(cols_dict.keys()) if cols_dict else None,
                    "columns": cols_dict,
                    "io_compatible_upstream": None,
                    "source": None,
                    "is_partitioned": defn.get("isPartitioned", False),
                    "partition_config": defn.get("partitionDefinition"),
                    # What it signs in with or calls. Shown under its box.
                    "resources": resources_used.get(key, []),
                    "resource_reaches": {r: resource_reaches[r] for r in resources_used.get(key, []) if r in resource_reaches},
                    # Code location + repository the asset lives in.
                    # Powers the header code-location picker's filter
                    # so users can narrow the graph to just one location.
                    "location_name": (((defn.get("repository") or {}).get("location") or {}).get("name") or None),
                    "repository_name": ((defn.get("repository") or {}).get("name") or None),
                },
                position={"x": float(layer * X), "y": float(i * Y)},
                source_component="dagster_plus",
            ))

    edges: list[GraphEdge] = []
    for key, ups in upstream.items():
        for u in ups:
            if u not in key_to_id: continue
            edges.append(GraphEdge(
                id=f"{key_to_id[u]}__{key_to_id[key]}",
                source=key_to_id[u],
                target=key_to_id[key],
                source_handle=None,
                target_handle=None,
                is_custom=False,
            ))

    project.graph = PipelineGraph(nodes=nodes, edges=edges)

    # Persist schedules + sensors + jobs under discovered_primitives so
    # the Automation tab (PrimitivesManager) has data to render. Keep
    # the shape roughly parallel to what dg list defs returns locally.
    # Jobs: aggregate every distinct jobName referenced by an assetNode.
    # Dagster+'s GraphQL doesn't expose a jobsOrError at deployment
    # level in a way that gives us description / status, so we derive
    # the list from asset-to-job attribution instead. Better than
    # nothing and matches what users see in the Dagster+ UI.
    #
    # A job name is only unique WITHIN a code location -- e.g. Dagster's
    # own implicit "__ASSET_JOB" (or any user-chosen name reused across
    # repos) exists once per repository, all sharing the same name. Keyed
    # by name alone, this used to silently merge those into one entry
    # (wrong asset_keys attribution, and a code_location that read as
    # every location comma-joined once that field got added). Keying by
    # (location, name) keeps each repo's job as its own row, matching how
    # Dagster+'s own UI treats jobs as scoped to a single code location.
    seen_jobs: dict[tuple[str | None, str], dict] = {}
    for a in raw_assets:
        akey = "/".join(((a.get("assetKey") or {}).get("path") or []))
        a_location = ((a.get("repository") or {}).get("location") or {}).get("name") or None
        for jn in (a.get("jobNames") or []):
            # Dagster auto-creates an implicit job (name starts with "__",
            # e.g. "__ASSET_JOB") per repository to cover assets that
            # aren't wired into a real @job -- not something a user ever
            # created or would want to browse/launch, and since every
            # repo gets one under the same name, it was the single
            # biggest source of the name collision this function guards
            # against above. Matches the same skip in
            # get_job_insights_breakdown.
            if not jn or jn.startswith("__"):
                continue
            entry = seen_jobs.setdefault((a_location, jn), {"name": jn, "asset_keys": [], "code_location": a_location})
            if akey and akey not in entry["asset_keys"]:
                entry["asset_keys"].append(akey)
    project.discovered_primitives = {
        "schedules": all_schedules,
        "sensors": all_sensors,
        "jobs": list(seen_jobs.values()),
    }
    # When it finished, not when it began: reading a large deployment can take longer than it then counts as fresh.
    project.dagster_plus_graph_hydrated_at = time.time()

    # Saved so other endpoints (automations, monitors, dbt) can use it without asking again; each reads the project from
    # disk. This can have run for half a minute, so only what was read is written over what is there now, and nothing
    # at all when the project was pointed at another deployment in the meantime.
    now = project_service.get_project(project.id)
    if now is None or (now.dagster_plus_org, now.dagster_plus_deployment) != (project.dagster_plus_org, project.dagster_plus_deployment):
        return
    now.graph = project.graph
    now.discovered_primitives = project.discovered_primitives
    now.dagster_plus_graph_hydrated_at = project.dagster_plus_graph_hydrated_at
    try:
        project_service._save_project(now)
    except Exception as e:
        print(f"[dagster+] save after hydrate failed: {e}", flush=True)


async def _merge_sandbox_graph(project: Project) -> None:
    """Merge the Designer sandbox's live assets into `project.graph` as a
    peer data source, matching the "merges into the graph as a peer data
    source" behavior the sandbox's own orientation copy promises.

    In-memory only — never persisted (see the comment above this call).
    Best-effort: the sandbox is commonly not running, and that's a normal
    state, not an error, so any failure here just means no sandbox nodes
    this request rather than breaking the whole project load.
    """
    from ..services import designer_loc_service
    from .authored import SANDBOX_LOCATION_NAME, SANDBOX_GRAPH_ASSET_NODES_QUERY
    from ..models.graph import GraphNode, GraphEdge

    state = designer_loc_service.get_state(project.id)
    if state.status != "ready" or not state.is_proc_alive():
        return

    try:
        r = await designer_loc_service.proxy_graphql(project.id, SANDBOX_GRAPH_ASSET_NODES_QUERY, None)
    except Exception as e:
        print(f"[sandbox] asset fetch for graph merge failed: {e}", flush=True)
        return

    raw_nodes = ((r or {}).get("data") or {}).get("assetNodes") or []
    if not raw_nodes:
        return

    # Drop any sandbox nodes/edges from a previous merge on this same
    # in-memory project instance before re-adding — keeps this function
    # idempotent no matter how many times it's called per request.
    existing_nodes = [n for n in (project.graph.nodes if project.graph else []) if n.source_component != "sandbox"]
    existing_edges = [e for e in (project.graph.edges if project.graph else []) if not e.id.startswith("sandbox::")]

    from datetime import datetime as _dt, timezone as _tz
    def _epoch_to_iso(ts) -> str | None:
        if ts is None:
            return None
        try:
            return _dt.fromtimestamp(float(ts), tz=_tz.utc).isoformat()
        except Exception:
            return None

    def _sandbox_checks(n: dict, key: str) -> list[dict]:
        # Mirrors the real cloud hydrate's assetChecksOrError parsing
        # above (see checks_by_asset) -- same shape, so list_monitors
        # doesn't need to special-case where a check came from. Without
        # this, every monitor scaffolded into the sandbox (manually or
        # via "Generate monitors with AI") silently never showed up on
        # the Monitors page: the sandbox-merge query never asked for
        # checks at all, so this list was always empty regardless of
        # what was actually in the sandbox.
        chk_or = n.get("assetChecksOrError") or {}
        if chk_or.get("__typename") != "AssetChecks":
            return []
        out = []
        for c in (chk_or.get("checks") or []):
            last = c.get("executionForLatestMaterialization") or {}
            evl = last.get("evaluation") if last else None
            out.append({
                "name": c.get("name"),
                "key": f"{key}::{c.get('name')}",
                "description": c.get("description"),
                "source": "sandbox",
                "blocking": bool(c.get("blocking")),
                "job_names": list(c.get("jobNames") or []),
                "last_status": (last.get("status") if last else None),
                "last_run_at": _epoch_to_iso(last.get("timestamp")) if last else None,
                "last_severity": (evl.get("severity") if evl else None),
                "last_success": (evl.get("success") if evl else None),
            })
        return out

    key_to_id: dict[str, str] = {}
    sandbox_nodes: list[GraphNode] = []
    for i, n in enumerate(raw_nodes):
        key = "/".join((n.get("assetKey") or {}).get("path") or [])
        if not key:
            continue
        node_id = f"sandbox::{key}"
        key_to_id[key] = node_id
        tags = n.get("tags") or []
        kinds = [t.get("value") or t.get("key", "").split("/")[-1] for t in tags if (t.get("key") or "").startswith("dagster/kind/")]
        sandbox_nodes.append(GraphNode(
            id=node_id,
            type="asset",
            node_kind="asset",
            data={
                "label": key.split("/")[-1] or key,
                "asset_key": key,
                "name": key,
                "description": n.get("description") or "",
                "group_name": n.get("groupName"),
                "code_location": SANDBOX_LOCATION_NAME,
                "location_name": SANDBOX_LOCATION_NAME,
                "repository_name": (n.get("repository") or {}).get("name"),
                "kinds": kinds or ([n.get("computeKind")] if n.get("computeKind") else []),
                "tags": [{"key": t.get("key"), "value": t.get("value")} for t in tags],
                "is_executable": bool(n.get("isExecutable")),
                "is_materializable": bool(n.get("isMaterializable")),
                "is_observable": bool(n.get("isObservable")),
                "is_partitioned": bool(n.get("isPartitioned")),
                "deps": [],
                "checks": _sandbox_checks(n, key),
                "jobs": [],
                "schedules": [],
                "sensors": [],
                "component_icon": "flask-conical",
                "component_attributes": {},
                "component_type": None,
                "component_id": "sandbox",
                "source": "sandbox",
            },
            position={"x": float(i % 6) * 260.0, "y": float(i // 6) * 160.0},
            source_component="sandbox",
        ))

    sandbox_edges: list[GraphEdge] = []
    for n in raw_nodes:
        key = "/".join((n.get("assetKey") or {}).get("path") or [])
        if key not in key_to_id:
            continue
        for dep in (n.get("dependencyKeys") or []):
            dep_key = "/".join(dep.get("path") or [])
            if dep_key in key_to_id:
                sandbox_edges.append(GraphEdge(
                    id=f"sandbox::edge::{dep_key}__{key}",
                    source=key_to_id[dep_key],
                    target=key_to_id[key],
                    source_handle=None,
                    target_handle=None,
                    is_custom=False,
                ))

    from ..models.graph import PipelineGraph
    project.graph = PipelineGraph(
        nodes=existing_nodes + sandbox_nodes,
        edges=existing_edges + sandbox_edges,
    )


# Deliberately small -- this exists only to color the main Asset Graph by
# a lens (see DbtLineageView's lens feature, same idea applied to every
# asset type, not just dbt models). `staleStatus` (FRESH/STALE/MISSING)
# needs no FreshnessPolicy configured at all -- it's Dagster's built-in
# "is this asset's materialization still valid given its own code +
# upstream" concept, confirmed present on a real local `dg dev` instance's
# schema. `freshnessStatusInfo` is the opt-in, policy-based signal (only
# populated when the user has actually attached a FreshnessPolicy) --
# already used for Dagster+ in _hydrate_cloud_graph; this is the local-OSS
# equivalent so local projects aren't a second-class surface for it.
LOCAL_ASSET_STATUS_QUERY = """
query DesignerLocalAssetStatus {
  assetNodes {
    assetKey { path }
    staleStatus
    freshnessStatusInfo {
      freshnessStatus
      freshnessStatusMetadata {
        ... on AssetHealthFreshnessMeta { lastMaterializedTimestamp }
      }
    }
  }
}
"""


async def _merge_local_asset_status(project: Project) -> None:
    """Merge live stale/freshness status into `project.graph` for a LOCAL
    (non-Dagster+) project, from whatever `dg dev`/`dagster dev` the user
    has running for it (see dagster_webserver.py -- started on demand via
    the "Dagster UI" button, not always-on).

    In-memory only, same reasoning as `_merge_sandbox_graph`: the local
    webserver is a subprocess the user can start/stop at will, so its
    status is fetched fresh every request rather than cached to disk.
    Best-effort -- no webserver running is the common/default state for a
    local project the user hasn't explicitly opened the Dagster UI for,
    not an error.
    """
    data = await _run_dagster_graphql(project, LOCAL_ASSET_STATUS_QUERY, {})
    if not data:
        return
    raw_nodes = data.get("assetNodes") or []
    if not raw_nodes:
        return

    status_by_key: dict[str, dict[str, Any]] = {}
    for n in raw_nodes:
        key = "/".join((n.get("assetKey") or {}).get("path") or [])
        if not key:
            continue
        info = n.get("freshnessStatusInfo") or {}
        status_by_key[key] = {
            "stale_status": n.get("staleStatus"),
            "freshness_status": info.get("freshnessStatus"),
        }

    if not status_by_key:
        return
    for node in project.graph.nodes if project.graph else []:
        if node.node_kind != "asset":
            continue
        key = node.data.get("asset_key")
        status = status_by_key.get(key)
        if status:
            node.data["stale_status"] = status["stale_status"]
            node.data["freshness_status"] = status["freshness_status"]


async def _merge_local_last_run_status(project: Project) -> None:
    """Merge each local asset's last-run status (success/failure) into
    `project.graph`, read directly from `.designer_dagster_home` -- the
    persistent instance Designer's OWN materialize flow writes to (see
    materialize_assets' DAGSTER_HOME pinning), not from any live `dg dev`
    webserver. Unlike staleness/freshness above, this doesn't need the
    user to have the Dagster UI running at all: it's a one-shot read of
    on-disk run history via scripts/extract_asset_run_status.py (see
    that script's docstring for why this needed its own approach rather
    than reusing GraphQL -- OSS Dagster has no "last run status" field on
    AssetNode, and the two Dagster+-oriented alternatives tried first
    (asset health, failure-materialization events) turned out to be
    unavailable locally).

    In-memory only, same as every other merge here -- never persisted,
    recomputed fresh each request.
    """
    import asyncio
    import json as _json
    import subprocess as _sp

    if not project.graph or not project.graph.nodes:
        return
    asset_keys = [
        node.data.get("asset_key")
        for node in project.graph.nodes
        if node.node_kind == "asset" and node.data.get("asset_key")
    ]
    if not asset_keys:
        return

    project_dir = project_service._get_project_dir(project)
    dagster_home = project_dir / ".designer_dagster_home"
    if not dagster_home.exists():
        return  # never materialized through Designer yet -- nothing to read
    venv_python = venv_bin_path(project_dir / ".venv", "python")
    if not venv_python.exists():
        return

    try:
        from ..core.uv_binary import project_subprocess_env
        from ..services import remembered
        # Reading it starts a Python with Dagster, about a second. Mostly nothing has run since the last time.
        mark = await asyncio.to_thread(remembered.runs_mark, dagster_home)
        status_by_key = await asyncio.to_thread(remembered.recall, dagster_home, "last-run-status", asset_keys) if mark else None
        if status_by_key is None:
            result = await asyncio.to_thread(
                _sp.run,
                [str(venv_python.absolute()), "-m", "scripts.extract_asset_run_status", str(dagster_home), "-"],
                input=",".join(asset_keys),  # via stdin: tens of thousands of keys overflow the OS argv limit
                cwd=Path.cwd(),  # backend dir -- same convention as materialize_assets' extract_run_metadata call
                env=project_subprocess_env(project_dir),
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=15,
            )
            if result.returncode != 0 or not result.stdout.strip():
                return
            status_by_key = _json.loads(result.stdout.strip().splitlines()[-1])
            if mark:
                await asyncio.to_thread(remembered.keep, dagster_home, "last-run-status", asset_keys, status_by_key, mark)
    except Exception as e:
        print(f"[local] extract_asset_run_status failed for {project.id}: {e}", flush=True)
        return

    for node in project.graph.nodes:
        if node.node_kind != "asset":
            continue
        entry = status_by_key.get(node.data.get("asset_key"))
        if isinstance(entry, dict) and entry.get("status"):
            node.data["last_run_status"] = entry["status"]


class DagsterCloudLocation(BaseModel):
    """A single location entry in dagster_cloud.yaml."""
    location_name: str
    module_name: str | None = None
    package_name: str | None = None
    executable_path: str | None = None
    build_directory: str | None = None
    build_registry: str | None = None


class DagsterCloudConfig(BaseModel):
    """Parsed contents of dagster_cloud.yaml."""
    exists: bool
    path: str | None = None
    locations: list[DagsterCloudLocation] = []
    raw_yaml: str | None = None


@router.get("/{project_id}/dagster-cloud", response_model=DagsterCloudConfig)
async def get_dagster_cloud_config(project_id: str) -> DagsterCloudConfig:
    """Read the project's dagster_cloud.yaml (if present).

    Returns `exists=false` when there's no file yet — the frontend uses this to
    show a "Scaffold dagster_cloud.yaml" affordance.
    """
    import yaml as _yaml

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    path = project_dir / "dagster_cloud.yaml"
    if not path.exists():
        return DagsterCloudConfig(exists=False, path=str(path))

    try:
        raw = path.read_text()
        data = _yaml.safe_load(raw) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse dagster_cloud.yaml: {e}")

    locations: list[DagsterCloudLocation] = []
    for loc in (data.get("locations") or []):
        code_source = loc.get("code_source") or {}
        build = loc.get("build") or {}
        locations.append(DagsterCloudLocation(
            location_name=loc.get("location_name", ""),
            module_name=code_source.get("module_name"),
            package_name=code_source.get("package_name"),
            executable_path=code_source.get("executable_path"),
            build_directory=build.get("directory"),
            build_registry=build.get("registry"),
        ))
    return DagsterCloudConfig(exists=True, path=str(path), locations=locations, raw_yaml=raw)


class DagsterCloudUpdate(BaseModel):
    """Body for PUT — either full locations list or raw YAML override."""
    locations: list[DagsterCloudLocation] | None = None
    raw_yaml: str | None = None


@router.put("/{project_id}/dagster-cloud", response_model=DagsterCloudConfig, dependencies=[Depends(local_only)])
async def put_dagster_cloud_config(project_id: str, update: DagsterCloudUpdate):
    """Write dagster_cloud.yaml. Either supply structured `locations` or `raw_yaml`."""
    import yaml as _yaml

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    path = project_dir / "dagster_cloud.yaml"

    if update.raw_yaml is not None:
        # Validate parses.
        try:
            _yaml.safe_load(update.raw_yaml)
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Invalid YAML: {e}")
        path.write_text(update.raw_yaml)
    elif update.locations is not None:
        if not update.locations:
            raise HTTPException(status_code=400, detail="At least one location is required")
        for loc in update.locations:
            if not loc.location_name.strip():
                raise HTTPException(status_code=400, detail="location_name is required")
        doc: dict = {"locations": []}
        for loc in update.locations:
            entry: dict = {"location_name": loc.location_name.strip()}
            code_source: dict = {}
            if loc.module_name:
                code_source["module_name"] = loc.module_name
            if loc.package_name:
                code_source["package_name"] = loc.package_name
            if loc.executable_path:
                code_source["executable_path"] = loc.executable_path
            if code_source:
                entry["code_source"] = code_source
            build: dict = {}
            if loc.build_directory:
                build["directory"] = loc.build_directory
            if loc.build_registry:
                build["registry"] = loc.build_registry
            if build:
                entry["build"] = build
            doc["locations"].append(entry)
        path.write_text(_yaml.dump(doc, default_flow_style=False, sort_keys=False))
    else:
        raise HTTPException(status_code=400, detail="Provide either locations or raw_yaml")

    return await get_dagster_cloud_config(project_id)


@router.post("/{project_id}/dagster-cloud/scaffold", response_model=DagsterCloudConfig, dependencies=[Depends(local_only)])
async def scaffold_dagster_cloud_config(project_id: str) -> DagsterCloudConfig:
    """Create a sensible default dagster_cloud.yaml if missing.

    Uses the project's Python module name as both the location_name and
    module_name (via `<module>.definitions`), which matches the layout that
    `dg` scaffolds at project creation. Callers can then edit as needed.
    """
    import yaml as _yaml

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    path = project_dir / "dagster_cloud.yaml"
    if path.exists():
        return await get_dagster_cloud_config(project_id)

    # The real importable module (pyproject root_module), NOT the folder-name slug: they
    # differ for quickstart/imported projects, and a code location pointing at a module
    # that doesn't exist fails to import on Dagster+.
    module = (
        project_service.get_project_root_module(project)
        or project.directory_name
        or project.name.lower().replace(" ", "_").replace("-", "_")
    )
    doc = {
        "locations": [
            {
                "location_name": module,
                "code_source": {"module_name": f"{module}.definitions"},
                "build": {"directory": "."},
            }
        ]
    }
    path.write_text(_yaml.dump(doc, default_flow_style=False, sort_keys=False))
    return await get_dagster_cloud_config(project_id)


@router.put("/{project_id}", response_model=Project)
async def update_project(project_id: str, project_update: ProjectUpdate):
    """Update a project."""
    import sys

    print(f"\n[API PUT /projects/{project_id}] Received update request", flush=True)
    print(f"[API] ProjectUpdate fields set: {project_update.model_dump(exclude_unset=True).keys()}", flush=True)
    sys.stdout.flush()

    project = project_service.update_project(project_id, project_update)

    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # The check that follows this save must look at this save, however recently the previous one was checked.
    from ..services.asset_introspection_service import note_project_changed
    note_project_changed(project_id)
    if project_update.components is not None:
        _install_for_saved_steps(project)

    print(f"[API PUT /projects/{project_id}] Update completed successfully", flush=True)
    sys.stdout.flush()
    return project


@router.delete("/{project_id}", status_code=204)
async def delete_project(project_id: str):
    """Delete a project."""
    from .dagster_webserver import stop_dagster_ui
    try:
        await stop_dagster_ui(project_id)  # a running Dagster holds the project's files open
    except HTTPException:
        pass  # it isn't running
    success = await asyncio.to_thread(project_service.delete_project, project_id)

    if not success:
        raise HTTPException(status_code=404, detail="Project not found")

    return None


def _asset_key_of_instance(instance_dir: Path, fallback: str) -> str:
    """The asset key a component instance produces (its `asset_name`), else the folder name."""
    import yaml as _yaml
    try:
        attrs = (_yaml.safe_load((instance_dir / "defs.yaml").read_text()) or {}).get("attributes") or {}
        name = attrs.get("asset_name") or attrs.get("asset_key")
        return name if isinstance(name, str) and name else fallback
    except Exception:
        return fallback


class ResolveMissingAssetsRequest(BaseModel):
    dry_run: bool = False


def _project_defs_dir(project_dir: Path) -> Path | None:
    skip = {'.venv', 'venv', 'node_modules', '.git', '__pycache__'}
    for d in sorted(project_dir.glob("src/*/defs")) + sorted(project_dir.glob("*/defs")):
        if d.is_dir() and not any(part in skip for part in d.parts):
            return d
    return None


@router.post("/{project_id}/resolve-missing-assets", dependencies=[Depends(local_only)])
async def resolve_missing_assets(project_id: str, req: ResolveMissingAssetsRequest | None = None):
    """Heal a project that won't load because something names an asset that no longer exists (a job/schedule/check/
    dependency left behind by a delete -- from the UI, the Code editor, a git pull, ...). Works from the load error itself:
    parses the missing keys, then cleans every reference (see asset_references.heal_missing_assets) and re-validates,
    repeating because fixing one reference can reveal the next. `dry_run` only reports what would change."""
    from ..services.asset_references import parse_missing_asset_keys, heal_missing_assets, _remove_from_lists

    dry_run = bool(req and req.dry_run)
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    defs_dir = _project_defs_dir(project_dir)
    if defs_dir is None:
        raise HTTPException(status_code=404, detail="No defs folder found for this project")

    ok, err = await asset_introspection_service.validate_project_defs_async(project, tail_lines=None)
    if ok:
        return {"ok": True, "healed": {}, "rounds": 0, "dry_run": dry_run}

    healed: dict[str, dict] = {}
    rounds = 0
    while True:
        keys = [k for k in parse_missing_asset_keys(err or "") if k not in healed]
        if not keys:
            break
        healed.update(await asyncio.to_thread(heal_missing_assets, defs_dir, keys, dry_run))
        if dry_run:
            return {"ok": False, "healed": healed, "rounds": 0, "dry_run": True, "error": "\n".join((err or "").splitlines()[-30:])}
        rounds += 1
        ok, err = await asset_introspection_service.validate_project_defs_async(project, tail_lines=None)
        if ok or rounds >= 6:
            break

    if healed:
        # Keep Designer's own record in step with the files, or the next write from it would put the references back.
        gone_components = {c for h in healed.values() for c in h.get("removed", [])}
        for c in project.components or []:
            if c.id not in gone_components and isinstance(c.attributes, dict):
                for key in healed:
                    _remove_from_lists(c.attributes, key, False)
        project.components = [c for c in (project.components or []) if c.id not in gone_components]
        before = len(project.custom_lineage)
        project.custom_lineage = [e for e in project.custom_lineage if e.source not in healed and e.target not in healed]
        dropped_override = any(project.asset_field_overrides.pop(k, None) is not None for k in list(healed))
        updated = project_service.update_project(
            project_id,
            ProjectUpdate(components=project.components, custom_lineage=project.custom_lineage,
                          asset_field_overrides=project.asset_field_overrides),
        )
        if updated and (before != len(project.custom_lineage) or dropped_override):
            project_service._write_post_processing_defs_yaml(updated)
        asset_introspection_service.clear_cache(project.id)

    return {"ok": ok, "healed": healed, "rounds": rounds, "dry_run": False, "error": None if ok else "\n".join(err.splitlines()[-30:])}


@router.get("/{project_id}/asset-references/{component_id}")
async def get_asset_references(project_id: str, component_id: str):
    """What else names the asset a component instance produces -- jobs, schedules, sensors, checks (which would be
    updated or removed with it) and components that consume it as an input (which would break). For the delete dialog."""
    from ..services.asset_references import find_references
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    inst = find_defs_dir(project_dir, component_id)
    if inst is None:
        return {"asset_key": component_id, "references": []}
    key = _asset_key_of_instance(inst, component_id)
    refs = await asyncio.to_thread(find_references, inst.parent, key, inst)
    return {
        "asset_key": key,
        "references": [
            {"component": r.component, "type": r.class_name, "automation": r.is_automation,
             "removed_with_it": r.removed_with_asset,
             "scalar_fields": r.scalar_fields, "list_fields": r.list_fields}
            for r in refs
        ],
    }


@router.delete("/{project_id}/component-instances/{component_id}", response_model=Project, dependencies=[Depends(local_only)])
async def delete_component_instance(project_id: str, component_id: str, cascade: bool = False, refresh: bool = True):
    """Delete a component instance (asset created from a component).

    This removes the component instance directory (/defs/{component_id}/)
    and regenerates assets to reflect the change.

    Args:
        project_id: The project ID
        component_id: The component instance ID (asset name)
        refresh: False skips reloading the project (~10 s) and only prunes the stored graph, for a caller removing
            several steps that reloads once at the end.
    """
    from pathlib import Path
    import shutil

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)

    # `project.directory_name` is the PROJECT's own folder name under
    # .../projects/ (e.g. "project_abf9a8c9_adsfasd") -- already baked into
    # project_dir by _get_project_dir above. It is NOT the Python package
    # name under src/ (e.g. "chicago_bulls_analytics"), which is whatever
    # the project's own pyproject.toml/package layout says and routinely
    # differs, especially for imported/git-cloned projects. Reusing it here
    # as a stand-in for that package name (the old flat/src guesses below)
    # built a path that never matched the real defs/ folder, so a real
    # on-disk component instance was reported as "no on-disk folder found"
    # and only its stale project.components JSON entry got cleaned up --
    # confirmed live: "[Delete Component Instance] No on-disk folder for
    # 'fct_ticket_revenue_by_game' — JSON-only cleanup" for a component
    # whose defs.yaml was sitting right there on disk the whole time.
    # Search for the actual defs/<component_id> folder instead of guessing
    # its parent package name.
    component_instance_dir = await asyncio.to_thread(find_defs_dir, project_dir, component_id)

    # NOTE: don't 404 if the on-disk folder is missing. The `components`
    # list in the project JSON is the authoritative record of what
    # Designer knows about — an entry there without a matching folder is
    # a real state to clean up (happens when regeneration collides,
    # earlier delete attempts partially succeeded, etc.). Treating it as
    # "not found" leaves the JSON permanently corrupted with no user
    # path to fix it.
    has_folder = component_instance_dir is not None
    has_component_entry = any(c.id == component_id for c in (project.components or []))
    # Ghost graph nodes (stored graph still lists the asset after its folder and
    # component entry are gone) must be deletable too, or they can never be cleared.
    has_graph_nodes = any(
        component_id in (n.id, (n.data or {}).get('component_id'), (n.data or {}).get('asset_key'))
        for n in (project.graph.nodes if project.graph else [])
    )
    if not has_folder and not has_component_entry and not has_graph_nodes:
        raise HTTPException(
            status_code=404,
            detail=f"Component instance '{component_id}' not found on disk or in project JSON"
        )

    try:
        # Delete the on-disk folder if present.
        from ..services import agent_asking
        from ..services.agent_slack import makes_of, pieces_of
        deleted = next((c for c in (project.components or []) if c.id == component_id), None)
        with_it = [*pieces_of(project.components, deleted), *agent_asking.goes_with(project.components, deleted)] if deleted else []
        deleted_keys: list[str] = []
        cascade_summary: dict | None = None
        if component_instance_dir:
            deleted_key = _asset_key_of_instance(component_instance_dir, component_id)
            shutil.rmtree(component_instance_dir)
            print(f"[Delete Component Instance] Deleted {component_instance_dir}")
            if cascade:
                # Jobs / schedules / checks that named the deleted asset would stop the whole project loading.
                from ..services.asset_references import apply_cascade
                # An agent makes an asset for each step it saves, and what goes with it may make some too.
                pieces_make = [str((c.attributes or {}).get("asset_name") or "") for c in project.components if c.id in with_it]
                deleted_keys = list(dict.fromkeys(k for k in [deleted_key, *sorted(makes_of(deleted) if deleted else ()), *pieces_make] if k))
                cascade_summary = {"edited": [], "removed": [], "left": []}
                for key in deleted_keys:
                    for what, names in apply_cascade(component_instance_dir.parent, key, component_instance_dir).items():
                        cascade_summary[what] += names
                print(f"[Delete Component Instance] Cascade for {deleted_keys}: {cascade_summary}", flush=True)
        else:
            print(f"[Delete Component Instance] No on-disk folder for '{component_id}' — JSON-only cleanup")

        # Scrub the entry from the project's components list — the graph
        # nodes get rebuilt from introspection below, but `components` is
        # a top-level JSON list that isn't touched by introspection, so
        # stale entries accumulate here otherwise.
        if deleted:
            for piece in with_it:
                piece_dir = await asyncio.to_thread(find_defs_dir, project_dir, piece)
                if piece_dir:
                    shutil.rmtree(piece_dir)
            project.components = [c for c in project.components if c.id not in with_it]
        project.components = [c for c in (project.components or []) if c.id != component_id]
        if deleted:
            await asyncio.to_thread(agent_asking.follow, project, project_dir)
        if cascade_summary:
            gone = set(cascade_summary["removed"])
            project.components = [c for c in project.components if c.id not in gone]
            # The files were just cleaned; they are written again from this record, which must not bring the name back.
            from ..services.asset_references import _remove_from_lists
            for c in project.components:
                if c.id in cascade_summary["edited"] and isinstance(c.attributes, dict):
                    for key in deleted_keys:
                        _remove_from_lists(c.attributes, key, False)

        # Also scrub any custom lineage edge referencing the deleted asset
        # (as either source or target) -- left behind, a dangling TARGET
        # in defs.yaml's post_processing block crashes loading of the
        # ENTIRE project on the next regenerate (DagsterInvalidSubsetError:
        # "AssetKey(s) [...] were selected, but no AssetsDefinition objects
        # supply these keys"), confirmed directly. A dangling source
        # instead silently adds a phantom placeholder asset to the graph.
        # Lines and overrides go by asset key, which is only sometimes the component's id (comp-1797985057736 makes "orders").
        its_keys = {component_id} | {
            str((n.data or {}).get("asset_key") or n.id) for n in project.graph.nodes
            if n.node_kind == "asset" and component_id in (n.id, (n.data or {}).get("component_id"))
        }
        pruned_lineage = [
            e for e in project.custom_lineage
            if e.source not in its_keys and e.target not in its_keys
        ]
        removed_edge_count = len(project.custom_lineage) - len(pruned_lineage)
        if removed_edge_count:
            print(f"[Delete Component Instance] Removed {removed_edge_count} custom lineage edge(s) referencing '{component_id}'", flush=True)
        project.custom_lineage = pruned_lineage

        # Same reasoning for field overrides (group_name/owners/tags) --
        # a leftover entry keyed by a deleted asset is a dangling
        # post_processing target, same crash risk as a dangling deps edge.
        removed_override = any([project.asset_field_overrides.pop(k, None) is not None for k in its_keys])
        if removed_override:
            print(f"[Delete Component Instance] Removed field overrides referencing '{component_id}'", flush=True)

        # Clear the asset introspection cache to force fresh introspection
        asset_introspection_service.clear_cache(project.id)
        print(f"[Delete Component Instance] Cleared asset cache for project {project.id}")

        # Regenerate assets to reflect the change
        # Get assets from dg list defs (using async version for non-blocking)
        # The folder is already gone, so a project that can't load right now (the usual reason someone is
        # deleting a component -- e.g. rolling back one that broke the project) must NOT turn this into a 500
        # that leaves the stored project out of sync. Fall back to pruning the deleted asset from the stored
        # graph; the next successful introspection reconciles the rest.
        try:
            if not refresh:
                raise RuntimeError("reload left to the caller")
            asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project, recalculate_layout=False)
            print(f"[Delete Component Instance] Got {len(asset_nodes)} nodes, {len(asset_edges)} edges from introspection")
        except Exception as intro_err:
            print(f"[Delete Component Instance] Not reloaded ({str(intro_err)[:200]}); pruning the stored graph instead", flush=True)
            gone = {n.id for n in project.graph.nodes
                    if n.node_kind == "asset" and (n.id == component_id or (n.data or {}).get("component_id") == component_id
                                                   or (n.data or {}).get("asset_key") == component_id)}
            # While the project can't load, the stored graph can't be refreshed, so assets of components whose folders were
            # deleted earlier stay in it as ghosts that "come back" after every delete. Drop those too.
            try:
                defs_roots = list(project_dir.glob("src/*/defs")) + list(project_dir.glob("*/defs"))
                on_disk = {d.name for r in defs_roots for d in r.iterdir() if d.is_dir()}
                if defs_roots:
                    gone |= {n.id for n in project.graph.nodes
                             if n.node_kind == "asset" and (n.data or {}).get("component_id")
                             and (n.data or {}).get("component_id") not in on_disk}
            except OSError:
                pass
            asset_nodes = [n for n in project.graph.nodes if n.node_kind == "asset" and n.id not in gone]
            asset_edges = [e for e in project.graph.edges if e.source not in gone and e.target not in gone]

        # Update project graph with assets (preserving any non-asset nodes)
        non_asset_nodes = [n for n in project.graph.nodes if n.node_kind != "asset"]
        project.graph.nodes = non_asset_nodes + asset_nodes

        # Merge introspected edges with custom lineage edges
        from ..models.graph import GraphEdge

        # Create a map of edge IDs for quick lookup
        edge_map = {edge.id: edge for edge in asset_edges}

        # Process custom lineage edges
        for custom_lineage in project.custom_lineage:
            edge_id = f"{custom_lineage.source}_to_{custom_lineage.target}"

            if edge_id in edge_map:
                # Edge already exists from introspection, just mark it as custom
                edge_map[edge_id].is_custom = True
            else:
                # Edge doesn't exist, create a new custom edge
                edge_map[edge_id] = GraphEdge(
                    id=edge_id,
                    source=custom_lineage.source,
                    target=custom_lineage.target,
                    is_custom=True
                )

        # Convert edge map back to list
        project.graph.edges = list(edge_map.values())

        # Save updated project — persist the refreshed graph, pruned
        # components list, and pruned custom lineage (previously only
        # `graph` was saved, so stale `components`/`custom_lineage` entries
        # accumulated forever).
        updated_project = project_service.update_project(
            project_id,
            ProjectUpdate(
                graph=project.graph, components=project.components,
                custom_lineage=project.custom_lineage, asset_field_overrides=project.asset_field_overrides,
            ),
        )

        if not updated_project:
            raise HTTPException(
                status_code=500,
                detail="Failed to save project after deletion"
            )

        if removed_edge_count or removed_override:
            project_service._write_post_processing_defs_yaml(updated_project)

        return updated_project

    except Exception as e:
        print(f"[Delete Component Instance] Error: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(
            status_code=500,
            detail=f"Failed to delete component instance: {str(e)}"
        )


@router.post("/{project_id}/clone-repo", response_model=CloneRepoResponse, dependencies=[Depends(local_only)])
async def clone_repo(project_id: str, request: CloneRepoRequest):
    """Clone a git repository for a project."""
    try:
        result = project_service.clone_repo_for_project(project_id, request.git_repo, request.git_branch)
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))

    if not result:
        raise HTTPException(status_code=404, detail="Project not found")

    project, repo_name = result
    return CloneRepoResponse(project=project, repo_name=repo_name)


# Fields through which a component declares its own input; one that has any of these (and not the field we would
# write) reads its upstream its own way, so lineage must not add another (same rule as the AI plan's Apply).
_OWN_INPUT_FIELDS = ("steps", "source", "upstream_asset_key", "upstream_asset_keys")


def _upstream_field_for(project_dir, component, n_keys: int):
    """Which attribute Regenerate Lineage may write a component's upstream asset keys into, or None.

    Writing `upstream_asset_keys` into a component whose schema doesn't declare it makes Dagster refuse to load the
    whole project ("Extra inputs are not permitted"), seen live on a polars_pipeline. So: a component that already
    defines its input keeps it; otherwise use the field its installed schema.json declares (plural, or the singular
    when there is exactly one upstream). With no schema to check (a custom component), keep the old behaviour."""
    import re
    from .templates_registry import installed_component_schema_props

    attrs = component.attributes or {}
    if "upstream_asset_keys" in attrs:
        return "upstream_asset_keys"
    if any(k in attrs for k in _OWN_INPUT_FIELDS):
        return None
    cls = (component.component_type or "").rsplit(".", 1)[-1]
    cid = re.sub(r"(?<!^)(?=[A-Z])", "_", re.sub(r"Component$", "", cls)).lower()
    try:
        props = installed_component_schema_props(Path(project_dir), cid, component.component_type)
    except Exception:
        props = None
    if props is None:
        return "upstream_asset_keys"
    if "upstream_asset_keys" in props:
        return "upstream_asset_keys"
    if "upstream_asset_key" in props and n_keys == 1:
        return "upstream_asset_key"
    return None


@router.post("/{project_id}/regenerate-assets", response_model=Project, dependencies=[Depends(local_only)])
async def regenerate_assets(project_id: str, recalculate_layout: bool = False):
    """Regenerate assets for a project by running dg list defs.

    This introspects the Dagster components and updates the project graph
    with the actual assets that will be generated.

    Args:
        project_id: The project ID
        recalculate_layout: If True, recalculates all node positions instead of preserving existing ones. Default False: the canvas lays boxes out itself and keeps the user's arrangement; new boxes are placed there.
    """
    import sys
    print(f"\n[regenerate_assets] ====== START ======", flush=True)
    print(f"[regenerate_assets] project_id: {project_id}, recalculate_layout: {recalculate_layout}", flush=True)
    sys.stdout.flush()

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    try:
        return await refresh_project_assets(project, recalculate_layout=recalculate_layout)
    except Exception as e:
        print(f"[regenerate_assets] ERROR: {e}", flush=True)
        sys.stdout.flush()
        raise HTTPException(status_code=500, detail=f"Failed to regenerate assets: {str(e)}")


def _with_newer_changes(began, nodes: list, edges: list):
    """The project as it is stored now, with what was read from its code since `began`, minus what has been taken out since."""
    now = project_service.get_project(began.id)
    if not now:
        return began, nodes, edges
    here = {c.id for c in now.components}
    gone = {c.id for c in began.components} - here
    new = here - {c.id for c in began.components}
    nodes = [n for n in nodes if not {n.id, (n.data or {}).get("component_id")} & gone]
    read = {n.id for n in nodes}
    nodes += [n for n in now.graph.nodes
              if n.node_kind == "asset" and n.id not in read and {n.id, (n.data or {}).get("component_id")} & new]
    was_at = {n.id: n.position for n in began.graph.nodes}
    at = {n.id: n.position for n in now.graph.nodes}
    for node in nodes:
        if node.id in at and node.id in was_at and at[node.id] != was_at[node.id]:
            node.position = at[node.id]
    drawn = {(e.source, e.target) for e in now.custom_lineage}
    undrawn = {(e.source, e.target) for e in began.custom_lineage} - drawn
    ids = {n.id for n in nodes}
    edges = [e for e in edges if {e.source, e.target} <= ids and (e.source, e.target) not in undrawn]
    have = {e.id for e in edges}
    added = ids - read
    edges += [e for e in now.graph.edges if e.id not in have and {e.source, e.target} <= ids and {e.source, e.target} & added]
    return now, nodes, edges


async def refresh_project_assets(project, recalculate_layout: bool = False):
    """Run ONE fresh `dg list defs --json` and fold its assets into the project graph, then save.

    Raises RuntimeError (from the introspection service) when the definitions don't load, so a caller can use the
    same run as its validation instead of loading the project a second time (see templates_registry's install-batch)."""
    import sys
    project_id = project.id
    # Every save is checked, which reads the project, and then shown, which needs the same answer. Only what was read a
    # moment ago from these very files is used again; anything else is read fresh.
    from ..services import definitions_disk_cache
    from ..services.asset_introspection_service import JUST_READ_SECONDS
    if not definitions_disk_cache.read_since(project.id, JUST_READ_SECONDS):
        asset_introspection_service.clear_cache(project.id)

    # Get assets from dg list defs (using async version for non-blocking)
    asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project, recalculate_layout=recalculate_layout)
    print(f"[regenerate_assets] Got {len(asset_nodes)} nodes, {len(asset_edges)} edges from introspection", flush=True)
    sys.stdout.flush()

    # Reading takes a while. What was saved in the meantime counts, not what was there when it began.
    project, asset_nodes, asset_edges = _with_newer_changes(project, asset_nodes, asset_edges)

    # Update project graph with assets (preserving any non-asset nodes and partition configs)
    non_asset_nodes = [n for n in project.graph.nodes if n.node_kind != "asset"]

    # Create a map of existing partition configs by node ID
    existing_partition_configs = {}
    for node in project.graph.nodes:
        if node.data and node.data.get("partition_config"):
            existing_partition_configs[node.id] = node.data["partition_config"]

    # Preserve partition configs in regenerated asset nodes
    for node in asset_nodes:
        if node.id in existing_partition_configs:
            if not node.data:
                node.data = {}
            node.data["partition_config"] = existing_partition_configs[node.id]
            print(f"[regenerate_assets] Preserved partition config for node: {node.id}", flush=True)

    project.graph.nodes = non_asset_nodes + asset_nodes

    # Merge introspected edges with custom lineage edges
    from ..models.graph import GraphEdge

    # Create a map of edge IDs for quick lookup
    edge_map = {edge.id: edge for edge in asset_edges}

    # Process custom lineage edges
    custom_edges_added = 0
    for custom_lineage in project.custom_lineage:
        edge_id = f"{custom_lineage.source}_to_{custom_lineage.target}"

        if edge_id in edge_map:
            # Edge already exists from introspection, just mark it as custom
            edge_map[edge_id].is_custom = True
            print(f"[regenerate_assets] Marked existing edge as custom: {edge_id}", flush=True)
        else:
            # Edge doesn't exist, create a new custom edge
            edge_map[edge_id] = GraphEdge(
                id=edge_id,
                source=custom_lineage.source,
                target=custom_lineage.target,
                is_custom=True
            )
            custom_edges_added += 1
            print(f"[regenerate_assets] Added new custom edge: {edge_id}", flush=True)

    # Convert edge map back to list
    project.graph.edges = list(edge_map.values())

    print(f"[regenerate_assets] Updated project.graph: {len(project.graph.nodes)} nodes, {len(asset_edges)} introspected edges + {custom_edges_added} new custom edges = {len(project.graph.edges)} total", flush=True)

    # Auto-populate upstream_asset_keys for components based on graph edges
    components_updated = 0
    for component in project.components:
        # Find the component's node in the graph
        component_node = next((n for n in project.graph.nodes
                             if n.id == component.id or n.data.get("label") == component.label), None)

        if component_node:
            # Find all incoming edges to this component's node
            incoming_edges = [e for e in project.graph.edges if e.target == component_node.id]

            if incoming_edges:
                # Extract source asset keys from incoming edges
                upstream_keys = []
                for edge in incoming_edges:
                    source_node = next((n for n in project.graph.nodes if n.id == edge.source), None)
                    if source_node:
                        asset_key = source_node.data.get("asset_key") or source_node.data.get("label") or edge.source
                        upstream_keys.append(asset_key)

                if upstream_keys:
                    field = _upstream_field_for(project_service._get_project_dir(project), component, len(upstream_keys))
                    if field is None:
                        print(f"[regenerate_assets] Not writing upstream keys into '{component.label}': its schema "
                              f"doesn't take them, or it already defines its own input", flush=True)
                        continue
                    if not component.attributes:
                        component.attributes = {}
                    component.attributes[field] = ", ".join(upstream_keys) if field == "upstream_asset_keys" else upstream_keys[0]
                    components_updated += 1
                    print(f"[regenerate_assets] Auto-populated {field} for '{component.label}': {upstream_keys}", flush=True)

    if components_updated > 0:
        print(f"[regenerate_assets] Auto-populated upstream_asset_keys for {components_updated} component(s)", flush=True)

    print(f"[regenerate_assets] Calling update_project to save...", flush=True)
    sys.stdout.flush()

    # Save updated project (with both graph and component changes)
    updated_project = project_service.update_project(project_id, ProjectUpdate(graph=project.graph, components=project.components))

    print(f"[regenerate_assets] update_project returned project with {len(updated_project.graph.nodes if updated_project else 0)} nodes", flush=True)
    print(f"[regenerate_assets] ====== END ======\n", flush=True)
    sys.stdout.flush()

    return updated_project if updated_project else project


@router.delete("/{project_id}/regenerate-assets/cache")
async def clear_regenerate_cache(project_id: str):
    """Clear the asset introspection cache for a specific project.

    This forces the next regenerate-assets call to run dg list defs
    instead of using cached results.
    """
    from ..services.asset_introspection_service import _assets_cache

    if project_id in _assets_cache:
        del _assets_cache[project_id]
        print(f"[Cache] Cleared asset introspection cache for project {project_id}", flush=True)
        return {"message": f"Cache cleared for project {project_id}"}

    return {"message": f"No cache found for project {project_id}"}


@router.get("/{project_id}/assets")
async def get_project_assets(project_id: str):
    """Get all assets from the stored project graph (instant, no dg list defs required).

    This returns assets that are already stored in the project graph from the last
    regenerate-assets call. Perfect for populating dropdowns, job asset selection, etc.

    Args:
        project_id: Project ID

    Returns:
        List of assets with their keys, names, descriptions, and checks
    """
    project = project_service.get_project(project_id)

    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Extract assets from the stored graph
    assets = []
    for node in project.graph.nodes:
        if node.node_kind == "asset":
            asset_data = {
                "key": node.data.get("asset_key", ""),
                "name": node.data.get("name", ""),
                "description": node.data.get("description", ""),
                "kinds": node.data.get("kinds", []),
                "group_name": node.data.get("group_name", "default"),
                "owners": node.data.get("owners", []),
                "tags": node.data.get("tags", []),
                "is_executable": node.data.get("is_executable", True),
                "automation_condition": node.data.get("automation_condition"),
                "checks": node.data.get("checks", []),
                "source": node.data.get("source", ""),
            }
            assets.append(asset_data)

    return {
        "project_id": project_id,
        "assets": assets,
        "total": len(assets),
        "source": "stored_graph"  # Indicates this came from stored graph, not fresh introspection
    }


@router.get("/{project_id}/asset-checks")
async def get_project_asset_checks(project_id: str):
    """Get all asset checks from the stored project graph (instant, no dg list defs required).

    This returns asset checks that are already stored in the project graph from the last
    regenerate-assets call. Perfect for the automations tab asset checks list.

    Args:
        project_id: Project ID

    Returns:
        List of all asset checks across all assets
    """
    project = project_service.get_project(project_id)

    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Extract asset checks from all assets in the stored graph
    asset_checks = []
    for node in project.graph.nodes:
        if node.node_kind == "asset":
            checks = node.data.get("checks", [])
            for check in checks:
                # Add the asset_key to each check for context
                check_data = {
                    "name": check.get("name", ""),
                    "key": check.get("key", ""),
                    "description": check.get("description", ""),
                    "asset_key": node.data.get("asset_key", ""),
                    "source": check.get("source", ""),
                }
                asset_checks.append(check_data)

    return {
        "project_id": project_id,
        "asset_checks": asset_checks,
        "total": len(asset_checks),
        "source": "stored_graph"  # Indicates this came from stored graph, not fresh introspection
    }


@router.post("/{project_id}/discover-components", response_model=Project, dependencies=[Depends(local_only)])
async def discover_components(project_id: str):
    """Discover components from YAML files in an existing project.

    This scans the project's defs directory for component YAML files and
    adds them to the project. Useful for imported projects or when components
    are manually added outside of the designer.
    """
    try:
        project = project_service.discover_components_for_project(project_id)

        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        return project

    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to discover components: {str(e)}")


@router.post("/{project_id}/prepare-check")
async def prepare_check(project_id: str):
    """The user is about to change something: get a definitions load ready, so checking the save is quick."""
    from ..core.uv_binary import project_subprocess_env
    from ..services import warm_defs

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project).absolute()
    env = project_subprocess_env(project_dir, fast_load=True)
    return {"ready": await asyncio.to_thread(warm_defs.prepare, project_dir, project_dir, env)}


@router.post("/{project_id}/validate")
async def validate_project(project_id: str):
    """Validate a project by running dg list defs and checking for errors.

    This checks if the project's component definitions are valid and can be loaded by Dagster.
    """
    import subprocess
    from pathlib import Path

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)
    venv_dg = venv_bin_path(project_dir / ".venv", "dg")

    if not venv_dg.exists():
        # Check if dependencies are currently being installed
        from ..services.project_service import _dependency_status
        dep_status = _dependency_status.get(project_id, {})
        is_installing = dep_status.get('status') in ['installing', 'pending']

        if is_installing:
            # Dependencies are still being installed - return pending status instead of error
            return {
                "valid": None,  # null indicates "pending/unknown" status
                "pending": True,
                "message": "Dependencies are still being installed. Validation will be available once installation completes.",
                "details": None
            }
        else:
            # Dependencies are not being installed and venv doesn't exist - this is an error
            return {
                "valid": False,
                "error": f"Project virtual environment not found at {venv_dg}. Please recreate the project.",
                "details": None
            }

    # Check if asset introspection/generation is currently in progress
    # Don't validate while assets are being generated as it may fail or timeout
    from ..services.asset_introspection_service import (
        asset_introspection_service, get_project_defs_lock, get_recent_run_result, record_last_run_result,
    )
    if asset_introspection_service._is_running(project_id):
        # A `dg list defs` is already running for this project -- very often the
        # background re-check that fires right after a file save. Don't bounce the
        # caller with "pending" (the dialog then showed an empty failure): wait for
        # it to finish, then fall through, where its just-recorded result is reused
        # (see the recent-result check below). Only a genuinely long run -- e.g. the
        # initial asset generation after project creation -- still reports pending.
        async def _wait_until_idle():
            async with get_project_defs_lock(project_id):
                pass
        try:
            await asyncio.wait_for(_wait_until_idle(), timeout=90)
        except asyncio.TimeoutError:
            return {
                "valid": None,
                "pending": True,
                "message": "Asset generation is in progress. Validation will be available once assets are generated.",
                "details": None
            }

    # A `dg list defs` just ran for this exact project a moment ago --
    # most commonly regenerate-assets called right before this endpoint by
    # the same write (every validate-then-rollback call site in the app
    # does this), but also a previous call to this same endpoint. It's the
    # same all-or-nothing definitions load either way, so re-running the
    # full subprocess here would just reproduce the identical answer at
    # real cost (seconds at minimum, same 180s ceiling on a large project).
    # Short TTL (8s) so a standalone "Validate Project" click still gets a
    # genuinely fresh check in the common case where nothing just ran.
    from ..services import definitions_disk_cache
    found = await asyncio.to_thread(definitions_disk_cache.project_fingerprint, project_dir)
    recent = get_recent_run_result(project_id, found=found)
    if recent is not None:
        recent_valid, recent_error = recent
        if recent_valid:
            return {
                "valid": True,
                "message": "Dagster loads this project without problems. It was checked a moment ago, and nothing has changed since.",
                "details": None,
            }
        else:
            return {
                "valid": False,
                "error": _validation_headline(recent_error),
                "failing_components": _extract_failing_components((recent_error or "").splitlines()),
                "details": {"validation_error": recent_error},
            }

    try:
        # Run dg list defs to validate the project. Off the event loop --
        # see the comment on the materialize endpoint's own subprocess.run
        # call for why: this can take up to 180s on a large project, and a
        # direct blocking call here would freeze every other request for
        # that whole time.
        #
        # Retried once on a non-zero exit: right after a fresh install, this
        # can race a concurrent dbt/DuckDB access from the auto-triggered
        # asset-generation pass (the _is_running guard above only catches
        # the case where introspection had already started by the time we
        # checked, not one that starts a moment later), or just hit a
        # transient first-run cost -- on Windows in particular, a freshly
        # written dg.exe/dbt.exe commonly gets synchronously scanned by
        # antivirus on its very first launch. This exact "fails once,
        # succeeds moments later on manual retry" pattern is what users were
        # seeing by re-opening validation details themselves; retrying here
        # does that for them instead of surfacing a false failure.
        # Without this, the subprocess inherits the FastAPI backend's own
        # environment verbatim -- including VIRTUAL_ENV and PATH pointing at
        # the app bundle's own backend/.venv (set by `uv run` when the
        # backend itself was launched, see src-tauri's spawn_backend). A
        # project-scoped `dg` binary invoked that way still runs fine, but
        # anything it loads that does its own `shutil.which("dbt")` lookup
        # (dagster-dbt's DbtCliResource, notably) finds the backend's own
        # dbt-core on PATH before this project's -- which has no adapter
        # (duckdb, snowflake, ...) installed, since adapters are a
        # per-project dependency, not a backend one. Same fix already
        # applied to materialize_assets below; this was the one call site
        # that still leaked the ambient env.
        from ..core.uv_binary import project_subprocess_env
        env = project_subprocess_env(project_dir.absolute(), fast_load=True)

        result = None
        from ..services.asset_introspection_service import TRANSIENT_RETRY_DELAYS, decode_tool_output, is_transient_state_race
        from ..services import definitions_disk_cache, warm_defs
        # A process that has already done the slow start-up, if there is one. Unless it loads cleanly, dg itself runs
        # below, so what the user reads about a broken project never comes from a shortcut.
        attempt = 0
        # Under the project's lock: a screen that refreshes meanwhile waits and reuses this answer instead of loading too.
        async with get_project_defs_lock(project_id):
            found = await asyncio.to_thread(definitions_disk_cache.project_fingerprint, project_dir)
            recent = get_recent_run_result(project_id, found=found)
            if recent and recent[0]:  # read while this waited for its turn
                return {"valid": True, "message": "Dagster loads this project without problems.", "details": None}
            warm = await asyncio.to_thread(warm_defs.take, project_dir, project_dir, env)
            if warm is not None:
                try:
                    done = await asyncio.to_thread(warm.run, 180)
                    if done.returncode == 0:
                        return await asyncio.to_thread(
                            _validation_success, project_id, decode_tool_output(done.stdout), decode_tool_output(done.stderr), project_dir, found)
                    if done.returncode != warm_defs.NOT_USABLE:
                        attempt = 1  # that was the first try; dg below is the one retry
                except Exception as e:  # noqa: BLE001
                    print(f"[validate] warm load failed, running dg instead: {e}", flush=True)
        while True:
            found = await asyncio.to_thread(definitions_disk_cache.project_fingerprint, project_dir)
            result = await asyncio.to_thread(
                subprocess.run,
                [str(venv_dg.absolute()), "list", "defs", "--json"],
                cwd=str(project_dir.absolute()),
                capture_output=True,
                text=True,
                encoding="utf-8", errors="replace",  # dg prints UTF-8 (table borders, …); the Windows default cp1252 left stdout None
                timeout=180,  # 180 seconds for massive dbt projects
                env=env,
                **isolated_console_kwargs(),
            )
            if result.returncode == 0:
                break
            # One retry for any failure (first-run costs, antivirus scans...); the known dbt
            # state-refresh race (dg dev reloading on a file save) gets up to three more, with
            # growing delays, since it clears on its own within seconds.
            transient = is_transient_state_race((result.stderr or "") + (result.stdout or ""))
            max_retries = len(TRANSIENT_RETRY_DELAYS) if transient else 1
            if attempt >= max_retries:
                break
            if asset_introspection_service._is_running(project_id):
                return {
                    "valid": None,
                    "pending": True,
                    "message": "Asset generation is in progress. Validation will be available once assets are generated.",
                    "details": None
                }
            await asyncio.sleep(TRANSIENT_RETRY_DELAYS[min(attempt, len(TRANSIENT_RETRY_DELAYS) - 1)] if transient else 2)
            attempt += 1

        # If return code is 0, project is valid (even if there are warnings in stderr)
        if result.returncode == 0:
            return _validation_success(project_id, result.stdout, result.stderr, project_dir, found)
        else:
            # A moved/copied project directory carries its old .venv along
            # with it, but each console-script wrapper (bin/dg, bin/dagster,
            # ...) has the venv's ORIGINAL absolute path baked into its
            # shebang/exec line — that path is gone post-move, so the shell
            # fails before dg itself ever runs: "cannot execute: No such
            # file or directory". This isn't a component problem at all, so
            # don't run it through the "which component is broken" parsing
            # below, which produces a misleading "delete broken components"
            # prompt for something that's actually just a stale environment.
            # Auto-heal instead: drop the broken venv and let the existing
            # background dependency-install path (the same one a brand new
            # project already goes through) recreate it fresh, reusing its
            # existing status tracking so the frontend's current "still
            # installing, poll again" handling picks this up for free.
            stale_venv_signature = "cannot execute" in result.stderr and "No such file or directory" in result.stderr
            if stale_venv_signature:
                import shutil as _shutil
                print(f"[validate] stale .venv detected for project {project_id} (moved directory) — rebuilding")
                _shutil.rmtree(project_dir / ".venv", ignore_errors=True)
                asyncio.create_task(project_service.install_dependencies_async(project))
                return {
                    "valid": None,
                    "pending": True,
                    "message": "Found a stale environment left over from this project being moved — rebuilding it now. Validation will be available once that finishes.",
                    "details": None,
                }

            # A dbt component's `.local_defs_state/<ComponentId>/` is its own
            # staged working copy of the dbt project (git repo included) --
            # regenerated by re-copying the source dbt project over it. Git
            # packfiles are read-only (mode 444) by design, so once a staged
            # copy exists, Python's shutil can't overwrite those same files
            # in place on the next refresh: `shutil.Error`/`PermissionError`
            # ("Permission denied") naming a path under `.local_defs_state`.
            # Confirmed live against a real broken project (jaffle_shop):
            # deleting just the implicated `.local_defs_state/<id>/` subtree
            # (safe -- it's a regeneratable cache, not user data) and
            # re-running `dg list defs` loaded cleanly with zero other
            # changes. Auto-heal the same way as the stale-venv case above,
            # except this is cheap enough (no reinstall) to retry inline
            # instead of deferring to a background task.
            import re as _re
            stale_cache_signature = "local_defs_state" in result.stderr and (
                "Permission denied" in result.stderr or "shutil.Error" in result.stderr
            )
            if stale_cache_signature:
                import shutil as _shutil
                # Extract via the quote delimiters, not a path-segment regex
                # -- this machine's own install path contains a space
                # ("Application Support"), which a segment-by-segment
                # `[^\s]+` pattern can't cross, confirmed live truncating
                # the match mid-path. Quotes are the real, unambiguous
                # boundary Python's own repr already gives us.
                stale_dirs = set()
                for _p in _re.findall(r"'([^']*\.local_defs_state[^']*)'", result.stderr):
                    _idx = _p.find(".local_defs_state/")
                    if _idx == -1:
                        continue
                    _start = _idx + len(".local_defs_state/")
                    _seg = _p[_start:].split("/", 1)[0]
                    stale_dirs.add(_p[:_start] + _seg)
                stale_dirs = sorted(stale_dirs)
                if stale_dirs:
                    print(f"[validate] stale .local_defs_state cache detected for project {project_id} — clearing {stale_dirs} and retrying")
                    for d in stale_dirs:
                        _shutil.rmtree(d, ignore_errors=True)
                    result = await asyncio.to_thread(
                        subprocess.run,
                        [str(venv_dg.absolute()), "list", "defs", "--json"],
                        cwd=str(project_dir.absolute()),
                        capture_output=True,
                        text=True,
                        encoding="utf-8", errors="replace",  # dg prints UTF-8 (table borders, …); the Windows default cp1252 left stdout None
                        timeout=180,
                        env=env,
                        **isolated_console_kwargs(),
                    )
                    if result.returncode == 0:
                        return _validation_success(project_id, result.stdout, result.stderr)
                    # Fall through to the normal failure-parsing path below
                    # using this retry's (new) stderr, in case clearing the
                    # cache wasn't sufficient to fix the real problem.

            # Extract error message from stderr
            error_lines = result.stderr.split('\n')

            # Look for validation error
            validation_error = None
            for i, line in enumerate(error_lines):
                if "ValidationError" in line or "Error" in line:
                    # Get surrounding context
                    start = max(0, i - 2)
                    end = min(len(error_lines), i + 10)
                    validation_error = '\n'.join(error_lines[start:end])
                    break

            # Try to extract which specific asset(s)/component instance(s) are broken.
            # Dagster/dg error output typically references the failing component's
            # `defs.yaml` (one per asset instance). e.g.
            #   File ".../defs/dbt-1c633f9a/defs.yaml", line 1
            #   Error loading component in defs/orders_csv:
            # We collect unique component_ids so the frontend can show them.
            failing_components = _extract_failing_components(error_lines)

            record_last_run_result(project_id, False, validation_error or "Project validation failed. Component definitions have errors.", found=found)
            return {
                "valid": False,
                "error": _VALIDATION_HEADLINE,
                "failing_components": failing_components,
                "details": {
                    "stderr": result.stderr,  # Full error output
                    "validation_error": validation_error
                }
            }

    except subprocess.TimeoutExpired:
        record_last_run_result(project_id, False, "Validation timed out after 180 seconds")
        return {
            "valid": False,
            "error": "Validation timed out after 180 seconds",
            "details": None
        }
    except Exception as e:
        record_last_run_result(project_id, False, f"Validation error: {str(e)}")
        return {
            "valid": False,
            "error": f"Validation error: {str(e)}",
            "details": None
        }


_VALIDATION_HEADLINE = "Project validation failed. Component definitions have errors."
_FAILING_COMPONENT_PATTERNS = [
    re.compile(r"defs[/\\]([^/\\]+)[/\\]defs\.ya?ml"),
    re.compile(r"defs[/\\]([^/\\]+):"),
    re.compile(r"Error while (?:building definitions for|loading component) ([\w\-]+)"),
    re.compile(r"component_id[:\s]+['\"]?([\w\-]+)['\"]?"),
]


def summarize_defs_json(stdout: str | None) -> tuple[dict | None, str]:
    """Parse `dg list defs --json` output into (data, a short readable listing). data is None when it isn't JSON
    (an older dg, or noise before the payload) -- the exit code alone still decides validity."""
    import json as _json
    text = (stdout or "").strip()
    data = None
    if text:
        try:
            data = _json.loads(text)
        except ValueError:
            start = text.find("{")
            try:
                data = _json.loads(text[start:]) if start >= 0 else None
            except ValueError:
                data = None
    if not isinstance(data, dict):
        return None, text or "No output"
    lines: list[str] = []
    for kind, title in (("assets", "Assets"), ("asset_checks", "Asset checks"), ("jobs", "Jobs"),
                        ("schedules", "Schedules"), ("sensors", "Sensors"), ("resources", "Resources")):
        items = data.get(kind) or []
        if not items:
            continue
        names = []
        for it in items:
            name = it.get("key") or it.get("asset_key") or it.get("name") if isinstance(it, dict) else it
            names.append(str(name))
        lines.append(f"{title} ({len(items)}): " + ", ".join(names[:50]) + (" ..." if len(names) > 50 else ""))
    return data, "\n".join(lines) or "No definitions found."


def _validation_success(project_id: str, stdout: str | None, stderr: str | None, project_dir: Path | None = None, found: str | None = None) -> dict:
    """The /validate response for a `dg list defs --json` that exited 0. Also primes the introspection cache with the
    parsed definitions, so an asset refresh right after a validation doesn't load the project again."""
    import time as _time
    from ..services.asset_introspection_service import record_last_run_result, remember_read, _assets_cache
    data, listing = summarize_defs_json(stdout)
    record_last_run_result(project_id, True, None, found=found)
    if data is not None and project_dir and found:
        remember_read(project_id, project_dir, data, found)
    elif data is not None:
        _assets_cache[project_id] = (_time.time(), data)
    counts = [f"{len(data[k]):,} {one if len(data[k]) == 1 else many}" for k, one, many in (
        ("assets", "asset", "assets"), ("asset_checks", "check", "checks"), ("jobs", "pipeline", "pipelines"), ("schedules", "schedule", "schedules"),
        ("sensors", "trigger", "triggers"), ("resources", "connection or setting", "connections and settings")) if data and data.get(k)]
    return {
        "valid": True,
        "message": "Dagster loads this project without problems." + (f" It found {', '.join(counts)}." if counts else ""),
        "details": {
            "stdout": listing,
            "warnings": stderr if stderr else None,
        },
    }


def _validation_headline(error: str | None) -> str:
    """The one-line summary shown at the top of the validation dialog. The full
    text belongs in details.validation_error (rendered as the formatted "Error
    Details" block) -- never in the headline, or it prints twice."""
    err = (error or "").strip()
    if err and "\n" not in err and len(err) <= 200:
        return err  # already a short, specific message (e.g. "timed out after 180 seconds")
    return _VALIDATION_HEADLINE


def _extract_failing_components(error_lines: list[str]) -> list[str]:
    """Component ids mentioned in dg's error output, in first-seen order."""
    found: list[str] = []
    for line in error_lines:
        for pat in _FAILING_COMPONENT_PATTERNS:
            for m in pat.finditer(line):
                cid = m.group(1)
                if cid in {"__init__", "yaml"}:  # framework false positives
                    continue
                if cid not in found:
                    found.append(cid)
    return found


# Seconds Designer waits for a run. An agent that does research can take most of an hour, a big dbt project longer.
RUN_LIMIT = 6 * 3600


class MaterializeRequest(BaseModel):
    """Request to materialize assets."""
    asset_keys: list[str] | None = None  # If None, materialize all assets
    config: dict | None = None  # Run config (ops, resources, execution, loggers)
    tags: dict[str, str] | None = None  # Run tags
    partition: str | None = None  # Specific partition to materialize
    only_these: bool = False  # Not also what they are made from and never ran


def has_dbt(project: Any) -> bool:
    return any("DbtProject" in (c.component_type or "") for c in project.components)


class MaterializeResponse(BaseModel):
    """Response from materializing assets."""
    success: bool
    message: str
    stdout: str
    stderr: str


_NEVER_MATERIALIZED_PROBE = r"""
import json, sys
from dagster import AssetKey, DagsterInstance
keys = json.loads(sys.argv[1])
inst = DagsterInstance.get()
print(json.dumps([k for k in keys if inst.get_latest_materialization_event(AssetKey.from_user_string(k)) is None]))
"""


def _made_elsewhere(data: dict | None) -> bool:
    """A table this project only reads. Dagster refuses a whole run that names one."""
    d = data or {}
    return bool(d.get("is_external")) or d.get("is_executable") is False


def _never_materialized_upstream(project, asset_keys: list[str], venv_python, env: dict, cwd) -> list[str]:
    """Upstream assets the selection needs that have never been materialized, upstream-first.

    Without this, running an asset whose input was never built fails with a FileNotFoundError from the IO manager.
    Walks the graph up from the selection and stops at anything already materialized, so a normal re-run adds
    nothing. External, observable and partitioned assets are never added (they can't be launched this way)."""
    import subprocess
    nodes = {n.id: n for n in project.graph.nodes if n.node_kind == "asset"}
    key_of = {nid: (n.data or {}).get("asset_key", nid) for nid, n in nodes.items()}
    id_of = {k: nid for nid, k in key_of.items()}
    parents: dict[str, list[str]] = {}
    for e in project.graph.edges:
        if e.source in nodes and e.target in nodes:
            parents.setdefault(e.target, []).append(e.source)

    def launchable(nid: str) -> bool:
        d = nodes[nid].data or {}
        if d.get("is_executable") is False or d.get("is_external") or d.get("is_observable") or d.get("is_source"):
            return False
        return not (d.get("partitions_def") or (d.get("attributes") or {}).get("partitions_def"))

    selected = {id_of.get(k, k) for k in asset_keys}
    candidates: list[str] = []
    seen = set(selected)
    stack = list(selected)
    while stack:
        for p in parents.get(stack.pop(), []):
            if p not in seen:
                seen.add(p)
                stack.append(p)
                if launchable(p):
                    candidates.append(p)
    if not candidates:
        return []
    from ..services import quick_runs

    asked = [key_of[c] for c in candidates]
    try:
        missing = quick_runs.never_made(Path(env["DAGSTER_HOME"]), asked) if env.get("DAGSTER_HOME") else None
        if missing is None:
            out = subprocess.run(
                [str(venv_python), "-c", _NEVER_MATERIALIZED_PROBE, json.dumps(asked)],
                cwd=str(cwd), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, **isolated_console_kwargs(),
            )
            missing = set(json.loads(out.stdout.strip().splitlines()[-1]))
    except Exception as e:  # noqa: BLE001 -- a failed probe must not block the run itself
        print(f"[materialize] upstream check skipped: {e}")
        return []

    # Keep only missing upstream reachable through missing assets: a materialized parent is loaded as-is.
    needed: list[str] = []
    stack = list(selected)
    visited = set(selected)
    while stack:
        for p in parents.get(stack.pop(), []):
            if p in visited:
                continue
            visited.add(p)
            if key_of[p] in missing:
                needed.append(p)
                stack.append(p)
    # Upstream-first is only for the message; dg launch orders the run by dependencies itself.
    return [key_of[n] for n in reversed(needed)]


_background: set[asyncio.Task] = set()


def _in_background(work) -> None:
    """Runs on after the answer has gone out. asyncio itself keeps no hold of a task, so this does."""
    task = asyncio.create_task(work)
    _background.add(task)
    task.add_done_callback(_background.discard)


async def _record_what_ran(project_path: Path, venv_python: Path, dagster_home: Path, env: dict[str, str], success: bool, duration_ms: int | None, settings_of: dict[str, Any]) -> None:
    """An ingestion event for each asset, with what its component attached to it (cost, tokens, rows). Never raises."""
    import subprocess

    from ..services.ingestion_history import record_event

    said: dict[str, Any] = {}
    if success and settings_of:
        try:
            read = await asyncio.to_thread(
                subprocess.run, [str(venv_python.absolute()), "-m", "scripts.extract_run_metadata", str(dagster_home), ",".join(settings_of)],
                cwd=Path.cwd(), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30, **isolated_console_kwargs(),
            )
            if read.returncode == 0 and read.stdout.strip():
                said = json.loads(read.stdout.strip().splitlines()[-1])
        except Exception as e:  # noqa: BLE001
            print(f"[materialize] Warning: Failed to extract run metadata: {e}")
    for key, settings_then in settings_of.items():
        one = said.get(key) if isinstance(said.get(key), dict) else {}
        try:
            record_event(project_path, event_type="materialize", asset_key=key, duration_ms=duration_ms, status="success" if success else "failure",
                         run_id=one.get("run_id") or None, rows=row_count_from_metadata(one.get("metadata") or None), metadata=one.get("metadata") or None, settings=settings_then)
        except Exception as e:  # noqa: BLE001
            print(f"[materialize] Warning: Failed to record ingestion event: {e}")


async def _upstream_without_that_day(project, asset_keys: list[str], day: str, home: Path) -> list[str]:
    """What the selection reads that wasn't made for this day yet, first things first. Only steps split into the same days:
    Dagster refuses a run of others together with these, and one that reads a whole week is right as it is."""
    from ..services import quick_runs

    key_of = {n.id: (n.data or {}).get("asset_key") or n.id for n in project.graph.nodes if n.node_kind == "asset" and not _made_elsewhere(n.data)}
    reads: dict[str, list[str]] = {}
    for e in project.graph.edges:
        if e.source in key_of and e.target in key_of:
            reads.setdefault(key_of[e.target], []).append(key_of[e.source])

    async def days(key: str) -> dict | None:
        try:
            return (await get_asset_partitions(project.id, key)).partitions_def or None
        except Exception:  # noqa: BLE001 -- then the run goes as it was asked
            return None

    ours = None
    found: list[str] = []
    look = list(asset_keys)
    while look:
        above = [k for k in dict.fromkeys(reads.get(look.pop(), [])) if k not in found and k not in asset_keys]
        for key in await asyncio.to_thread(quick_runs.without_that_day, home, above, day) if above else []:
            ours = ours or await days(asset_keys[0])
            if ours and await days(key) == ours:
                found.append(key)
                look.append(key)
    return found[::-1]


def _with_all_before(selection: str) -> str:
    """"+orders" is "run to here": orders and every step before it. Dagster reads that spelling as only one step back."""
    return f'+key:"{selection[1:]}"' if selection.startswith("+") and ":" not in selection else selection


@router.post("/{project_id}/materialize", response_model=MaterializeResponse, dependencies=[Depends(local_run_only)])
async def materialize_assets(project_id: str, request: MaterializeRequest):
    """Materialize assets using dg launch command.

    This executes the dg launch command to materialize one or more assets.
    If no asset_keys are provided, all assets will be materialized.
    """
    import subprocess
    import time
    from pathlib import Path

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_path = project_service._get_project_dir(project)
    if not project_path.exists():
        raise HTTPException(status_code=404, detail=f"Project directory not found: {project_path}")

    await project_service.wait_until_installed(project_id)
    await _packages_ready(project_id)
    _materialize_started_at = time.time()
    config_file_path = None

    try:
        # Build dg launch command using project's venv
        venv_python = venv_bin_path(project_path / ".venv", "python")
        venv_dg = venv_bin_path(project_path / ".venv", "dg")

        if not venv_dg.exists():
            raise HTTPException(
                status_code=500,
                detail="Project virtual environment not found. Please ensure the project was created successfully."
            )

        # Build the command - use absolute path to dg binary
        cmd = [str(venv_dg.absolute()), "launch"]

        # Add asset selection if provided. Tables this project only reads are left out, as Dagster would refuse the whole run.
        if request.asset_keys:
            elsewhere = {n.data.get("asset_key", n.id) for n in project.graph.nodes if n.node_kind == "asset" and _made_elsewhere(n.data)}
            made_here = [k for k in request.asset_keys if k not in elsewhere]
            if not made_here:
                return MaterializeResponse(success=False, stdout="", stderr="",
                                           message="This project only reads that. It is made somewhere else, so there is nothing to run")
            request = request.model_copy(update={"asset_keys": made_here})
            cmd.extend(["--assets", ",".join(_with_all_before(k) for k in request.asset_keys)])
        else:
            # Everything this project can make.
            asset_keys = [node.data.get("asset_key", node.id) for node in project.graph.nodes if node.node_kind == "asset" and not _made_elsewhere(node.data)]
            if asset_keys:
                cmd.extend(["--assets", ",".join(asset_keys)])
            else:
                return MaterializeResponse(
                    success=False,
                    message="There is nothing here to run yet",
                    stdout="",
                    stderr=""
                )

        # Add partition if provided
        if request.partition:
            cmd.extend(["--partition", request.partition])

        # dg launch has no option for tags, nor for leaving the dbt projects alone during a run, so a small script around it does that.
        if request.tags or has_dbt(project):
            cmd[:1] = [str(venv_python.absolute()), str(Path(__file__).parents[2] / "scripts" / "launch_with_tags.py")]

        print(f"[materialize] Running command: {' '.join(cmd)}")
        print(f"[materialize] Working directory: {project_path}")

        # Set up environment to use project's venv (use absolute paths)
        from ..core.uv_binary import project_subprocess_env
        project_path_abs = project_path.absolute()
        env = project_subprocess_env(project_path_abs, fast_load=True)
        if request.tags:
            env["DESIGNER_RUN_TAGS"] = json.dumps(request.tags)

        # Pin a persistent, project-scoped Dagster instance directory so
        # run/event history survives past this one subprocess. Without
        # this, `dg launch` creates its OWN throwaway instance per
        # invocation (a randomly-named .tmp_dagster_home_XXXXX dir) --
        # everything in it, including real per-asset metadata
        # (cost/tokens/latency/router-reasoning/whatever a component
        # attaches) is unrecoverable the moment this subprocess exits.
        # Confirmed live: verified end-to-end against a real
        # DagsterInstance that fetch_materializations sees exactly what
        # was logged once this directory is fixed. See
        # scripts/extract_run_metadata.py for the read side.
        dagster_home = project_path_abs / ".designer_dagster_home"
        dagster_home.mkdir(exist_ok=True)
        env["DAGSTER_HOME"] = str(dagster_home)
        from ..services.dagster_home_repair import repair_alembic_heads

        repair_alembic_heads(project_path_abs)

        # Build never-materialized upstream assets in the same run, instead of failing on a missing input.
        added_upstream: list[str] = []
        if request.asset_keys and not request.partition and not request.only_these:
            added_upstream = await asyncio.to_thread(
                _never_materialized_upstream, project, list(request.asset_keys), venv_python, env, project_path_abs,
            )
        elif request.asset_keys and request.partition and not request.only_these:
            added_upstream = await _upstream_without_that_day(project, list(request.asset_keys), request.partition, dagster_home)
        if added_upstream:
            i = cmd.index("--assets")
            cmd[i + 1] = ",".join(added_upstream + [k for k in request.asset_keys if k not in added_upstream])
            print(f"[materialize] Also materializing never-built upstream: {added_upstream}")

        from ..services import quick_runs

        running = cmd[cmd.index("--assets") + 1].split(",")
        config = await asyncio.to_thread(quick_runs.in_one_process, project, project_path_abs, running, request.config)
        if config:
            import yaml
            import tempfile
            with tempfile.NamedTemporaryFile(mode="w", suffix=".yaml", delete=False, dir=str(dagster_home), encoding="utf-8") as config_file:
                config_file_path = config_file.name
                yaml.safe_dump(config, config_file, allow_unicode=True)
            cmd.extend(["--config", config_file_path])

        print(f"[materialize] Using venv: {project_path_abs / '.venv'}")

        # Run command. `dg launch` can legitimately take a long time for a
        # real dbt project -- must run in a worker thread (not called
        # directly), or the blocking subprocess.run() call freezes this
        # whole ASGI event loop for the duration: every other request
        # (other projects, run status, anything) would hang right along
        # with it, not just this endpoint's own response.
        result = await asyncio.to_thread(
            subprocess.run,
            cmd,
            cwd=str(project_path),
            env=env,
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            timeout=RUN_LIMIT,
            **isolated_console_kwargs(),
        )

        print(f"[materialize] Return code: {result.returncode}")
        # Log the TAIL: dg prints a long dagster-instance preamble first, so
        # a head-slice cut off the real error (confirmed live).
        print(f"[materialize] stdout: {result.stdout[-4000:]}")
        print(f"[materialize] stderr: {result.stderr[-4000:]}")

        success = result.returncode == 0
        message = "It ran" if success else "The run failed"
        if added_upstream:
            message += f" (also built {', '.join(added_upstream)}, which had not run yet)"

        # Log an ingestion event per asset key we materialized so the
        # Ingestions tab has real numbers to trend on. We can't cheaply
        # count rows from `dg launch`, so leave rows/bytes unset — the
        # preview endpoint records those separately on next preview.
        try:
            # A FAILED call with no explicit asset_keys ("Materialize All")
            # most often means `dg launch` never got past loading the code
            # location at all (e.g. a newly-scaffolded, not-yet-configured
            # component with a required field unset) -- no asset actually
            # attempted to run. Fanning a "failure" event out to literally
            # every asset in the project in that case is actively
            # misleading: it reads as "every ingestion was just run and
            # failed" on the Ingestions tab, even for assets the user never
            # touched. Confirmed live: a brand-new project showed all 7
            # assets as "failed" moments after creation, from one person
            # clicking "Materialize All Assets" while exploring the Actions
            # menu -- not from running anything asset-specific. An explicit,
            # scoped asset_keys selection that fails IS attributable to
            # those specific assets, so that case still logs as before.
            if not success and not request.asset_keys:
                asset_keys_logged = []
            else:
                asset_keys_logged = step_settings.steps_run(project, [*added_upstream, *request.asset_keys], success) if request.asset_keys else [
                    node.data.get("asset_key", node.id)
                    for node in project.graph.nodes
                    if node.node_kind == "asset"
                ]
            duration_ms = None
            try:
                duration_ms = int((time.time() - _materialize_started_at) * 1000)
            except Exception:
                pass

            # Reading the run's numbers takes another Python process, 3 s: the person has their result by then.
            settings_then = {ak: step_settings.fingerprint(project, ak) for ak in asset_keys_logged}
            _in_background(_record_what_ran(project_path, venv_python, dagster_home, env, success, duration_ms, settings_then))
        except Exception as _log_e:
            print(f"[materialize] Warning: Failed to record ingestion event: {_log_e}")

        # Clean up temporary config file
        if config_file_path:
            try:
                import os
                os.unlink(config_file_path)
            except Exception as e:
                print(f"[materialize] Warning: Failed to delete temp config file: {e}")

        # Invalidate the preview cache so subsequent previews see fresh data
        # rather than the previous materialize's rows.
        try:
            from .assets import clear_preview_cache
            clear_preview_cache(project_id)
        except Exception as e:
            print(f"[materialize] Warning: Failed to clear preview cache: {e}")

        return MaterializeResponse(
            success=success,
            message=message,
            stdout=result.stdout,
            stderr=result.stderr
        )

    except subprocess.TimeoutExpired:
        # Clean up config file on timeout
        if config_file_path:
            try:
                import os
                os.unlink(config_file_path)
            except:
                pass
        raise HTTPException(status_code=408, detail=f"It ran for more than {RUN_LIMIT // 3600} hours, so Designer stopped waiting. See the Runs page for how it went.")
    except HTTPException:
        raise
    except Exception as e:
        # Clean up config file on error
        if config_file_path:
            try:
                import os
                os.unlink(config_file_path)
            except:
                pass
        raise HTTPException(status_code=500, detail=f"Failed to materialize assets: {str(e)}")


class CustomLineageRequest(BaseModel):
    """Request to add or remove custom lineage."""
    source: str  # Source asset key
    target: str  # Target asset key


@router.post("/{project_id}/custom-lineage", response_model=Project, dependencies=[Depends(local_only)])
async def add_custom_lineage(project_id: str, request: CustomLineageRequest):
    """Add a custom lineage edge between two assets.

    This creates a dependency that will be injected into the asset specs
    via map_asset_specs in definitions.py.
    """
    from ..models.project import CustomLineageEdge, ProjectUpdate
    import traceback

    try:
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        # Both ends must be real, currently-known assets -- a dangling
        # target in the post_processing block _write_post_processing_defs_yaml
        # writes doesn't just skip that one edge, it raises
        # DagsterInvalidSubsetError and crashes loading of the ENTIRE
        # project (confirmed directly: "AssetKey(s) [...] were selected,
        # but no AssetsDefinition objects supply these keys"). A dangling
        # source doesn't crash, but silently adds a phantom placeholder
        # asset with no materialization function to the graph. Reject both
        # here instead of writing an edge that breaks (or corrupts) the
        # project on the next regenerate.
        known_asset_keys = {
            node.data.get("asset_key", node.id)
            for node in project.graph.nodes
            if node.node_kind == "asset"
        }
        missing = [k for k in (request.source, request.target) if k not in known_asset_keys]
        if missing:
            raise HTTPException(
                status_code=400,
                detail=f"Cannot add custom lineage: asset key(s) not found in this project: {', '.join(missing)}",
            )

        # A loop loads without complaint (dg doesn't resolve the order), and then nothing in it can ever run.
        keys = {n.id: n.data.get("asset_key", n.id) for n in project.graph.nodes}
        if _leads_to([(keys.get(e.source, e.source), keys.get(e.target, e.target)) for e in [*project.graph.edges, *project.custom_lineage]],
                     request.target, request.source):
            raise HTTPException(
                status_code=400,
                detail=f"{request.source} already gets something from {request.target}, so connecting them this way round would make a loop.",
            )

        # Add the custom lineage edge if it doesn't already exist
        new_edge = CustomLineageEdge(source=request.source, target=request.target)

        # Check if edge already exists
        exists = any(
            edge.source == new_edge.source and edge.target == new_edge.target
            for edge in project.custom_lineage
        )

        if not exists:
            updated_lineage = project.custom_lineage + [new_edge]

            # Also update the target component's upstream_asset_keys if it's a component
            # Find the target component by matching the asset key to component id/label
            target_component = None
            for component in project.components:
                # Match by ID or label (components create assets with their ID)
                if component.id == request.target or component.label == request.target:
                    target_component = component
                    break

            # If we found a matching component, update its upstream_asset_keys
            updated_components = None
            if target_component:
                # Get all existing upstream keys from the target component
                existing_keys = []
                if target_component.attributes and "upstream_asset_keys" in target_component.attributes:
                    existing_str = target_component.attributes["upstream_asset_keys"]
                    if existing_str:
                        existing_keys = [k.strip() for k in existing_str.split(",")]

                # Add the new source key if not already present -- but only into a field the component's schema
                # accepts. A polars_pipeline (and most library components) has no `upstream_asset_keys`; writing it
                # made Dagster refuse to load the whole project. Those get the lineage from the post_processing block
                # written below, which works for any component.
                field = _upstream_field_for(project_service._get_project_dir(project), target_component, len(existing_keys) + 1)
                if request.source not in existing_keys and field == "upstream_asset_keys":
                    existing_keys.append(request.source)
                    # Update the component's attributes
                    if not target_component.attributes:
                        target_component.attributes = {}
                    target_component.attributes["upstream_asset_keys"] = ", ".join(existing_keys)
                    updated_components = project.components
                    print(f"[Custom Lineage] Updated upstream_asset_keys for '{target_component.label}': {existing_keys}", flush=True)
                elif field != "upstream_asset_keys":
                    print(f"[Custom Lineage] '{target_component.label}' has no upstream field to write; post_processing carries the lineage", flush=True)

            # Update project with both lineage and possibly updated components
            update_data = ProjectUpdate(custom_lineage=updated_lineage)
            if updated_components:
                update_data.components = updated_components

            updated_project = project_service.update_project(project_id, update_data)

            # Write custom lineage as a native defs.yaml post_processing block
            try:
                project_service._write_post_processing_defs_yaml(updated_project)
            except Exception as write_err:
                print(f"⚠️  Warning: Failed to write custom-lineage defs.yaml: {write_err}", flush=True)
                # Continue anyway - the lineage is saved in the DB

            # If component wasn't found in project.components, try to update YAML file directly
            if not target_component:
                print(f"[Custom Lineage] Component '{request.target}' not in project.components list, updating YAML directly...", flush=True)
                try:
                    project_dir = project_service._get_project_dir(updated_project)
                    module_name = project_service.get_project_root_module(updated_project)

                    # Try both flat and src layouts
                    flat_defs_dir = project_dir / module_name / "defs" / request.target
                    src_defs_dir = project_dir / "src" / module_name / "defs" / request.target

                    yaml_path = None
                    if (flat_defs_dir / "defs.yaml").exists():
                        yaml_path = flat_defs_dir / "defs.yaml"
                    elif (src_defs_dir / "defs.yaml").exists():
                        yaml_path = src_defs_dir / "defs.yaml"

                    if yaml_path:
                        import yaml
                        with open(yaml_path, 'r', encoding='utf-8') as f:
                            yaml_data = yaml.safe_load(f)

                        if 'attributes' not in yaml_data:
                            yaml_data['attributes'] = {}

                        # Get existing upstream keys
                        existing_keys = []
                        if 'upstream_asset_keys' in yaml_data['attributes']:
                            existing_str = yaml_data['attributes']['upstream_asset_keys']
                            if existing_str:
                                existing_keys = [k.strip() for k in existing_str.split(",")]

                        # Add new source key if not already present, and only where the schema allows it (see above).
                        from types import SimpleNamespace
                        yaml_component = SimpleNamespace(attributes=yaml_data['attributes'], component_type=yaml_data.get('type') or '')
                        yaml_field = _upstream_field_for(project_dir, yaml_component, len(existing_keys) + 1)
                        if request.source not in existing_keys and yaml_field == "upstream_asset_keys":
                            existing_keys.append(request.source)
                            yaml_data['attributes']['upstream_asset_keys'] = ", ".join(existing_keys)

                            with open(yaml_path, 'w', encoding='utf-8') as f:
                                yaml.dump(yaml_data, f, default_flow_style=False, sort_keys=False)

                            print(f"[Custom Lineage] Updated YAML for '{request.target}' with upstream_asset_keys: {existing_keys}", flush=True)
                except Exception as yaml_err:
                    print(f"⚠️  Warning: Failed to update YAML for '{request.target}': {yaml_err}", flush=True)

            return updated_project

        return project
    except HTTPException:
        raise
    except Exception as e:
        print(f"❌ Error adding custom lineage: {e}", flush=True)
        print(traceback.format_exc(), flush=True)
        raise HTTPException(status_code=500, detail=f"Failed to add custom lineage: {str(e)}")


@router.delete("/{project_id}/custom-lineage", response_model=Project, dependencies=[Depends(local_only)])
async def remove_custom_lineage(project_id: str, request: CustomLineageRequest):
    """Remove a custom lineage edge between two assets."""
    from ..models.project import ProjectUpdate
    import traceback

    try:
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        # Remove the custom lineage edge
        updated_lineage = [
            edge for edge in project.custom_lineage
            if not (edge.source == request.source and edge.target == request.target)
        ]

        # Also update the target component's upstream_asset_keys if it's a component
        target_component = None
        for component in project.components:
            if component.id == request.target or component.label == request.target:
                target_component = component
                break

        updated_components = None
        if target_component and target_component.attributes and "upstream_asset_keys" in target_component.attributes:
            # Get existing upstream keys
            existing_str = target_component.attributes["upstream_asset_keys"]
            if existing_str:
                existing_keys = [k.strip() for k in existing_str.split(",")]
                # Remove the source key
                if request.source in existing_keys:
                    existing_keys.remove(request.source)
                    # Update the attribute
                    if existing_keys:
                        target_component.attributes["upstream_asset_keys"] = ", ".join(existing_keys)
                    else:
                        # Remove the field entirely if no keys left
                        del target_component.attributes["upstream_asset_keys"]
                    updated_components = project.components
                    print(f"[Custom Lineage] Removed '{request.source}' from upstream_asset_keys for '{target_component.label}': {existing_keys}", flush=True)

        # Connecting fills in the singular field too (regenerate-assets does), so removing has to clear it. Left behind,
        # the step still read the source and the line came straight back.
        was_drawn = len(updated_lineage) != len(project.custom_lineage)
        if was_drawn and target_component and (target_component.attributes or {}).get("upstream_asset_key") == request.source:
            del target_component.attributes["upstream_asset_key"]
            updated_components = project.components

        # Update project with both lineage and possibly updated components
        update_data = ProjectUpdate(custom_lineage=updated_lineage)
        if updated_components:
            update_data.components = updated_components

        updated_project = project_service.update_project(project_id, update_data)

        # Update custom lineage defs.yaml post_processing block
        try:
            project_service._write_post_processing_defs_yaml(updated_project)
        except Exception as write_err:
            print(f"⚠️  Warning: Failed to write custom-lineage defs.yaml: {write_err}", flush=True)
            # Continue anyway - the lineage is saved in the DB

        return updated_project
    except HTTPException:
        raise
    except Exception as e:
        print(f"❌ Error removing custom lineage: {e}", flush=True)
        print(traceback.format_exc(), flush=True)
        raise HTTPException(status_code=500, detail=f"Failed to remove custom lineage: {str(e)}")


class InsertStepRequest(BaseModel):
    """Put a step that was just added where it was dropped on the map: after one step, before another, or between two."""
    step: str
    after: str | None = None
    before: str | None = None


def _leads_to(lines, start: str, end: str) -> bool:
    """Can you get from `start` to `end` by following the lines?"""
    seen, todo = set(), [start]
    while todo:
        at = todo.pop()
        if at == end:
            return True
        if at not in seen:
            seen.add(at)
            todo += [target for source, target in lines if source == at]
    return False


def _component_making(project, asset_key: str):
    return next((c for c in project.components
                 if asset_key in (c.id, c.label, (c.attributes or {}).get("asset_name"))), None)


def _read_instead(attributes: dict, old: str, new: str) -> bool:
    """Point every "what it reads" field from `old` to `new`. False when none of them named `old`."""
    changed = False
    for field, value in attributes.items():
        if field in ("asset_key", "asset_keys") or not field.endswith(("asset_key", "asset_keys")):
            continue
        if isinstance(value, list):
            swapped = [new if v == old else v for v in value]
        elif isinstance(value, str):
            keys = [k.strip() for k in value.split(",")]
            swapped = ", ".join(new if k == old else k for k in keys) if old in keys else value
        else:
            continue
        if swapped != value:
            attributes[field] = swapped
            changed = True
    return changed


_step_locks: dict[str, asyncio.Lock] = {}


def _steps_lock(project_id: str) -> asyncio.Lock:
    """Connecting a step and taking it out again don't get in between each other's saves. Not held while the project is read."""
    return _step_locks.setdefault(project_id, asyncio.Lock())


def _left_as_it_was(project_id: str, was, e: Exception) -> HTTPException:
    from ..models.project import ProjectUpdate
    back = project_service.update_project(
        project_id, ProjectUpdate(components=was.components, custom_lineage=was.custom_lineage, graph=was.graph))
    project_service._write_post_processing_defs_yaml(back)
    asset_introspection_service.clear_cache(project_id)
    detail = e.detail if isinstance(e, HTTPException) else str(e)
    return HTTPException(status_code=400, detail=f"It couldn't go there, so its neighbours were left as they were: {detail}")


@router.post("/{project_id}/insert-step", response_model=Project, dependencies=[Depends(local_only)])
async def insert_step(project_id: str, request: InsertStepRequest):
    """Connect a new step to its neighbours in one go. If the project doesn't load that way, everything is put back."""
    from ..models.project import ProjectUpdate

    async with _steps_lock(project_id):
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        known = {n.data.get("asset_key", n.id) for n in project.graph.nodes if n.node_kind == "asset"}
        missing = [k for k in (request.step, request.after, request.before) if k and k not in known]
        if missing:
            raise HTTPException(status_code=400, detail=f"Not found in this project: {', '.join(missing)}")

        was = project.model_copy(deep=True)
        lines = {(e.source, e.target) for e in project.graph.edges}
        ids = {n.data.get("asset_key", n.id): n.id for n in project.graph.nodes}
        try:
            if request.after and (ids[request.after], ids[request.step]) not in lines:
                await add_custom_lineage(project_id, CustomLineageRequest(source=request.after, target=request.step))
            if request.before:
                project = project_service.get_project(project_id)
                component = _component_making(project, request.before)
                swapped = bool(request.after and component and component.attributes
                               and _read_instead(component.attributes, request.after, request.step))
                lineage = [e for e in project.custom_lineage if (e.source, e.target) != (request.after, request.before)]
                drawn = len(lineage) != len(project.custom_lineage)
                if drawn or swapped:
                    project = project_service.update_project(
                        project_id, ProjectUpdate(components=project.components, custom_lineage=lineage))
                    project_service._write_post_processing_defs_yaml(project)
                if drawn or not swapped:
                    await add_custom_lineage(project_id, CustomLineageRequest(source=request.step, target=request.before))
        except Exception as e:
            raise _left_as_it_was(project_id, was, e)
    try:
        return await refresh_project_assets(project_service.get_project(project_id))
    except Exception as e:
        async with _steps_lock(project_id):
            now = project_service.get_project(project_id)
            if now and not {c.id for c in was.components} <= {c.id for c in now.components}:
                return now  # taken out again in the meantime
            raise _left_as_it_was(project_id, was, e)


class TakeOutStepsRequest(BaseModel):
    """`after`/`before`: where a step was dropped on the map. Its neighbours are joined up again."""
    components: list[str]
    after: str | None = None
    before: str | None = None


class TakenOut(BaseModel):
    project: Project
    token: str


@router.post("/{project_id}/take-out-steps", response_model=TakenOut, dependencies=[Depends(local_only)])
async def take_out_steps(project_id: str, request: TakeOutStepsRequest):
    """Undo of adding steps (or a removal that can be undone). Doesn't read the project again: the caller does, afterwards."""
    async with _steps_lock(project_id):
        return await _take_out(project_id, request)


async def _take_out(project_id: str, request: TakeOutStepsRequest):
    from ..models.project import ProjectUpdate
    from ..services import step_undo

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    before = await asyncio.to_thread(step_undo.snapshot, project, project_dir)
    ids = set(request.components)
    keys = {n.data.get("asset_key", n.id) for n in project.graph.nodes
            if n.node_kind == "asset" and ({n.id, n.data.get("component_id")} & ids)}

    # Lines first: removing one also takes the key out of the settings of the step it goes to.
    for line in [e for e in project.custom_lineage if (e.source in keys) != (e.target in keys)]:
        await remove_custom_lineage(project_id, CustomLineageRequest(source=line.source, target=line.target))
    if request.after and request.before and not {request.after, request.before} & keys:
        project = project_service.get_project(project_id)
        component = _component_making(project, request.before)
        if component and component.attributes and any([_read_instead(component.attributes, k, request.after) for k in keys]):
            project_service.update_project(project_id, ProjectUpdate(components=project.components))
        else:
            at = {n.id: n.data.get("asset_key", n.id) for n in project.graph.nodes}
            known = {(at.get(e.source), at.get(e.target)) for e in project.graph.edges}
            if (request.after, request.before) not in known and {request.after, request.before} <= set(at.values()):
                await add_custom_lineage(project_id, CustomLineageRequest(source=request.after, target=request.before))
    gone = 0
    for component_id in request.components:
        try:
            await delete_component_instance(project_id, component_id, cascade=True, refresh=False)
            gone += 1
        except HTTPException as e:
            if e.status_code != 404:
                raise
    if not gone:
        raise HTTPException(status_code=404, detail="It isn't in this project any more.")
    project = project_service.get_project(project_id)
    after = await asyncio.to_thread(step_undo.snapshot, project, project_dir)
    return TakenOut(project=project, token=step_undo.keep(project_id, before, after))


class PutBackRequest(BaseModel):
    token: str


@router.post("/{project_id}/put-back-steps", response_model=Project, dependencies=[Depends(local_only)])
async def put_back_steps(project_id: str, request: PutBackRequest):
    """Everything take_out_steps changed, as it was."""
    async with _steps_lock(project_id):
        return await _put_back(project_id, request)


async def _put_back(project_id: str, request: PutBackRequest):
    from ..models.project import ProjectUpdate
    from ..services import step_undo

    project = project_service.get_project(project_id)
    record = step_undo.kept(project_id, request.token)
    if not project or not record:
        raise HTTPException(status_code=404, detail="This can't be put back any more: Designer was restarted since.")
    project_dir = project_service._get_project_dir(project)
    files = await asyncio.to_thread(step_undo.files_to_put_back, project_dir, record)
    parts = step_undo.put_back_parts(project, record)
    graph = project.graph.model_copy(update={"nodes": list(parts["nodes"].values()), "edges": list(parts["edges"].values())})
    project = project_service.update_project(project_id, ProjectUpdate(
        components=list(parts["components"].values()), custom_lineage=list(parts["custom_lineage"].values()),
        asset_field_overrides=parts["asset_field_overrides"], graph=graph))
    # Last: saving wrote some of these itself, not always to the letter.
    await asyncio.to_thread(step_undo.write_files, project_dir, files)
    asset_introspection_service.clear_cache(project_id)
    step_undo.forget(request.token)
    return project


class AssetFieldOverridesRequest(BaseModel):
    """description/group_name/owners/tags/kinds overrides for one asset.
    All fields None/empty clears the override entirely rather than
    writing an empty entry. `kinds` REPLACES the asset's own kind tags
    (confirmed directly -- Dagster's post_processing does not merge
    kinds), so callers should seed their edit form from the asset's
    CURRENT kinds rather than starting blank, so a save reflects a
    conscious edit rather than silently wiping technology-icon kinds."""
    description: str | None = None
    group_name: str | None = None
    owners: list[str] | None = None
    tags: dict[str, str] | None = None
    kinds: list[str] | None = None


@router.put("/{project_id}/asset-field-overrides/{asset_key:path}", response_model=Project, dependencies=[Depends(local_only)])
async def set_asset_field_overrides(project_id: str, asset_key: str, request: AssetFieldOverridesRequest):
    """Set (or clear, if every field is empty) group_name/owners/tags
    overrides for one asset, applied via the same defs.yaml
    post_processing mechanism as custom lineage. Unlike deps, these ARE
    valid for dbt-model targets too -- see
    project_service._write_post_processing_defs_yaml.
    """
    from ..models.project import AssetFieldOverrides, ProjectUpdate

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Same crash-risk reasoning as add_custom_lineage's validation: a
    # dangling post_processing target raises DagsterInvalidSubsetError and
    # crashes loading of the ENTIRE project, confirmed directly.
    known_asset_keys = {
        node.data.get("asset_key", node.id)
        for node in project.graph.nodes
        if node.node_kind == "asset"
    }
    if asset_key not in known_asset_keys:
        raise HTTPException(
            status_code=400,
            detail=f"Cannot set field overrides: asset key not found in this project: {asset_key}",
        )

    updated_overrides = dict(project.asset_field_overrides)
    late = updated_overrides[asset_key].late if asset_key in updated_overrides else None  # set on its own page
    if request.description or request.group_name or request.owners or request.tags or request.kinds or late:
        updated_overrides[asset_key] = AssetFieldOverrides(
            description=request.description, group_name=request.group_name,
            owners=request.owners, tags=request.tags, kinds=request.kinds, late=late,
        )
    else:
        updated_overrides.pop(asset_key, None)

    updated_project = project_service.update_project(
        project_id, ProjectUpdate(asset_field_overrides=updated_overrides),
    )
    if not updated_project:
        raise HTTPException(status_code=500, detail="Failed to save project")

    project_service._write_post_processing_defs_yaml(updated_project)
    return updated_project


@router.post("/{project_id}/dockerfile-tools", dependencies=[Depends(local_only)])
async def add_tools_to_dockerfile(project_id: str) -> dict[str, Any]:
    """Put the programs this project's steps need in its Dockerfile, after one was written."""
    from ..services import github_publish
    project = project_service.get_project(project_id)
    path = (project_service._get_project_dir(project) / "Dockerfile") if project else None
    if not path or not path.is_file():
        raise HTTPException(status_code=404, detail="This project has no Dockerfile.")
    tools = await github_publish.tools_for(project)
    path.write_text(github_publish.with_tools(path.read_text(encoding="utf-8"), tools), encoding="utf-8", newline="\n")
    return {"added": tools}


class LateRuleRequest(BaseModel):
    """`rule`: None takes it off."""
    assets: list[str] = Field(min_length=1)
    rule: LateRule | None = None


class LiveLateRuleRequest(BaseModel):
    """`assets` get the rule, or lose it when there is none. `off` lose theirs."""
    code_location: str
    assets: list[str] = Field(min_length=1)
    rule: LateRule | None = None
    off: list[str] = []


@router.post("/{project_id}/late-rule/draft")
async def draft_late_rule(project_id: str, request: LiveLateRuleRequest) -> dict[str, Any]:
    """The same for a project on Dagster+, as a pull request that is only opened when the person says so."""
    from ..services import late_rules, plus_change
    from ..services.dagster_plus_client import DagsterPlusError
    rule = request.rule
    if rule and (rule.hours is None) == (rule.by is None):
        raise HTTPException(status_code=400, detail="Say either how old it may get, or by when it has to be updated.")
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Project not found")
    try:
        return (await late_rules.draft(project, request.code_location, request.assets, rule, request.off)).model_dump()
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.put("/{project_id}/late-rule")
async def set_late_rule(project_id: str, request: LateRuleRequest) -> dict[str, Any]:
    """Say when these tables and files count as late. If the project doesn't load that way, everything is put back."""
    from ..models.project import AssetFieldOverrides, ProjectUpdate

    rule = request.rule
    if rule and (rule.hours is None) == (rule.by is None):
        raise HTTPException(status_code=400, detail="Say either how old it may get, or by when it has to be updated.")
    async with _steps_lock(project_id):
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        if project.is_dagster_plus:
            raise HTTPException(status_code=400, detail="On Dagster+ a late-data rule is part of the project's code.")
        known = {n.data.get("asset_key", n.id) for n in project.graph.nodes if n.node_kind == "asset"}
        if gone := [a for a in request.assets if a not in known]:
            raise HTTPException(status_code=400, detail=f"These aren't in the project any more: {', '.join(gone[:5])}")
        before = {k: v.model_copy(deep=True) for k, v in project.asset_field_overrides.items()}
        now = {k: v.model_copy(deep=True) for k, v in before.items()}
        for a in request.assets:
            now[a] = now.get(a, AssetFieldOverrides()).model_copy(update={"late": rule})
            if not now[a].model_dump(exclude_defaults=True):
                del now[a]

        def save(overrides):
            saved = project_service.update_project(project_id, ProjectUpdate(asset_field_overrides=overrides))
            project_service._write_post_processing_defs_yaml(saved)
            asset_introspection_service.clear_cache(project_id)
            return saved

        ok, error = await asset_introspection_service.validate_project_defs_async(save(now))
        if not ok:
            save(before)
            raise HTTPException(status_code=400, detail=f"The project doesn't load with this rule, so it was left as it was: {_safe(str(error))}")
    return {"assets": len(request.assets)}


class AssetPostProcessingRuleRequest(BaseModel):
    target: str
    group_name: str | None = None
    owners: list[str] | None = None
    tags: dict[str, str] | None = None


class SetPostProcessingRulesRequest(BaseModel):
    """Replaces the project's ENTIRE list of rules -- matches the
    list-editor UI (add/edit/remove rows, one Save), simpler than
    per-rule CRUD for a feature with no natural per-rule identity (two
    rules could legitimately share the same target selector)."""
    rules: list[AssetPostProcessingRuleRequest]


@router.put("/{project_id}/post-processing-rules", response_model=Project, dependencies=[Depends(local_only)])
async def set_post_processing_rules(project_id: str, request: SetPostProcessingRulesRequest):
    """Replace the project's project-wide post_processing rules (selector-
    based target, e.g. `tag:critical=true` / `key:core/stg_*` / `*` --
    not a single literal asset key, see AssetPostProcessingRule). This is
    the one mechanism that can apply group_name/owners/tags to MANY
    assets in a single rule; AssetFieldOverrides only ever targets one.
    """
    from ..models.project import AssetPostProcessingRule, ProjectUpdate

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Rules carry free-text selector syntax with no syntax validation at
    # all (unlike AssetFieldOverrides' literal-key check) -- a typo'd
    # selector here is caught by the pre-flight check below, not before.
    previous_rules = list(project.asset_post_processing_rules)

    rules = [
        AssetPostProcessingRule(target=r.target, group_name=r.group_name, owners=r.owners, tags=r.tags)
        for r in request.rules
        if r.target.strip()
    ]

    updated_project = project_service.update_project(
        project_id, ProjectUpdate(asset_post_processing_rules=rules),
    )
    if not updated_project:
        raise HTTPException(status_code=500, detail="Failed to save project")

    project_service._write_post_processing_defs_yaml(updated_project)

    # Pre-flight check -- Dagster's definitions loading is all-or-nothing,
    # so a single bad selector here (or a bad defs.yaml write from any
    # OTHER recent edit this didn't cause) would otherwise go unnoticed
    # until the next time someone tries to open or preview the project.
    # Roll back rather than leave a broken project.yaml + defs.yaml the
    # user has no clue just happened.
    ok, error = await asset_introspection_service.validate_project_defs_async(updated_project)
    if not ok:
        reverted_project = project_service.update_project(
            project_id, ProjectUpdate(asset_post_processing_rules=previous_rules),
        )
        if reverted_project:
            project_service._write_post_processing_defs_yaml(reverted_project)
        raise HTTPException(
            status_code=400,
            detail=f"These rules broke the project's definitions (reverted automatically):\n\n{error}",
        )

    return updated_project


class YAMLExportResponse(BaseModel):
    """Response from YAML export."""
    yaml_content: str
    filename: str


class YAMLImportRequest(BaseModel):
    """Request to import YAML pipeline."""
    yaml_content: str


@router.get("/{project_id}/export-yaml", response_model=YAMLExportResponse)
async def export_project_yaml(project_id: str):
    """Export project components as multi-document YAML.

    This generates a single YAML file with all components separated by `---`.
    Includes:
    - All component definitions
    - DependencyGraphComponent with edge information
    - Component attributes and configuration

    The exported YAML can be version controlled and imported back later.
    """
    import yaml

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Generate YAML documents for each component
    yaml_docs = []

    for component in project.components:
        doc = {
            'type': component.component_type,
            'attributes': component.attributes
        }

        # Add optional fields if present
        if component.label and component.label != component.id:
            doc['label'] = component.label
        if component.description:
            doc['description'] = component.description
        if hasattr(component, 'translation') and component.translation:
            doc['translation'] = component.translation
        if hasattr(component, 'post_processing') and component.post_processing:
            doc['post_processing'] = component.post_processing

        yaml_docs.append(yaml.dump(doc, default_flow_style=False, sort_keys=False))

    # Combine with --- separators
    yaml_content = "\n---\n\n".join(yaml_docs)

    # Generate filename
    project_name = project.name.replace(" ", "_").lower()
    filename = f"{project_name}_pipeline.yaml"

    return YAMLExportResponse(
        yaml_content=yaml_content,
        filename=filename
    )


@router.post("/{project_id}/import-yaml", response_model=Project, dependencies=[Depends(local_only)])
async def import_project_yaml(project_id: str, request: YAMLImportRequest):
    """Import pipeline components from multi-document YAML.

    This replaces the project's components with those defined in the YAML.
    The YAML should contain documents separated by `---`, where each document defines a component.

    After import:
    - Existing components are replaced
    - Assets are regenerated from the new components
    - Graph is updated with new nodes and edges

    Example YAML format:
    ```yaml
    type: dagster_component_templates.RestApiFetcherComponent
    attributes:
      asset_name: api_data
      api_url: https://api.example.com/data

    ---

    type: dagster_component_templates.DependencyGraphComponent
    attributes:
      edges:
        - source: api_data
          target: cleaned_data
    ```
    """
    import yaml

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    try:
        # Parse multi-document YAML
        documents = list(yaml.safe_load_all(request.yaml_content))

        if not documents:
            raise HTTPException(status_code=400, detail="No YAML documents found")

        # Clear existing components
        project.components = []

        # Create components from YAML documents
        from ..models.component import ComponentInstance
        import uuid

        for i, doc in enumerate(documents):
            if not isinstance(doc, dict):
                raise HTTPException(
                    status_code=400,
                    detail=f"Document {i+1} is not a valid YAML object"
                )

            if 'type' not in doc:
                raise HTTPException(
                    status_code=400,
                    detail=f"Document {i+1} is missing 'type' field"
                )

            # Create component instance
            component = ComponentInstance(
                id=str(uuid.uuid4()),
                component_type=doc['type'],
                label=doc.get('label', doc.get('attributes', {}).get('asset_name', f"component_{i+1}")),
                description=doc.get('description', ''),
                attributes=doc.get('attributes', {}),
                translation=doc.get('translation'),
                post_processing=doc.get('post_processing'),
                is_asset_factory=True  # Assume all imported components are asset factories
            )

            project.components.append(component)

        # Save updated project
        updated_project = project_service.update_project(
            project_id,
            ProjectUpdate(components=project.components)
        )

        # Regenerate assets from the imported components
        try:
            asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(updated_project)

            # Update graph with regenerated assets
            non_asset_nodes = [n for n in updated_project.graph.nodes if n.node_kind != "asset"]
            updated_project.graph.nodes = non_asset_nodes + asset_nodes
            updated_project.graph.edges = asset_edges

            # Save again with updated graph
            updated_project = project_service.update_project(
                project_id,
                ProjectUpdate(graph=updated_project.graph)
            )
        except Exception as e:
            print(f"⚠️  Failed to regenerate assets after import: {e}")
            # Continue anyway - assets can be regenerated manually

        return updated_project

    except yaml.YAMLError as e:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid YAML: {str(e)}"
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to import YAML: {str(e)}"
        )


@router.get("/{project_id}/community-component/{component_id}")
async def get_community_component_config(project_id: str, component_id: str):
    """Get the configuration of an installed community component.

    Args:
        project_id: Project ID
        component_id: Component folder name (e.g., "duckdb_table_writer")

    Returns:
        Component configuration from defs.yaml
    """
    import yaml
    from pathlib import Path

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)

    # See delete_component_instance's comment on the same bug: `directory_name`
    # is the project's own folder name, not the src/ package name, and using
    # it here built a path that never matched the real defs/ folder for any
    # project where those two differ (routinely true for imported projects).
    instance_dir = await asyncio.to_thread(find_defs_dir, project_dir, component_id)
    defs_yaml_path = instance_dir / "defs.yaml" if instance_dir else None

    if not defs_yaml_path or not defs_yaml_path.exists():
        raise HTTPException(
            status_code=404,
            detail=f"Community component '{component_id}' not found or not configured"
        )

    try:
        with open(defs_yaml_path, 'r') as f:
            defs_data = yaml.safe_load(f)

        # Also try to get manifest data for icon and category
        component_type = defs_data.get('type', '')
        component_dir = defs_yaml_path.parent.parent.parent / "components" / component_id
        manifest_path = component_dir / "manifest.yaml"

        icon = "package"  # Default icon
        category = "unknown"
        display_name = component_id.replace('_', ' ').title()

        if manifest_path.exists():
            try:
                with open(manifest_path, 'r') as f:
                    manifest_data = yaml.safe_load(f)
                    icon = manifest_data.get('icon', icon)
                    category = manifest_data.get('category', category)
                    display_name = manifest_data.get('name', display_name)
            except Exception as e:
                print(f"Failed to read manifest for {component_id}: {e}", flush=True)

        return {
            "component_id": component_id,
            "component_type": component_type,
            "attributes": defs_data.get('attributes', {}),
            "icon": icon,
            "category": category,
            "display_name": display_name,
        }
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to read component configuration: {str(e)}"
        )


# ============================================================================
# Partition & Config Endpoints
# ============================================================================


class PartitionInfoResponse(BaseModel):
    """Response containing partition information for an asset."""
    asset_key: str
    is_partitioned: bool
    partitions_def: dict | None = None


class RunSetting(BaseModel):
    """One thing a step can be told for a single run."""
    name: str
    kind: str  # text, whole, number, yes_no, choice, list or other
    description: str | None = None
    required: bool = False
    default: Any = None
    choices: list[str] | None = None


class StepRunSettings(BaseModel):
    asset_key: str
    op_name: str  # what Dagster files the step's run settings under
    fields: list[RunSetting]


class RunSettingsRequest(BaseModel):
    asset_keys: list[str]


class RunSettingsResponse(BaseModel):
    """Only the steps that take run settings; most take none."""
    steps: list[StepRunSettings]


class PartitionKeyStatus(BaseModel):
    key: str
    status: str  # 'materialized' | 'failed' | 'materializing' | 'missing'


class PartitionRun(BaseModel):
    """A contiguous run of partition keys (by position in the full key list)."""
    start: str
    end: str
    count: int


class PartitionStatusResponse(BaseModel):
    asset_key: str
    is_partitioned: bool
    total: int = 0
    materialized: int = 0
    failed: int = 0
    materializing: int = 0
    missing: int = 0
    # Capped -- see _PARTITION_KEYS_CAP. `total`/the per-status counts
    # above are always computed from the FULL set even when `keys` is
    # truncated, so KPIs stay accurate even for assets with thousands of
    # partitions (e.g. years of daily/hourly cadence).
    keys: list[PartitionKeyStatus] = []
    truncated: bool = False
    # Missing/failed partitions compressed into contiguous runs over the FULL
    # key list (not the capped `keys` above), so "backfill all missing" is
    # exact even for hundreds of thousands of partitions -- each run is one
    # `dg launch --partition-range`.
    missing_runs: list[PartitionRun] = []
    failed_runs: list[PartitionRun] = []
    # False for multi-dimensional partitions -- MultiPartitionStatuses
    # is a 2D matrix this endpoint doesn't attempt to flatten yet.
    supported: bool = True


_PARTITION_KEYS_CAP = 2000


def _partition_status_from_graphql(partition_keys: list[str], statuses: dict | None) -> tuple[list[str], bool]:
    """Returns (status-per-key aligned to partition_keys, supported).
    `statuses` is the raw assetPartitionStatuses union member dict from
    either Dagster+ or a local `dagster dev` instance -- same shape
    either way, same Dagster GraphQL schema underneath."""
    key_status = ["missing"] * len(partition_keys)
    if not statuses:
        return key_status, True
    typename = statuses.get("__typename")
    if typename == "DefaultPartitionStatuses":
        index = {k: i for i, k in enumerate(partition_keys)}
        for k in statuses.get("materializedPartitions") or []:
            if k in index: key_status[index[k]] = "materialized"
        for k in statuses.get("failedPartitions") or []:
            if k in index: key_status[index[k]] = "failed"
        for k in statuses.get("materializingPartitions") or []:
            if k in index: key_status[index[k]] = "materializing"
        return key_status, True
    if typename == "TimePartitionStatuses":
        index = {k: i for i, k in enumerate(partition_keys)}
        for r in statuses.get("ranges") or []:
            start_i = index.get(r.get("startKey"))
            end_i = index.get(r.get("endKey"))
            if start_i is None or end_i is None:
                continue
            status = (r.get("status") or "").lower()
            for i in range(min(start_i, end_i), max(start_i, end_i) + 1):
                key_status[i] = status
        return key_status, True
    # MultiPartitionStatuses (2D) -- not flattened yet.
    return key_status, False


def _status_runs(partition_keys: list[str], key_status: list[str], wanted: str) -> list[PartitionRun]:
    runs: list[PartitionRun] = []
    run_start: int | None = None
    for i, st in enumerate(key_status + [None]):  # sentinel closes a trailing run
        if st == wanted:
            if run_start is None:
                run_start = i
        elif run_start is not None:
            runs.append(PartitionRun(start=partition_keys[run_start], end=partition_keys[i - 1], count=i - run_start))
            run_start = None
    return runs


def _build_partition_status_response(asset_key: str, partition_keys: list[str], statuses: dict | None) -> PartitionStatusResponse:
    key_status, supported = _partition_status_from_graphql(partition_keys, statuses)
    truncated = len(partition_keys) > _PARTITION_KEYS_CAP
    # Keep the most RECENT partitions when truncating -- for time-window
    # cadences, partition_keys is chronological and the tail is what
    # users actually care about (has anything materialized recently),
    # not the oldest history.
    shown = list(zip(partition_keys, key_status))[-_PARTITION_KEYS_CAP:] if truncated else list(zip(partition_keys, key_status))
    return PartitionStatusResponse(
        asset_key=asset_key,
        is_partitioned=True,
        total=len(partition_keys),
        materialized=key_status.count("materialized"),
        failed=key_status.count("failed"),
        materializing=key_status.count("materializing"),
        missing=key_status.count("missing"),
        keys=[PartitionKeyStatus(key=k, status=s) for k, s in shown],
        truncated=truncated,
        missing_runs=_status_runs(partition_keys, key_status, "missing"),
        failed_runs=_status_runs(partition_keys, key_status, "failed"),
        supported=supported,
    )


@router.get("/{project_id}/assets/{asset_key:path}/partition-status", response_model=PartitionStatusResponse)
async def get_asset_partition_status(project_id: str, asset_key: str):
    """Per-partition materialization status -- the matrix Dagster+'s own
    UI shows (which partitions are materialized/failed/missing), for
    BOTH local and cloud projects. Local hits the project's own
    `dagster dev` GraphQL; cloud hits Dagster+'s. Same query shape --
    it's the same Dagster GraphQL schema underneath either way."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    from ..services.dagster_plus_client import query as dp_query, DagsterPlusError, ASSET_PARTITION_STATUS_QUERY

    path = [seg for seg in asset_key.split("/") if seg]

    if getattr(project, "is_dagster_plus", False):
        try:
            data = await dp_query(
                project.dagster_plus_org or "", project.dagster_plus_deployment or "",
                project_dagster_plus_token(project), ASSET_PARTITION_STATUS_QUERY,
                variables={"assetKey": {"path": path}}, region=project.dagster_plus_region,
            )
        except DagsterPlusError as e:
            raise HTTPException(status_code=502, detail=f"Failed to fetch partition status from Dagster+: {e}")
        node = data.get("assetNodeOrError") or {}
    else:
        from .runs import _run_local_query
        from .dagster_webserver import resolve_local_graphql_port
        try:
            data = await _run_local_query(resolve_local_graphql_port(project_id), ASSET_PARTITION_STATUS_QUERY, {"assetKey": {"path": path}})
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"Couldn't reach local Dagster GraphQL. Is `dg dev` running? ({e})")
        node = data.get("assetNodeOrError") or {}

    if node.get("__typename") != "AssetNode" or not node.get("partitionKeys"):
        return PartitionStatusResponse(asset_key=asset_key, is_partitioned=False)

    return _build_partition_status_response(asset_key, node["partitionKeys"], node.get("assetPartitionStatuses"))


class PartitionDetailResponse(BaseModel):
    asset_key: str
    partition: str
    last_run_id: str | None = None
    last_run_status: str | None = None
    last_run_start_time: float | None = None
    last_run_end_time: float | None = None
    last_materialized_at: float | None = None
    last_materialization_run_id: str | None = None


class MaterializePartitionRequest(BaseModel):
    partition: str


class MaterializePartitionResponse(BaseModel):
    success: bool
    message: str
    run_id: str | None = None


@router.get("/{project_id}/assets/{asset_key:path}/partitions/{partition}/detail", response_model=PartitionDetailResponse)
async def get_asset_partition_detail(project_id: str, asset_key: str, partition: str):
    """What happened to one specific partition last -- its most recent
    run (with a link-able run id) and materialization timestamp. Kept
    separate from the bulk status matrix since prefetching this for
    every partition (sometimes thousands) would be far too expensive;
    this is fetched on demand when a user clicks one cell."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    from ..services.dagster_plus_client import query as dp_query, DagsterPlusError, ASSET_PARTITION_DETAIL_QUERY

    path = [seg for seg in asset_key.split("/") if seg]
    variables = {"assetKey": {"path": path}, "partition": partition}

    if getattr(project, "is_dagster_plus", False):
        try:
            data = await dp_query(
                project.dagster_plus_org or "", project.dagster_plus_deployment or "",
                project_dagster_plus_token(project), ASSET_PARTITION_DETAIL_QUERY,
                variables=variables, region=project.dagster_plus_region,
            )
        except DagsterPlusError as e:
            raise HTTPException(status_code=502, detail=f"Failed to fetch partition detail from Dagster+: {e}")
        node = data.get("assetNodeOrError") or {}
    else:
        from .runs import _run_local_query
        from .dagster_webserver import resolve_local_graphql_port
        try:
            data = await _run_local_query(resolve_local_graphql_port(project_id), ASSET_PARTITION_DETAIL_QUERY, variables)
        except Exception as e:
            raise HTTPException(status_code=502, detail=f"Couldn't reach local Dagster GraphQL. Is `dg dev` running? ({e})")
        node = data.get("assetNodeOrError") or {}

    if node.get("__typename") != "AssetNode":
        raise HTTPException(status_code=404, detail=f"Asset '{asset_key}' not found.")

    run = node.get("latestRunForPartition") or {}
    mats = node.get("latestMaterializationByPartition") or []
    mat = mats[0] if mats and mats[0] else None
    # MaterializationEvent.timestamp is epoch millis (unlike Run's
    # startTime/endTime, which are epoch seconds) -- normalize to
    # seconds so the frontend can treat every timestamp field uniformly.
    mat_ts = (mat or {}).get("timestamp")

    return PartitionDetailResponse(
        asset_key=asset_key,
        partition=partition,
        last_run_id=run.get("runId"),
        last_run_status=(run.get("status") or "").lower() or None,
        last_run_start_time=run.get("startTime"),
        last_run_end_time=run.get("endTime"),
        last_materialized_at=(float(mat_ts) / 1000) if mat_ts is not None else None,
        last_materialization_run_id=(mat or {}).get("runId"),
    )


@router.post("/{project_id}/assets/{asset_key:path}/partitions/{partition}/materialize", response_model=MaterializePartitionResponse)
async def materialize_asset_partition(project_id: str, asset_key: str, partition: str):
    """Materialize one asset for one partition. Local reuses the
    existing `dg launch --partition` flow (via /materialize) -- this
    endpoint is really just for Dagster+, where it resolves the job
    selector and fires a real launchRun mutation against the live
    deployment. A one-click action that launches real production
    compute, so keep it scoped to exactly one asset + one partition
    rather than ever falling back to "materialize everything"."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=400, detail="Use /materialize for local projects.")

    return await _start_run(_ask_dagster(project), asset_key, partition)


def _ask_dagster(project: Project, sandbox: bool = False):
    """Asks the project's Dagster+ deployment, or its sandbox on this computer. Both understand the same questions."""
    from ..services import designer_loc_service
    from ..services.dagster_plus_client import query as dp_query

    async def ask(gql: str, variables: dict) -> dict:
        if not sandbox:
            return await dp_query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_dagster_plus_token(project),
                                  gql, variables=variables, region=project.dagster_plus_region)
        said = await designer_loc_service.proxy_graphql(project.id, gql, variables)
        if said.get("errors"):
            raise RuntimeError(said["errors"][0].get("message") or "Dagster gave no reason.")
        return said.get("data") or {}
    return ask


async def _start_run(ask, asset_key: str, partition: str | None = None) -> MaterializePartitionResponse:
    """Starts a run of exactly one asset. It never falls back to a whole job."""
    from ..services.dagster_plus_client import ASSET_TO_RUN_QUERY, LAUNCH_PARTITION_RUN_MUTATION, DagsterPlusError

    path = [seg for seg in asset_key.split("/") if seg]
    try:
        node = (await ask(ASSET_TO_RUN_QUERY, {"assetKey": {"path": path}})).get("assetNodeOrError") or {}
        repo = node.get("repository") or {}
        jobs = node.get("jobNames") or []
        if node.get("__typename") != "AssetNode" or not repo.get("name"):
            raise HTTPException(status_code=404, detail=f"Dagster doesn't know '{asset_key}'. It may have been renamed or removed since the map was read.")
        if not node.get("isMaterializable") or not jobs:
            raise HTTPException(status_code=400, detail=f"'{asset_key}' is filled outside Dagster, so there is nothing to run.")
        if node.get("isPartitioned") and not partition:
            raise HTTPException(status_code=400, detail=f"'{asset_key}' is built in parts. Pick the part to run.")
        # A job somebody made can have settings of its own. Dagster's own job for assets has none, and is what its Materialize button uses.
        job = next((j for j in jobs if j.startswith("__ASSET_JOB")), jobs[0])
        said = (await ask(LAUNCH_PARTITION_RUN_MUTATION, {"executionParams": {
            "selector": {"jobName": job, "repositoryName": repo["name"], "repositoryLocationName": (repo.get("location") or {}).get("name"),
                         "assetSelection": [{"path": path}]},
            "runConfigData": {}, "mode": "default",
            "executionMetadata": {"tags": [{"key": "dagster/partition", "value": partition}] if partition else []},
        }})).get("launchRun") or {}
    except (DagsterPlusError, RuntimeError, httpx.HTTPError) as e:
        raise HTTPException(status_code=502, detail=f"The run couldn't be started: {e}")
    if said.get("__typename") == "LaunchRunSuccess":
        run_id = (said.get("run") or {}).get("runId")
        return MaterializePartitionResponse(success=True, message=f"Started a run of {asset_key}{f' for {partition}' if partition else ''}.", run_id=run_id)
    why = said.get("message") or "; ".join(e.get("message", "") for e in said.get("errors") or []) or f"Dagster answered {said.get('__typename')}."
    return MaterializePartitionResponse(success=False, message=why)


@router.post("/{project_id}/assets/{asset_key:path}/run", response_model=MaterializePartitionResponse)
async def run_asset_on_dagster_plus(project_id: str, asset_key: str, sandbox: bool = False):
    """Runs one asset for real, on the deployment the project shows or in its sandbox. It answers when the run has started."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not project.is_dagster_plus:
        raise HTTPException(status_code=400, detail="Use /materialize for local projects.")
    return await _start_run(_ask_dagster(project, sandbox), asset_key)


_partition_info_cache: dict[tuple[str, str], tuple[float, dict]] = {}
_PARTITION_INFO_CACHE_TTL_SECONDS = 300


class PartitionSummaryResponse(BaseModel):
    assets: dict[str, PartitionInfoResponse]


@router.get("/{project_id}/partitions-summary", response_model=PartitionSummaryResponse)
async def get_partitions_summary(project_id: str):
    """Partition info for EVERY asset from one project load.

    `/assets/{key}/partitions` starts a Python process that loads the whole
    project (7-30s) per asset, serialized behind the project's defs lock --
    so asking about N assets cost N full loads. This loads once and also
    fills that endpoint's per-asset cache, so follow-up single-asset calls
    (e.g. the partition picker) are instant.
    """
    import time as _time
    import os

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    cached = _partition_summary_cache.get(project_id)
    if cached and (_time.time() - cached[0]) < _PARTITION_INFO_CACHE_TTL_SECONDS:
        return PartitionSummaryResponse(assets=cached[1])

    from ..core.uv_binary import project_subprocess_env
    from ..services.asset_introspection_service import get_project_defs_lock
    env = project_subprocess_env(project_dir, fast_load=True)
    src = str(project_dir / "src")
    env["PYTHONPATH"] = f"{src}{os.pathsep}{env['PYTHONPATH']}" if "PYTHONPATH" in env else src
    project_python = project_service._get_project_python_path(project)
    project_module = project_service.get_project_root_module(project)

    try:
        async with get_project_defs_lock(project_id):
            result = await asyncio.to_thread(
                subprocess.run,
                [str(project_python), "-m", "scripts.show_partitions", project_module, "--all"],
                cwd=Path.cwd(), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
            )
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Timed out loading partition info")
    if result.returncode != 0:
        raise HTTPException(status_code=500, detail=f"Failed to get partition info: {(result.stderr or result.stdout)[-500:]}")

    payload = None
    for line in result.stdout.strip().split("\n"):
        if line.strip().startswith("{"):
            payload = json.loads(result.stdout.strip()[result.stdout.strip().index(line):])
            break
    if payload is None or "assets" not in payload:
        raise HTTPException(status_code=500, detail=f"No JSON found in output: {result.stdout[:200]}")

    now = _time.time()
    assets: dict[str, PartitionInfoResponse] = {}
    for key, info in payload["assets"].items():
        # Only PARTITIONED assets are reported: at 100k assets the "not partitioned" entries were ~11MB of
        # noise, and every consumer already reads a missing key as "not partitioned". The single-asset
        # endpoint answers the same way for a key absent from a fresh summary (see get_asset_partitions).
        if not info.get("is_partitioned"):
            continue
        full = {"asset_key": key, **info}
        assets[key] = PartitionInfoResponse(**full)
        _partition_info_cache[(project_id, key)] = (now, full)
    _partition_summary_cache[project_id] = (now, assets)
    return PartitionSummaryResponse(assets=assets)


_partition_summary_cache: dict[str, tuple[float, dict]] = {}


def _mentions_partitions(project_dir: Path) -> bool:
    """Whether any of the project's own code or settings contain the word "partition". Designer's bundled component classes
    (in every project) do, but only matter through a step's settings, which are read here too."""
    import os
    skip = {".venv", "venv", ".git", "node_modules", "__pycache__", ".designer_dagster_home", "dagster_designer_components"}
    for folder, dirs, files in os.walk(project_dir):
        dirs[:] = [d for d in dirs if d not in skip]
        for name in files:
            if not name.endswith((".py", ".yaml", ".yml", ".sql", ".toml", ".json", ".ipynb")):
                continue
            try:
                if b"partition" in Path(folder, name).read_bytes().lower():
                    return True
            except OSError:
                return True
    return False


async def _live_parts(project: Project, asset_key: str) -> PartitionInfoResponse:
    """The parts a live asset is made in, in the shape scripts/show_partitions.py gives for one on this computer."""
    from ..services.dagster_plus_client import ASSET_PARTS_QUERY, DagsterPlusError, query as dp_query
    try:
        data = await dp_query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_dagster_plus_token(project), ASSET_PARTS_QUERY,
                              variables={"assetKey": {"path": [s for s in asset_key.split("/") if s]}}, region=project.dagster_plus_region)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Dagster+ didn't say which parts {asset_key} is made in: {e}")
    node = data.get("assetNodeOrError") or {}
    if not node.get("isPartitioned"):
        return PartitionInfoResponse(asset_key=asset_key, is_partitioned=False)
    how, keys = node.get("partitionDefinition") or {}, node.get("partitionKeys") or []
    # Dagster describes a split by time as "Daily, starting 2026-01-01 UTC."
    kind = (how.get("description") or "").split(",")[0].strip().lower() if how.get("type") == "TIME_WINDOW" else (how.get("type") or "").lower()
    return PartitionInfoResponse(asset_key=asset_key, is_partitioned=True, partitions_def={
        "type": kind, "partition_keys": keys if len(keys) <= 200 else keys[:100] + keys[-100:], "partition_count": len(keys)})


@router.get("/{project_id}/assets/{asset_key:path}/partitions", response_model=PartitionInfoResponse)
async def get_asset_partitions(project_id: str, asset_key: str):
    """Get partition definition for an asset.

    Args:
        project_id: The project ID
        asset_key: The asset key (e.g., "my_asset" or "prefix/my_asset")

    Returns:
        PartitionInfoResponse with partition definition info
    """
    import time as _time

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    if getattr(project, "is_dagster_plus", False):  # nothing of it is on this computer, so only Dagster+ knows
        return await _live_parts(project, asset_key)
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    # A partition definition is static (compiled from the component's own
    # code, not runtime data) and this call is HEAVY -- confirmed live, 30s
    # for this project's large installed component catalog, since
    # scripts.show_partitions has to import the whole thing just like a
    # `dg launch`/`dg list defs` cold start does. Every caller (GraphEditor's
    # materialize-partition-check, IngestionsPanel's handleRun,
    # AssetDetailPage's PartitionsTab info query, the Launchpad) paid that
    # cost on every single call -- reported live as the Launchpad feeling
    # "slow all around" across open + partition-list + launch, of which
    # this 30s was one whole leg. Cache per (project, asset); same TTL
    # convention as asset introspection's own cache, just longer since this
    # changes far less often (only when the component's own config does).
    cache_key = (project_id, asset_key)
    cached = _partition_info_cache.get(cache_key)
    if cached and (_time.time() - cached[0]) < _PARTITION_INFO_CACHE_TTL_SECONDS:
        return PartitionInfoResponse(**cached[1])
    # A fresh whole-project summary lists only partitioned assets: absence means "not partitioned" (and
    # saves a full project load per asset).
    summary = _partition_summary_cache.get(project_id)
    if summary and (_time.time() - summary[0]) < _PARTITION_INFO_CACHE_TTL_SECONDS and asset_key not in summary[1]:
        return PartitionInfoResponse(asset_key=asset_key, is_partitioned=False, partitions_def=None)
    # Every run asks this first, and the real answer needs a whole project load. Most projects never mention partitions.
    if not await asyncio.to_thread(_mentions_partitions, project_dir):
        return PartitionInfoResponse(asset_key=asset_key, is_partitioned=False, partitions_def=None)

    # Get the project module name
    project_module = project_service.get_project_root_module(project)

    try:
        # Run the show_partitions.py script from backend directory.
        # project_subprocess_env fixes PATH/VIRTUAL_ENV/PYTHONHOME (see its
        # docstring) -- without that, a state-backed dbt component's
        # manifest refresh constructs its own internal DbtCliResource that
        # resolves "dbt" off PATH/VIRTUAL_ENV. This endpoint used to only
        # patch PATH; layer PYTHONPATH on top since it also needs the
        # project's src/ importable.
        import os
        from ..core.uv_binary import project_subprocess_env
        env = project_subprocess_env(project_dir, fast_load=True)
        project_src_dir = project_dir / "src"
        if "PYTHONPATH" in env:
            env["PYTHONPATH"] = f"{project_src_dir}{os.pathsep}{env['PYTHONPATH']}"
        else:
            env["PYTHONPATH"] = str(project_src_dir)

        # Get the project's Python executable
        project_python = project_service._get_project_python_path(project)

        # Serialize against any other subprocess call loading this same
        # project's defs -- see the identical lock in assets.py's preview
        # endpoint for why (shared on-disk state-backed-component cache,
        # no coordination between separate subprocess invocations otherwise).
        from ..services.asset_introspection_service import get_project_defs_lock
        async with get_project_defs_lock(project_id):
            result = await asyncio.to_thread(
                subprocess.run,
                [
                    str(project_python),
                    "-m",
                    "scripts.show_partitions",
                    project_module,
                    asset_key,
                ],
                cwd=Path.cwd(),  # Run from backend directory
                env=env,
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                # Was 30s -- confirmed live this call came in at 30.159s
                # against this project's catalog, meaning the ORIGINAL
                # timeout was already being brushed up against, not
                # comfortably inside it. Matches the realistic worst case
                # already observed elsewhere for this same kind of cold
                # catalog import (dg launch/dg list defs: 30-70s+).
                timeout=90,
            )

        if result.returncode != 0:
            # Try to parse error from stderr
            try:
                error_data = json.loads(result.stdout or result.stderr)
                raise HTTPException(
                    status_code=400,
                    detail=error_data.get("error", "Failed to get partition info")
                )
            except json.JSONDecodeError:
                raise HTTPException(
                    status_code=500,
                    detail=f"Failed to get partition info: {result.stderr}"
                )

        # Parse the JSON output - extract JSON from stdout (may have warnings before it)
        stdout = result.stdout.strip()
        # Find the first line that starts with { (the JSON output)
        for line in stdout.split('\n'):
            if line.strip().startswith('{'):
                # Found the start of JSON, get everything from here
                json_start_idx = stdout.index(line)
                json_str = stdout[json_start_idx:]
                partition_info = json.loads(json_str)
                break
        else:
            raise HTTPException(
                status_code=500,
                detail=f"No JSON found in output: {stdout[:200]}"
            )

        _partition_info_cache[cache_key] = (_time.time(), partition_info)
        return PartitionInfoResponse(**partition_info)

    except subprocess.TimeoutExpired:
        raise HTTPException(
            status_code=504,
            detail="Request timed out while fetching partition info"
        )
    except json.JSONDecodeError as e:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to parse partition info: {str(e)}"
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Error fetching partition info: {str(e)}"
        )


_SCALAR_KINDS = {"String": "text", "Int": "whole", "Float": "number", "Bool": "yes_no"}


def _live_setting(field: dict) -> RunSetting:
    """One field of Dagster's own settings listing, in the shape scripts/show_config.py gives."""
    def inside(t: dict | None) -> dict:
        t = t or {}
        wrapped = {"NullableConfigType": "ofType", "ScalarUnionConfigType": "scalarType"}.get(t.get("__typename") or "")
        return inside(t.get(wrapped)) if wrapped else t
    kind_of = inside(field.get("configType"))
    choices, name = None, kind_of.get("__typename")
    if name == "EnumConfigType":
        kind, choices = "choice", [v["value"] for v in kind_of.get("values") or []]
    elif name == "ArrayConfigType":
        kind = "list" if inside(kind_of.get("ofType")).get("givenName") == "String" else "other"
    else:
        kind = _SCALAR_KINDS.get(kind_of.get("givenName") or "", "other")
    try:
        default = json.loads(field.get("defaultValueAsJson") or "null")
    except json.JSONDecodeError:
        default = None
    return RunSetting(name=field["name"], kind=kind, description=field.get("description"), required=bool(field.get("isRequired")), default=default, choices=choices)


async def _live_run_settings(project: Project, asset_keys: list[str]) -> RunSettingsResponse:
    from ..services.dagster_plus_client import ASSET_RUN_SETTINGS_QUERY, DagsterPlusError, query as dp_query
    try:
        data = await dp_query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_dagster_plus_token(project), ASSET_RUN_SETTINGS_QUERY,
                              variables={"assetKeys": [{"path": [s for s in k.split("/") if s]} for k in asset_keys]}, region=project.dagster_plus_region)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Dagster+ didn't say what can be set for a run: {e}")
    steps: dict[str, StepRunSettings] = {}
    for node in data.get("assetNodes") or []:
        fields = ((node.get("configField") or {}).get("configType") or {}).get("fields") or []
        if fields and node.get("opName") and node["opName"] not in steps:
            steps[node["opName"]] = StepRunSettings(asset_key="/".join(node["assetKey"]["path"]), op_name=node["opName"], fields=[_live_setting(f) for f in fields])
    return RunSettingsResponse(steps=list(steps.values()))


@router.post("/{project_id}/run-settings", response_model=RunSettingsResponse)
async def get_run_settings(project_id: str, request: RunSettingsRequest):
    """What can be set for one run of these assets, as plain fields."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not request.asset_keys:
        return RunSettingsResponse(steps=[])
    if project.is_dagster_plus:
        return await _live_run_settings(project, request.asset_keys)
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    import os
    from ..core.uv_binary import project_subprocess_env
    from ..services.asset_introspection_service import get_project_defs_lock
    env = project_subprocess_env(project_dir, fast_load=True)
    env["PYTHONPATH"] = os.pathsep.join(filter(None, [str(project_dir / "src"), env.get("PYTHONPATH")]))
    try:
        async with get_project_defs_lock(project_id):  # one load of a project at a time: they share files on disk
            result = await asyncio.to_thread(
                subprocess.run,
                [str(project_service._get_project_python_path(project)), "-m", "scripts.show_config", project_service.get_project_root_module(project), *request.asset_keys],
                cwd=Path.cwd(), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Your project took too long to open.")
    said = next((line for line in reversed(result.stdout.splitlines()) if line.startswith('{"steps"')), None)
    if result.returncode != 0 or said is None:
        raise HTTPException(status_code=500, detail=(result.stderr.strip().splitlines() or ["Your project didn't open."])[-1])
    return RunSettingsResponse(**json.loads(said))


class BackfillRequest(BaseModel):
    """Request to launch a backfill for partitioned assets."""
    asset_keys: list[str]
    partition_selection: list[str] | None = Field(
        None,
        description="List of partition keys to backfill, or None for all partitions"
    )
    partition_range: dict[str, str] | None = Field(
        None,
        description="Partition range with 'start' and 'end' keys"
    )
    partition_ranges: list[dict[str, str]] | None = Field(
        None,
        description="Several {'start','end'} ranges -- each becomes one `dg launch --partition-range` "
        "(used together with partition_selection's single keys)"
    )
    asset_ranges: dict[str, list[dict[str, str]]] | None = Field(
        None,
        description="Assets that need only some of the partitions asked for, and which. A Dagster backfill keeps to "
        "these; the `dg launch` fallback can't, and runs every asset for every partition"
    )
    config: dict | None = None
    tags: dict[str, str] | None = None


class BackfillResponse(BaseModel):
    """Response from launching a backfill."""
    success: bool
    message: str
    stdout: str
    stderr: str
    # Handle for GET /backfills/{backfill_id}: the launch itself runs in the background, so
    # `success` here only means "accepted" -- this is how callers learn how it really went.
    backfill_id: str | None = None
    launches: int | None = None
    # "dagster" = a real Dagster backfill on the project's running dev server (daemon launches the
    # runs, in dependency order, in parallel); "cli" = one `dg launch` per partition, in sequence.
    engine: str | None = None


class BackfillStatus(BaseModel):
    backfill_id: str
    state: str                    # running | succeeded | failed
    total: int                    # runs planned (cli: grows when a range is expanded per partition)
    launched: int                 # runs created so far
    message: str | None = None    # failure reason, or a short success note
    expanded_range: bool = False  # True if a partition range had to be run partition by partition (cli)
    engine: str = "cli"
    finished: int | None = None   # runs that have reached a final state (dagster engine)
    failed_runs: int | None = None


# In-memory (a backfill is minutes long, within one app session); newest 50 kept.
_backfill_jobs: dict[str, dict] = {}


def _backfill_job_update(backfill_id: str | None, **fields) -> None:
    if not backfill_id or backfill_id not in _backfill_jobs:
        return
    _backfill_jobs[backfill_id].update(fields)


def _needs_single_run_policy(stderr: str | None) -> bool:
    """`dg launch --partition-range` only works when EVERY selected asset has a
    BackfillPolicy.single_run(); otherwise it raises this CheckError before creating a run."""
    return "BackfillPolicy.single_run()" in (stderr or "") or "require all selected assets to have a BackfillPolicy" in (stderr or "")


async def _expand_partition_range(project_id: str, asset_keys: list[str], start: str, end: str) -> list[str] | None:
    """The individual partition keys from `start` to `end` inclusive, from the asset's own
    partitions definition (cached from the partition picker). None if they can't be determined
    -- including when the definition is too large for show_partitions to list in full."""
    for ak in asset_keys:
        try:
            info = await get_asset_partitions(project_id, ak)
        except Exception:
            continue
        pdef = info.partitions_def or {}
        keys = pdef.get("partition_keys") or []
        if pdef.get("partition_count") and pdef["partition_count"] != len(keys):
            continue  # sampled (first/last 100) -- can't expand safely
        if start in keys and end in keys and keys.index(start) <= keys.index(end):
            return keys[keys.index(start): keys.index(end) + 1]
    return None


# backfill id -> {project_id, unpartitioned}: what the status route needs besides Dagster's own answer.
_dagster_backfills: dict[str, dict] = {}


async def _ensure_dev_server(project: Project, timeout_s: float = 90.0, backfills: bool = True) -> dict | None:
    """The project's daemon-health result, starting its dev server first if it isn't running (a real Dagster
    backfill needs the webserver + daemon; without one the backfill used to silently degrade to a slow,
    sequential `dg launch` per partition). None if it can't be brought up in time.
    Without `backfills` it's enough that Dagster answers: the part that runs backfills reports itself seconds later."""
    from ..services import dagster_backfill as dbf

    health = await _run_dagster_graphql(project, dbf.DAEMON_HEALTH_QUERY, {})
    if health is not None:
        return health
    try:
        from .dagster_webserver import start_dagster_ui
        print(f"[backfill] dev server for {project.id} isn't running; starting it", flush=True)
        await start_dagster_ui(project.id)
    except HTTPException as e:
        print(f"[backfill] couldn't start the dev server: {e.detail}", flush=True)
    except Exception as e:
        print(f"[backfill] couldn't start the dev server: {e}", flush=True)
    import time
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        health = await _run_dagster_graphql(project, dbf.DAEMON_HEALTH_QUERY, {})
        if health is not None and (not backfills or dbf.backfill_daemon_healthy(health)):
            return health
        await asyncio.sleep(2.0)
    return health


async def _reload_dev_server_locations(project: Project, timeout_s: float = 120.0) -> None:
    """Reload every code location on the project's local dev server and wait until they are LOADED
    (a reload re-runs the project's definitions build, which can take a while with dbt)."""
    from ..services import dagster_backfill as dbf
    from .dagster_webserver import resolve_local_graphql_port
    import time

    url = f"http://127.0.0.1:{resolve_local_graphql_port(project.id)}/graphql"

    async def gql(client, q, v=None):
        r = await client.post(url, json={"query": q, "variables": v or {}})
        try:
            return r.json().get("data") or {}
        except ValueError:
            return {}

    async with httpx.AsyncClient(timeout=timeout_s) as client:
        for name in dbf.location_names(await gql(client, dbf.LOCATIONS_QUERY)):
            await gql(client, dbf.RELOAD_MUTATION, {"n": name})
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            if dbf.locations_loaded(await gql(client, dbf.LOCATIONS_QUERY)):
                return
            await asyncio.sleep(1.0)


async def _try_dagster_backfill(project, project_id: str, request: "BackfillRequest") -> tuple[str | None, int | None, str | None]:
    """Start a real Dagster backfill on the project's running dev server.
    Returns (backfill id, expected runs or None, None) on success, or (None, None, why_not) --
    in which case the caller falls back to the one-`dg launch`-per-partition path."""
    from ..services import dagster_backfill as dbf

    if request.config:
        return None, None, "run config is only supported on the CLI path"
    health = await _ensure_dev_server(project)
    if health is None:
        return None, None, "the project's dev server isn't running and could not be started"
    if not dbf.backfill_daemon_healthy(health):
        return None, None, "the dev server's backfill daemon isn't healthy"

    keys = list(request.asset_keys or [])
    # The dev server only knows the assets that existed when it loaded the project. Anything added
    # since (a component the user just created) makes the launch mutation die with
    # `KeyError: AssetKey([...])`; reload the code location first so it matches the project.
    stale = dbf.missing_asset_keys(keys, await _run_dagster_graphql(project, dbf.ASSET_KEYS_QUERY, {}))
    if stale:
        print(f"[backfill] dev server doesn't know {stale}; reloading its code location(s)", flush=True)
        await _reload_dev_server_locations(project)
        stale = dbf.missing_asset_keys(keys, await _run_dagster_graphql(project, dbf.ASSET_KEYS_QUERY, {}))
        if stale:
            return None, None, f"the dev server doesn't have {', '.join(stale)} even after reloading (does the project load?)"
    partitioned: dict[str, bool] = {}
    for ak in keys:
        try:
            info = await get_asset_partitions(project_id, ak)
            partitioned[ak] = bool(info.is_partitioned)
        except Exception:
            partitioned[ak] = True  # let Dagster decide; a rejection just falls back
    title = f"Designer backfill: {', '.join(keys)[:80]}"
    params = dbf.build_launch_params(request, partitioned, title)
    data = await _run_dagster_graphql(project, dbf.LAUNCH_MUTATION, {"p": params})
    result = (data or {}).get("launchPartitionBackfill") or {}
    if result.get("__typename") != "LaunchBackfillSuccess" or not result.get("backfillId"):
        return None, None, result.get("message") or f"Dagster rejected the backfill ({result.get('__typename') or 'no response'})"

    unpartitioned = sum(1 for ak in keys if not partitioned.get(ak, True))
    _dagster_backfills[result["backfillId"]] = {"project_id": project_id, "unpartitioned": unpartitioned}
    for old_id in list(_dagster_backfills)[:-50]:
        _dagster_backfills.pop(old_id, None)

    expected = None
    ranges = dbf.partition_ranges(request)
    if ranges and not request.asset_ranges:  # steps with their own days get their own runs: no simple count
        total_keys: set[str] = set()
        for r in ranges:
            span = await _expand_partition_range(project_id, [k for k in keys if partitioned.get(k, True)], r["start"], r["end"])
            if span is None:
                total_keys = set()
                break
            total_keys.update(span)
        expected = (len(total_keys) + unpartitioned) if total_keys else None
    return result["backfillId"], expected, None


@router.get("/{project_id}/backfills/{backfill_id}", response_model=BackfillStatus)
async def get_backfill_status(project_id: str, backfill_id: str):
    """How a backfill launched via POST /backfill is going (it runs in the background)."""
    from ..services import dagster_backfill as dbf

    if backfill_id.startswith(dbf.ID_PREFIX):
        dagster_id = backfill_id[len(dbf.ID_PREFIX):]
        meta = _dagster_backfills.get(dagster_id)
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        if not meta or meta["project_id"] != project_id:
            raise HTTPException(status_code=404, detail="Backfill not found (it may be from an earlier app session)")
        data = await _run_dagster_graphql(project, dbf.STATUS_QUERY, {"id": dagster_id})
        if data is None:
            raise HTTPException(status_code=502, detail="Can't reach the project's dev server to check on the backfill")
        mapped = dbf.map_status(data.get("partitionBackfillOrError"), meta["unpartitioned"])
        return BackfillStatus(backfill_id=backfill_id, engine="dagster", **mapped)

    job = _backfill_jobs.get(backfill_id)
    if not job or job["project_id"] != project_id:
        raise HTTPException(status_code=404, detail="Backfill not found (it may be from an earlier app session)")
    return BackfillStatus(backfill_id=backfill_id, **{k: v for k, v in job.items() if k in BackfillStatus.model_fields and k != "backfill_id"})


@router.post("/{project_id}/backfill", response_model=BackfillResponse, dependencies=[Depends(local_run_only)])
async def launch_backfill(project_id: str, request: BackfillRequest, background_tasks: BackgroundTasks):
    """Launch a backfill for partitioned assets.

    Fire-and-forget, matching how a real Dagster UI actually behaves:
    launching a run returns immediately, and progress is watched on the
    Runs page rather than blocking the request. A single `dg launch`
    call takes ~70s even in the best case (cold interpreter start +
    loading the whole installed component catalog, confirmed live) --
    the previous synchronous contract blocked the whole UI for that long
    per partition, sequentially, which for a multi-partition backfill
    read as "the page waits forever". The real work (still fully
    synchronous/sequential internally, including the DAGSTER_HOME
    pinning and per-partition `dg launch` loop) now runs in a
    BackgroundTask after this response is already sent; its result is
    only observable via the Runs page and the Ingestions tab's event log
    (record_event), not this response.

    Args:
        project_id: The project ID
        request: Backfill configuration

    Returns:
        BackfillResponse acknowledging the launch -- success here means
        "accepted for launch", not "completed".
    """
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    # Preferred: a real Dagster backfill. Needs the project's dev server (webserver + daemon), which
    # Designer auto-starts; if it isn't up (or Dagster rejects the request) fall through to the
    # one-`dg launch`-per-partition path below, which needs nothing running.
    try:
        dagster_id, expected, why_not = await _try_dagster_backfill(project, project_id, request)
    except Exception as e:  # never let the preferred path break the fallback
        dagster_id, expected, why_not = None, None, f"unexpected error: {e}"
    if dagster_id:
        return BackfillResponse(
            success=True, message="Backfill started.", stdout="", stderr="",
            backfill_id=f"dagster:{dagster_id}", launches=expected, engine="dagster",
        )
    print(f"[backfill] project={project_id} not using a Dagster backfill: {why_not}; falling back to dg launch per partition", flush=True)

    partition_count = len(_backfill_partition_args(request))
    import uuid as _uuid
    backfill_id = _uuid.uuid4().hex[:12]
    _backfill_jobs[backfill_id] = {
        "project_id": project_id, "state": "running", "total": partition_count,
        "launched": 0, "message": None, "expanded_range": False,
    }
    for old_id in list(_backfill_jobs)[:-50]:
        _backfill_jobs.pop(old_id, None)
    background_tasks.add_task(_run_backfill_in_background, project_id, project_dir, request, backfill_id)

    return BackfillResponse(
        backfill_id=backfill_id,
        engine="cli",
        launches=partition_count,
        success=True,
        message=(
            "Backfill launched -- check the Runs page for progress."
            if partition_count == 1
            else f"Backfill launched ({partition_count} launches) -- check the Runs page for progress."
        ),
        stdout="",
        stderr="",
    )


def _backfill_partition_args(request: BackfillRequest) -> list[list[str]]:
    """One `dg launch` argument set per requested range / single key -- a
    range is a single launch no matter how many partitions it spans, so
    ranges are how huge selections stay tractable. [[]] = no partition flag."""
    arg_sets: list[list[str]] = []
    for r in request.partition_ranges or []:
        start, end = r.get("start"), r.get("end")
        if start and end and start != end:
            arg_sets.append(["--partition-range", f"{start}...{end}"])
        elif start:
            arg_sets.append(["--partition", start])
    if request.partition_range:
        start = request.partition_range.get("start")
        end = request.partition_range.get("end")
        if start and end:
            arg_sets.append(["--partition-range", f"{start}...{end}"])
        elif start:
            arg_sets.append(["--partition", start])
    for p in request.partition_selection or []:
        arg_sets.append(["--partition", p])
    return arg_sets or [[]]


async def _run_backfill_in_background(project_id: str, project_dir: Path, request: BackfillRequest, backfill_id: str | None = None) -> None:
    """The actual backfill work -- see launch_backfill's own docstring for
    why this runs as a BackgroundTask instead of being awaited inline."""
    import time
    _backfill_started_at = time.time()

    # `dg asset backfill` does not exist in the installed dg CLI (confirmed
    # live: "Error: No such command 'asset'" against a real project's own
    # venv) -- the real command is `dg launch`, confirmed by reading
    # dagster_dg_cli's own launch.py, with its own real flags: `--assets`
    # (one comma-separated selection string, not repeated `--select`),
    # `--partition` (exactly ONE key), and `--partition-range` ("<start>...
    # <end>"). There is no flag for an arbitrary multi-partition set in one
    # call, so a multi-select backfill becomes one `dg launch` per
    # partition key below -- confirmed this actually launches a real,
    # successful run end-to-end against a real partitioned asset.
    # .absolute() matters here -- confirmed live (a real FileNotFoundError):
    # subprocess.run resolves a relative executable path against the
    # CALLING process's cwd, not the `cwd=` override passed to the child,
    # so a bare relative dg path silently breaks the moment this is called
    # from anywhere other than this file's own working directory. Same
    # fix materialize_assets already applies for the identical reason (see
    # its own "use absolute path to dg binary" comment).
    dg_path = str(venv_bin_path(project_dir / ".venv", "dg").absolute())
    assets_arg = ",".join(request.asset_keys) if request.asset_keys else None

    partition_arg_sets = _backfill_partition_args(request)

    # Handle config and tags
    config_file = None
    try:
        if request.config or request.tags:
            # Create temporary config file
            config_data = {}
            if request.config:
                config_data.update(request.config)
            if request.tags:
                if "tags" not in config_data:
                    config_data["tags"] = {}
                config_data["tags"].update(request.tags)

            import tempfile
            import yaml

            with tempfile.NamedTemporaryFile(
                mode="w",
                suffix=".yaml",
                dir=project_dir,
                delete=False
            ) as f:
                yaml.dump(config_data, f)
                config_file = Path(f.name)

        # Same DAGSTER_HOME pinning materialize_assets uses (see its own
        # comment) -- without it, each `dg launch` creates its own
        # throwaway instance per invocation, so anything it launches is
        # invisible to the Runs page (which reads from the project's real,
        # persistent .designer_dagster_home), confirmed live: a run
        # launched from here never showed up there before this. Also
        # missing project_subprocess_env entirely, which materialize_assets
        # sets up for the same reason assets there need it.
        from ..core.uv_binary import project_subprocess_env
        project_dir_abs = project_dir.absolute()
        env = project_subprocess_env(project_dir_abs, fast_load=True)
        dagster_home = project_dir_abs / ".designer_dagster_home"
        dagster_home.mkdir(exist_ok=True)
        env["DAGSTER_HOME"] = str(dagster_home)
        from ..services.dagster_home_repair import repair_alembic_heads

        repair_alembic_heads(project_dir_abs)

        all_stdout: list[str] = []
        all_stderr: list[str] = []
        failed = False
        failed_launches = 0
        consecutive_failures = 0
        MAX_CONSECUTIVE_BACKFILL_FAILURES = 3
        queue = list(partition_arg_sets)
        while queue:
            partition_args = queue.pop(0)
            cmd = [dg_path, "launch"]
            if assets_arg:
                cmd.extend(["--assets", assets_arg])
            cmd.extend(partition_args)
            if config_file:
                cmd.extend(["--config", str(config_file)])

            result = await asyncio.to_thread(
                subprocess.run,
                cmd,
                cwd=project_dir,
                env=env,
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=300,  # 5 minute timeout per partition
                **isolated_console_kwargs(),
            )
            if result.returncode != 0 and "--partition-range" in partition_args and _needs_single_run_policy(result.stderr):
                # A range is ONE launch only for assets with a single-run backfill policy (this one
                # has none). Run it partition by partition instead, as a multi-select already does,
                # rather than failing before any run exists.
                start, _, end = partition_args[partition_args.index("--partition-range") + 1].partition("...")
                keys = await _expand_partition_range(project_id, request.asset_keys or [], start, end)
                if keys:
                    print(f"[backfill] {assets_arg}: no single-run backfill policy; expanding {start}...{end} into {len(keys)} launches", flush=True)
                    queue = [["--partition", k] for k in keys] + queue
                    _backfill_job_update(backfill_id, total=len(all_stdout) + len(queue), expanded_range=True)
                    continue
            all_stdout.append(result.stdout)
            all_stderr.append(result.stderr)
            if result.returncode != 0:
                failed = True
                failed_launches += 1
                consecutive_failures += 1
                _backfill_job_update(backfill_id, launched=len(all_stdout), failed_runs=failed_launches)
                # One partition's run failing (bad data for that day) shouldn't cancel the rest of the
                # backfill -- but several in a row means something systemic (project won't load, missing
                # credentials), so stop rather than burn through every remaining partition.
                if consecutive_failures >= MAX_CONSECUTIVE_BACKFILL_FAILURES:
                    break
                continue
            consecutive_failures = 0
            _backfill_job_update(backfill_id, launched=len(all_stdout))

        success = not failed
        combined_stdout = "\n".join(all_stdout)
        combined_stderr = "\n".join(all_stderr)
        # The real `dg` error was already captured into stderr but never
        # surfaced -- confirmed live, a user-visible "Backfill failed:
        # Backfill failed" with the actual reason sitting unread in the
        # response. Last non-empty line is almost always the real message
        # (a CLI error, a Python traceback's final line, etc.); dg's own
        # warnings/progress noise precedes it.
        if success:
            launched = len(all_stdout)
            message = "Backfill launched successfully" if launched == 1 else f"Backfill launched successfully ({launched} partitions)"
        else:
            # Frontend callers already prefix this with "Backfill failed: "
            # (e.g. AssetDetailPage.tsx) -- this is just the reason.
            stderr_lines = [l for l in combined_stderr.splitlines() if l.strip()]
            message = stderr_lines[-1] if stderr_lines else "no error output captured"
            if len(all_stdout) > 1:
                skipped = len(queue)
                message = (f"{failed_launches} of {len(all_stdout)} partition launches failed"
                           + (f"; stopped after {MAX_CONSECUTIVE_BACKFILL_FAILURES} failures in a row, {skipped} not attempted" if skipped else "")
                           + f". Last error: {message}")

        # materialize_assets logs an ingestion event per asset so the
        # Ingestions tab's history/sparklines have real data to show --
        # this endpoint never did, confirmed live: a successful, visible-
        # in-the-Runs-page backfill still left the Ingestions page with
        # nothing, since that page reads its OWN separate event log
        # (ingestion_history.py), not the Dagster instance directly.
        try:
            from ..services.ingestion_history import record_event
            duration_ms = int((time.time() - _backfill_started_at) * 1000)

            # Same metadata/run_id extraction materialize_assets does --
            # without a run_id, the Ingestions tab's "Recent runs" list has
            # no way to open the real run detail view (just a dead static
            # row, confirmed live).
            metadata_by_key: dict[str, list[dict]] = {}
            run_id_by_key: dict[str, str] = {}
            if success and request.asset_keys:
                try:
                    venv_python = venv_bin_path(project_dir / ".venv", "python")
                    meta_result = await asyncio.to_thread(
                        subprocess.run,
                        [
                            str(venv_python.absolute()),
                            "-m",
                            "scripts.extract_run_metadata",
                            str(dagster_home),
                            ",".join(request.asset_keys),
                        ],
                        cwd=Path.cwd(),
                        env=env,
                        capture_output=True,
                        text=True, encoding="utf-8", errors="replace",
                        timeout=30,
                    )
                    if meta_result.returncode == 0 and meta_result.stdout.strip():
                        parsed = json.loads(meta_result.stdout.strip().splitlines()[-1])
                        for ak, v in parsed.items():
                            if isinstance(v, dict) and v.get("metadata"):
                                metadata_by_key[ak] = v["metadata"]
                            if isinstance(v, dict) and v.get("run_id"):
                                run_id_by_key[ak] = v["run_id"]
                except Exception as _meta_e:
                    print(f"[backfill] Warning: Failed to extract run metadata: {_meta_e}")

            for ak in request.asset_keys:
                record_event(
                    project_dir,
                    event_type="materialize",
                    asset_key=ak,
                    duration_ms=duration_ms,
                    status="success" if success else "failure",
                    run_id=run_id_by_key.get(ak),
                    rows=row_count_from_metadata(metadata_by_key.get(ak)),
                    metadata=metadata_by_key.get(ak),
                    settings=step_settings.fingerprint(project, ak.lstrip("+")),
                )
        except Exception as _log_e:
            print(f"[backfill] Warning: Failed to record ingestion event: {_log_e}")

        print(f"[backfill] project={project_id} success={success} message={message!r}", flush=True)
        _backfill_job_update(backfill_id, state="succeeded" if success else "failed", message=message)

    except subprocess.TimeoutExpired:
        print(f"[backfill] project={project_id} timed out after 5 minutes on one partition", flush=True)
        _backfill_job_update(backfill_id, state="failed", message="A partition's launch took longer than 5 minutes and was stopped.")
    except Exception as e:
        print(f"[backfill] project={project_id} error launching backfill: {e}", flush=True)
        _backfill_job_update(backfill_id, state="failed", message=str(e)[:500])
    finally:
        # Clean up temporary config file
        if config_file and config_file.exists():
            try:
                config_file.unlink()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# dbt authoring: discover dbt projects, add new models, commit + push
# ---------------------------------------------------------------------------

class DbtProjectSummary(BaseModel):
    name: str                       # display name (dir name or dbt_project.name)
    relative_path: str              # relative to the project's data dir
    model_paths: list[str]          # dbt_project.yml `model-paths` (defaults to ["models"])
    profile: str | None = None
    version: str | None = None
    is_git_repo: bool = False
    # Set when this entry is a dagster_dbt.DbtProjectComponent configured
    # with a RemoteGitDbtProjectManager (`project: {repo_url: ...}`) —
    # the dbt project's SQL isn't colocated with the Dagster project at
    # all, it lives in `remote_git_url`, synced by Dagster's own
    # state-backed refresh. Adding a model here means opening a PR
    # against that other repo, not writing a local file — the frontend
    # branches on this flag to route to a different endpoint.
    is_remote_git: bool = False
    remote_git_url: str | None = None
    remote_git_relative_path: str = "."
    copied: bool = True             # False: in a repository that Dagster hasn't copied yet, so nothing of it is known
    elsewhere: bool = False         # a folder on this computer that isn't in the Dagster project


class DbtProjectListResponse(BaseModel):
    projects: list[DbtProjectSummary]


def _find_dbt_projects(project_root: Path) -> list[DbtProjectSummary]:
    """Walk the project root for `dbt_project.yml` files. Ignores common
    generated / vendor folders so we don't surface junk. Returns display-
    ready summaries the UI can present in a picker."""
    import yaml as _yaml
    out: list[DbtProjectSummary] = []
    if not project_root.exists():
        return out
    # `.local_defs_state` holds Dagster's STAGED COPY of each dbt project (state-backed component) -- listing it
    # showed every dbt project twice once its component had built.
    for p in find_files(project_root, 'dbt_project.yml', SKIP_DIRS | {'target', 'dbt_packages'}):
        try:
            parsed = _yaml.safe_load(p.read_text(encoding="utf-8")) or {}
        except Exception:
            continue
        model_paths = parsed.get('model-paths') or parsed.get('source-paths') or ['models']
        if isinstance(model_paths, str):
            model_paths = [model_paths]
        try:
            rel = p.parent.relative_to(project_root).as_posix()
        except ValueError:
            rel = str(p.parent)
        is_git = (p.parent / '.git').exists()
        out.append(DbtProjectSummary(
            name=parsed.get('name', p.parent.name),
            relative_path=rel or '.',
            model_paths=[str(m) for m in model_paths],
            profile=parsed.get('profile'),
            version=str(parsed.get('version')) if parsed.get('version') else None,
            is_git_repo=is_git,
        ))
    for named, folder in dbt_outside.folders(project_root).items():
        try:
            parsed = _yaml.safe_load((folder / 'dbt_project.yml').read_text(encoding="utf-8")) or {}
        except Exception:
            continue
        paths = parsed.get('model-paths') or ['models']
        out.append(DbtProjectSummary(
            name=parsed.get('name', folder.name), relative_path=named, model_paths=[str(m) for m in ([paths] if isinstance(paths, str) else paths)],
            profile=parsed.get('profile'), is_git_repo=any((d / '.git').exists() for d in (folder, *folder.parents)), elsewhere=True,
        ))
    out.extend(_find_remote_git_dbt_projects(project_root))
    return out


def _find_remote_git_dbt_projects(project_root: Path) -> list[DbtProjectSummary]:
    """Walk for defs.yaml files declaring a dagster_dbt.DbtProjectComponent
    whose `project` is a RemoteGitDbtProjectManager (a dict with
    `repo_url`, not a local path string) — a dbt project that Dagster
    itself clones + compiles via state-backed refresh, never colocated
    with this Dagster project's own files at all. There's no local
    dbt_project.yml to find for these (that's the point), so this is a
    separate walk from _find_dbt_projects rather than a fallback inside
    it, keyed on `type:` instead of on a file that won't exist."""
    import yaml as _yaml
    out: list[DbtProjectSummary] = []
    if not project_root.exists():
        return out
    for p in find_files(project_root, 'defs.yaml', SKIP_DIRS | {'target', 'dbt_packages'}):
        try:
            text = p.read_text(encoding="utf-8")
            parsed = (_yaml.safe_load(text) or {}) if 'DbtProjectComponent' in text else None
        except Exception:
            continue
        if not isinstance(parsed, dict):
            continue
        type_str = str(parsed.get('type') or '')
        if 'DbtProjectComponent' not in type_str:
            continue
        project_attr = (parsed.get('attributes') or {}).get('project')
        if not isinstance(project_attr, dict) or not project_attr.get('repo_url'):
            continue
        try:
            rel = p.parent.relative_to(project_root).as_posix()
        except ValueError:
            rel = str(p.parent)
        out.append(DbtProjectSummary(
            name=project_attr['repo_url'].rstrip('/').rsplit('/', 1)[-1].removesuffix('.git'),
            relative_path=rel,
            model_paths=['models'],  # dbt's own default; the real dbt_project.yml lives in the remote repo, unreadable without cloning
            is_git_repo=True,
            is_remote_git=True,
            remote_git_url=project_attr['repo_url'],
            remote_git_relative_path=str(project_attr.get('repo_relative_path') or '.'),
            copied=dbt_outside.copy_of(project_root, rel) is not None,
        ))
    return out


class AddDbtProjectRequest(BaseModel):
    """Add a new dbt project to this Dagster project — either clone
    an existing repo or scaffold a fresh dbt_project.yml + models/."""
    mode: str                       # 'clone' | 'scaffold'
    name: str                       # folder name under the Dagster project (e.g. 'my_dbt')
    git_url: str | None = None      # clone mode only
    git_token: str | None = None    # optional PAT for private repos
    git_branch: str | None = None   # optional branch to check out after clone
    subpath: str | None = None      # clone mode: path within cloned repo where dbt_project.yml lives
    profile: str | None = None      # scaffold: default profile name (defaults to name)
    adapter: str | None = None      # scaffold: connection adapter (snowflake / bigquery / duckdb / postgres)


class AddDbtProjectResponse(BaseModel):
    success: bool
    relative_path: str              # path (from Dagster project root) where dbt_project.yml lives
    message: str | None = None


@router.post('/{project_id}/dbt-project/add', response_model=AddDbtProjectResponse, dependencies=[Depends(local_only)])
async def add_dbt_project(project_id: str, request: AddDbtProjectRequest):
    """Materialize a new dbt project inside this Dagster project.
    Two modes:

    - **clone**: `git clone <git_url> <name>` inside the project dir.
      Optional PAT / branch. Verifies dbt_project.yml exists (under
      `subpath` if the repo nests it).
    - **scaffold**: writes a minimal dbt_project.yml + a starter
      models/example/my_first_model.sql so users can iterate.

    Both modes return the dbt-root path (relative to the Dagster
    project root) so the frontend picker can select it immediately.
    """
    import yaml as _yaml
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)

    # Sanitise the folder name — it becomes a directory + shows up in
    # dbt_project.yml as `name:`. dbt names must be snake_case.
    name = (request.name or '').strip()
    if not name or not name.replace('_', '').replace('-', '').isalnum():
        raise HTTPException(status_code=400, detail="Project name must be alphanumeric (underscores/hyphens allowed).")

    target = (root / name).resolve()
    # Prevent path traversal (name must resolve inside root).
    if not str(target).startswith(str(root.resolve())):
        raise HTTPException(status_code=400, detail="Invalid project name.")
    if target.exists():
        raise HTTPException(status_code=409, detail=f"'{name}' already exists at {target.relative_to(root)}")

    if request.mode == 'clone':
        if not request.git_url:
            raise HTTPException(status_code=400, detail="git_url is required for clone mode")
        from git import Repo, GitCommandError
        url = request.git_url.strip()
        # Rewrite URL to embed the token if provided. Same pattern as
        # commit-push — token isn't persisted anywhere else.
        if request.git_token and url.startswith('https://') and 'github.com' in url and f"{request.git_token}@" not in url:
            url = url.replace('https://', f'https://{request.git_token}@')
        try:
            repo = Repo.clone_from(url, str(target))
            if request.git_branch:
                repo.git.checkout(request.git_branch)
        except GitCommandError as e:
            # Clean up partial clone directory so re-tries work.
            if target.exists():
                import shutil as _shutil
                _shutil.rmtree(target, ignore_errors=True)
            raise HTTPException(status_code=500, detail=f"git clone failed: {e}")
        dbt_dir = target
        if request.subpath:
            dbt_dir = (target / request.subpath).resolve()
            if not str(dbt_dir).startswith(str(target.resolve())):
                raise HTTPException(status_code=400, detail="Invalid subpath.")
        if not (dbt_dir / 'dbt_project.yml').exists():
            raise HTTPException(
                status_code=400,
                detail=f"Cloned repo has no dbt_project.yml at '{request.subpath or '.'}' — check the repo layout and try again with a subpath.",
            )
        return AddDbtProjectResponse(
            success=True,
            relative_path=str(dbt_dir.relative_to(root)),
            message=f'Cloned {url.split("@")[-1]} → {dbt_dir.relative_to(root)}',
        )

    if request.mode == 'scaffold':
        # Write dbt_project.yml with sensible defaults and a starter
        # model so users see something in the graph right away.
        target.mkdir(parents=True, exist_ok=False)
        profile = (request.profile or name).strip()
        dbt_project_yml = {
            'name': name,
            'version': '1.0.0',
            'config-version': 2,
            'profile': profile,
            'model-paths': ['models'],
            'analysis-paths': ['analyses'],
            'test-paths': ['tests'],
            'seed-paths': ['seeds'],
            'macro-paths': ['macros'],
            'snapshot-paths': ['snapshots'],
            'target-path': 'target',
            'clean-targets': ['target', 'dbt_packages'],
            'models': {
                name: {
                    'example': {'+materialized': 'view'},
                },
            },
        }
        (target / 'dbt_project.yml').write_text(_yaml.dump(dbt_project_yml, sort_keys=False))
        (target / 'models' / 'example').mkdir(parents=True, exist_ok=True)
        (target / 'models' / 'example' / 'my_first_model.sql').write_text(
            "{{ config(materialized='view') }}\n\n"
            "-- Your first dbt model! Try changing this select and clicking Run.\n"
            "select 1 as id, 'hello' as message\n"
        )
        (target / 'models' / 'example' / 'schema.yml').write_text(
            _yaml.dump({
                'version': 2,
                'models': [
                    {
                        'name': 'my_first_model',
                        'description': 'A starter model — safe to delete or replace.',
                        'columns': [
                            {'name': 'id', 'description': 'The primary key.', 'tests': ['not_null', 'unique']},
                            {'name': 'message', 'description': 'A friendly greeting.'},
                        ],
                    }
                ],
            }, sort_keys=False),
        )
        # Adapter hint — dropped into README.md rather than profiles.yml
        # so we don't commit warehouse credentials by accident.
        readme = f"# {name}\n\nA dbt project scaffolded from Dagster Designer.\n\n"
        if request.adapter:
            readme += (
                f"## Connection\n\nAdapter: `{request.adapter}`. Configure your connection in "
                f"`~/.dbt/profiles.yml` under the `{profile}` profile before running `dbt build`.\n"
            )
        (target / 'README.md').write_text(readme)
        return AddDbtProjectResponse(
            success=True,
            relative_path=str(target.relative_to(root)),
            message=f'Scaffolded {name}/ with a starter model.',
        )

    raise HTTPException(status_code=400, detail=f"Unknown mode: {request.mode}")


@router.get('/{project_id}/dbt-projects', response_model=DbtProjectListResponse)
async def list_dbt_projects(project_id: str):
    """Discover every dbt project inside this Dagster project's data
    directory. Used by the "Add dbt model" dialog to seed the target
    picker — a Dagster project can reference multiple dbt projects
    (e.g. cloned repos + a local vendored copy).

    For Dagster+ projects we synthesize a single virtual dbt project
    covering all dbt-kinded assets so the dbt tab lights up. Actual
    schema.yml / manifest.json aren't accessible from the cloud, so
    write actions (add model, git commit) are hidden client-side.
    """
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    if project.is_dagster_plus:
        # Detect dbt-kinded assets in the (hydrated) project graph. If
        # any exist, expose one virtual dbt project that groups them.
        try:
            await _hydrate_cloud_graph(project)
        except Exception:
            pass
        # Cloud detection: computeKind isn't consistently populated on
        # Dagster+ dbt assets, so we also sniff the description (which
        # typically starts with "dbt model for:" for dbt-derived
        # assets) as a fallback.
        def _looks_dbt(n):
            kinds = n.data.get('kinds') or []
            if any(k for k in kinds if k and 'dbt' in k.lower()):
                return True
            desc = (n.data.get('description') or '').lower()
            return 'dbt model' in desc or 'dbt seed' in desc or 'dbt snapshot' in desc
        has_dbt = any(_looks_dbt(n) for n in project.graph.nodes if n.node_kind == 'asset')
        if not has_dbt:
            return DbtProjectListResponse(projects=[])
        return DbtProjectListResponse(projects=[
            DbtProjectSummary(
                name=f"{project.dagster_plus_org} · {project.dagster_plus_deployment or 'default'}",
                relative_path="__cloud__",  # sentinel so downstream endpoints can detect
                model_paths=["models"],
                is_git_repo=False,
            )
        ])

    root = project_service._get_project_dir(project)
    return DbtProjectListResponse(projects=_find_dbt_projects(root))


class DbtTestDetail(BaseModel):
    """One dbt test — the pieces users actually want to see in the UI:
    the test kind (not_null / unique / accepted_values / custom), which
    column it applies to, and the most recent pass / fail from
    run_results.json. Keeps the model drawer's Tests section useful."""
    unique_id: str
    name: str
    test_kind: str                     # not_null | unique | accepted_values | relationships | singular | <custom>
    target_column: str | None = None   # the column this test applies to, when generic
    last_run_status: str | None = None # pass | fail | error | warn | skipped | None
    last_run_message: str | None = None
    last_run_failures: int | None = None
    duration_ms: int | None = None
    last_run_at: float | None = None


class DbtModelSummary(BaseModel):
    """Summarized info about a single dbt model, parsed from manifest.json
    and (when available) catalog.json + run_results.json."""
    unique_id: str            # model.<project>.<name>
    name: str
    resource_type: str        # model | seed | source | snapshot
    schema: str | None = None
    database: str | None = None
    description: str | None = None
    materialization: str | None = None
    tags: list[str] = []
    depends_on_nodes: list[str] = []
    package_name: str | None = None
    relative_sql_path: str | None = None  # from repo root
    columns: dict[str, dict] = {}         # {col_name: {description, data_type, tests}}
    tests: list[str] = []                 # unique test ids referencing this model (legacy id list)
    tests_detail: list[DbtTestDetail] = [] # enriched list — for the Tests section in the drawer
    last_run_status: str | None = None    # success | fail | error | skip | None
    last_run_duration_ms: int | None = None
    last_run_at: float | None = None
    last_run_message: str | None = None   # why it broke
    last_run_id: str | None = None        # the Dagster run, when Dagster ran it last
    asset_key: str | None = None          # the same model as a Dagster asset
    row_count: int | None = None
    bytes_bytes: int | None = None
    made_with_steps: bool = False         # its steps are kept with it, so the transform screen can open them


class DbtModelListResponse(BaseModel):
    dbt_project_relative_path: str
    project_name: str | None = None
    models: list[DbtModelSummary]
    stats: dict[str, int] = {}
    made_by: list[dict] = []   # assets that load a source: {asset_key, models: [unique ids]}
    used_by: list[dict] = []   # assets that read a model, the same
    runs_known: bool = True    # False: Dagster+ didn't say how the last runs went


_dbt_artifact_cache: dict[str, tuple[float, dict]] = {}


def _load_dbt_artifact(path: Path) -> dict:
    """Read a dbt artifact JSON if it exists — manifest.json / catalog.json /
    run_results.json. Non-fatal if missing; we degrade gracefully across
    the dbt experience surfaces.

    Cached in memory, keyed by resolved path and invalidated on the
    file's own mtime -- these artifacts only change when `dbt parse`/
    `dbt run` actually writes new ones, which is a cleaner invalidation
    signal than a blind TTL. Before this cache existed, every one of the
    13+ endpoints that read manifest.json (dbt-models, lineage, tests,
    freshness, insights, ...) independently re-read and re-parsed the
    same file from scratch on every single call -- for a project with a
    large manifest, that's real, repeated work for content that's
    usually unchanged between one dbt-tab click and the next. Confirmed
    as a real complaint: the dbt tab's "Parsing dbt manifest…" spinner
    firing on every visit even when nothing on disk had changed.
    """
    if not path.exists():
        return {}
    try:
        cache_key = str(path.resolve())
        mtime = path.stat().st_mtime
        cached = _dbt_artifact_cache.get(cache_key)
        if cached is not None and cached[0] == mtime:
            return cached[1]
        data = json.loads(path.read_text(encoding="utf-8"))
        if path.name == "manifest.json":
            from ..services.dbt_mesh import without_borrowed
            data = without_borrowed(data)
        _dbt_artifact_cache[cache_key] = (mtime, data)
        return data
    except Exception:
        return {}


@router.get('/{project_id}/dbt-models', response_model=DbtModelListResponse)
async def list_dbt_models(project_id: str, dbt_relative_path: str | None = None):
    """List dbt models in the (chosen) dbt project's manifest, enriched
    with test / catalog / run-results info when those artifacts exist.

    dbt_relative_path is the value from GET /dbt-projects; when omitted
    we pick the first dbt project we find (single-repo is the common case).
    """
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Cloud path — build DbtModelSummary rows from dbt-kinded assets
    # in the hydrated project graph. Test detail + docs + freshness
    # aren't available (no manifest access from cloud), so the dbt tab
    # renders in "read-only preview" mode.
    if project.is_dagster_plus:
        try:
            await _hydrate_cloud_graph(project)
        except Exception:
            pass

        # First pass: identify every dbt asset by its full asset key.
        # Needed so we can rewrite dependency lists to point at other
        # models' unique_ids instead of raw asset keys -- otherwise the
        # lineage view can't stitch model->model edges and everything
        # looks like source->model.
        def _is_dbt_node(n) -> bool:
            kinds = n.data.get('kinds') or []
            desc = (n.data.get('description') or '').lower()
            return any(k and 'dbt' in k.lower() for k in kinds) or (
                'dbt model' in desc or 'dbt seed' in desc or 'dbt snapshot' in desc
            )
        dbt_asset_keys: set[str] = set()
        for n in project.graph.nodes:
            if n.node_kind == 'asset' and _is_dbt_node(n):
                ak = n.data.get('asset_key') or ''
                if ak:
                    dbt_asset_keys.add(ak)

        made = await _ask_last_made(project, sorted(dbt_asset_keys)) if dbt_asset_keys else {}
        cloud_models: list[DbtModelSummary] = []
        for n in project.graph.nodes:
            if n.node_kind != 'asset':
                continue
            if not _is_dbt_node(n):
                continue
            asset_key = n.data.get('asset_key') or ''
            last = (made or {}).get(asset_key) or {}
            name = asset_key.split('/')[-1] or asset_key
            checks = n.data.get('checks') or []
            # Any dbt test from cloud shows up in the checks list --
            # cluster them under the model as test detail entries.
            tests_detail: list[DbtTestDetail] = []
            for c in checks:
                tests_detail.append(DbtTestDetail(
                    unique_id=str(c.get('key') or c.get('name') or ''),
                    name=str(c.get('name') or 'check'),
                    test_kind='cloud_check',
                    target_column=None,
                    last_run_status=(c.get('last_status') or None),
                ))
            # Map deps to unique_ids that match another model's, using
            # the full asset key as the identifier suffix so paths with
            # slashes stay unambiguous (`analytics/orders_cleaned` !=
            # `raw/orders_cleaned`).
            deps_raw = list(n.data.get('deps') or [])
            deps_uids: list[str] = []
            for dep in deps_raw:
                if dep in dbt_asset_keys:
                    deps_uids.append(f"model.cloud.{dep}")
                else:
                    # Non-dbt upstream (raw data source, external ref).
                    # Prefix with `source.` so the lineage view renders
                    # it in the "source" style rather than as a phantom
                    # model.
                    deps_uids.append(f"source.cloud.{dep}")
            # Columns come from the asset's TableSchema metadata that
            # _hydrate_cloud_graph attaches to node.data.columns. Same
            # shape the local dbt path uses ({description, data_type,
            # tests}) so the drawer's columns tab renders identically.
            model_columns = n.data.get('columns') or {}
            cloud_models.append(DbtModelSummary(
                unique_id=f"model.cloud.{asset_key}",
                asset_key=asset_key,
                name=name,
                resource_type=('seed' if 'dbt seed' in (n.data.get('description') or '').lower()
                               else 'snapshot' if 'dbt snapshot' in (n.data.get('description') or '').lower()
                               else 'model'),
                schema=None,
                database=None,
                description=n.data.get('description') or None,
                materialization=None,
                tags=list(n.data.get('tags') or []),
                depends_on_nodes=deps_uids,
                package_name=None,
                relative_sql_path=None,
                columns=model_columns,
                tests=[t.unique_id for t in tests_detail],
                tests_detail=tests_detail,
                last_run_status=('success' if last['ok'] else 'fail') if last else None,
                last_run_at=last.get('at') if last.get('ok') else None,
                last_run_id=last.get('run_id'),
                last_run_duration_ms=None,
                row_count=None,
                bytes_bytes=None,
            ))
        return DbtModelListResponse(
            dbt_project_relative_path="__cloud__" if cloud_models else '',
            project_name=f"{project.dagster_plus_org} · {project.dagster_plus_deployment or 'default'}" if cloud_models else None,
            models=cloud_models,
            stats={
                'total': len(cloud_models),
                'with_docs': sum(1 for m in cloud_models if m.description),
                'with_tests': sum(1 for m in cloud_models if m.tests),
                'run_success': sum(1 for m in cloud_models if m.last_run_status == 'success'),
                'run_failure': sum(1 for m in cloud_models if m.last_run_status == 'fail'),
            },
            runs_known=made is not None,
        )

    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        # Not an error — the project just doesn't have a dbt project yet.
        # The frontend renders an empty state prompting the user to scaffold
        # or import one. Returning 404 here made the UI say "Not Found",
        # which is worse UX than the empty state.
        return DbtModelListResponse(
            dbt_project_relative_path='',
            project_name=None,
            models=[],
            stats={'total': 0},
        )

    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break

    dbt_root = dbt_outside.folder_to_read(root, chosen.relative_path)
    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    catalog = _load_dbt_artifact(dbt_root / 'target' / 'catalog.json')
    # Prefer the accumulated results file (maintained by the run endpoint)
    # so that running a single model doesn't wipe out last-run status for
    # every other model in the panel.
    from ..services import dbt_on_dagster
    as_assets = dbt_on_dagster.models_as_assets(manifest, project.graph.nodes, chosen.relative_path)
    made_by, used_by = dbt_on_dagster.around(manifest, as_assets, project.graph.nodes)

    # Build helper maps from the auxiliary artifacts. All optional —
    # freshly-scaffolded projects have no target/ dir yet.
    catalog_nodes = (catalog.get('nodes') or {})
    target = dbt_root / 'target'
    run_by_id = await asyncio.to_thread(
        dbt_on_dagster.with_dagster,
        dbt_on_dagster.newest_results(_load_dbt_artifact(target / 'accumulated_run_results.json'), _load_dbt_artifact(target / 'run_results.json')),
        manifest, as_assets, root,
    )

    # Aggregate tests that reference each model. We keep the legacy
    # `unique_id list per model` for backwards compatibility AND build
    # a richer per-model list of DbtTestDetail with test kind, column,
    # and last run status — that's what the drawer's Tests section
    # actually renders.
    tests_by_model: dict[str, list[str]] = {}
    tests_detail_by_model: dict[str, list[DbtTestDetail]] = {}
    for uid, node in (manifest.get('nodes') or {}).items():
        if node.get('resource_type') != 'test':
            continue
        refs = node.get('depends_on', {}).get('nodes', []) or []
        test_meta = node.get('test_metadata') or {}
        # Kind: generic tests have test_metadata.name (unique/not_null/etc);
        # singular (custom SQL) tests don't — fall back to 'singular'.
        kind = test_meta.get('name') or 'singular'
        # dbt encodes the target column in test_metadata.kwargs.column_name
        # for generic tests. Singular tests can be attached to a column
        # via the column_name attr on the node itself.
        target_col = None
        if test_meta:
            target_col = (test_meta.get('kwargs') or {}).get('column_name')
        if not target_col:
            target_col = node.get('column_name')
        rr = run_by_id.get(uid) or {}
        detail = DbtTestDetail(
            unique_id=uid,
            name=node.get('name', uid.split('.')[-1]),
            test_kind=kind,
            target_column=target_col,
            last_run_status=rr.get('status'),
            last_run_message=(rr.get('message') or None),
            last_run_failures=rr.get('failures') if isinstance(rr.get('failures'), int) else None,
            duration_ms=int(rr.get('execution_time', 0) * 1000) if rr.get('execution_time') is not None else None,
            last_run_at=rr.get('at') or None,
        )
        # A test between two models is the one's it is written on.
        for target in ([node['attached_node']] if node.get('attached_node') else refs):
            tests_by_model.setdefault(target, []).append(uid)
            tests_detail_by_model.setdefault(target, []).append(detail)

    models: list[DbtModelSummary] = []
    for uid, node in (manifest.get('nodes') or {}).items():
        rt = node.get('resource_type')
        if rt not in ('model', 'seed', 'snapshot'):
            continue

        cat = catalog_nodes.get(uid) or {}
        cat_cols = cat.get('columns') or {}
        cat_stats = cat.get('stats') or {}
        rr = run_by_id.get(uid)

        cols: dict[str, dict] = {}
        for col_name, col in (node.get('columns') or {}).items():
            entry = {
                'description': col.get('description'),
                'data_type': (cat_cols.get(col_name) or {}).get('type') or col.get('data_type'),
                'tests': col.get('tests') or [],
            }
            cols[col_name] = entry
        # Add catalog columns not in manifest (rare, but possible when
        # dbt docs was run against a fresh schema).
        for col_name, col in cat_cols.items():
            if col_name in cols:
                continue
            cols[col_name] = {
                'description': col.get('description'),
                'data_type': col.get('type'),
                'tests': [],
            }

        cfg = node.get('config') or {}
        materialization = cfg.get('materialized') or node.get('materialized')

        # Row count / bytes live in catalog.json stats when dbt docs
        # generate has been run against a real warehouse.
        row_count = None
        bytes_bytes = None
        for k, v in cat_stats.items():
            if not v.get('include'):
                continue
            iid = v.get('id')
            val = v.get('value')
            if iid == 'row_count' and isinstance(val, (int, float)):
                row_count = int(val)
            elif iid == 'bytes' and isinstance(val, (int, float)):
                bytes_bytes = int(val)

        # Compute a repo-relative SQL path so the frontend can open the
        # file in the code editor. `original_file_path` is from the dbt
        # project root, which is what we want.
        sql_path = node.get('original_file_path')

        models.append(DbtModelSummary(
            unique_id=uid,
            name=node.get('name', ''),
            resource_type=rt,
            schema=node.get('schema'),
            database=node.get('database'),
            description=node.get('description'),
            materialization=materialization,
            tags=list(node.get('tags') or []),
            depends_on_nodes=list((node.get('depends_on') or {}).get('nodes') or []),
            package_name=node.get('package_name'),
            relative_sql_path=sql_path,
            columns=cols,
            tests=tests_by_model.get(uid, []),
            tests_detail=tests_detail_by_model.get(uid, []),
            last_run_status=(rr or {}).get('status'),
            last_run_duration_ms=int((rr or {}).get('execution_time', 0) * 1000) if rr and (rr.get('execution_time') is not None) else None,
            last_run_at=(rr or {}).get('at') or None,
            last_run_message=((rr or {}).get('message') or None) if (rr or {}).get('status') not in ('success', None) else None,
            last_run_id=(rr or {}).get('run_id'),
            asset_key=as_assets.get(uid),
            row_count=row_count,
            bytes_bytes=bytes_bytes,
            made_with_steps=dbt_steps.steps_in(cfg.get('meta') or node.get('meta')) is not None,
        ))

    stats = {
        'total': len(models),
        'with_docs': sum(1 for m in models if m.description),
        'with_tests': sum(1 for m in models if m.tests),
        'run_success': sum(1 for m in models if m.last_run_status == 'success'),
        'run_failure': sum(1 for m in models if m.last_run_status in ('error', 'fail', 'runtime error')),
    }

    return DbtModelListResponse(
        dbt_project_relative_path=chosen.relative_path,
        project_name=chosen.name,
        models=models,
        stats=stats,
        made_by=made_by,
        used_by=used_by,
    )


# ---------------------------------------------------------------------------
# dbt docs — overview.md + docs blocks. dbt lets users write
# `{% docs block_name %}...{% enddocs %}` markdown snippets in any
# .md file under the project, then reference them from schema.yml
# via `{{ doc('block_name') }}`. This endpoint parses them all and
# also picks up the project-level overview.md, so the UI can render
# a proper "dbt docs" experience without shelling out to `dbt docs`.
# ---------------------------------------------------------------------------

class DbtDocsBlock(BaseModel):
    name: str
    content: str
    relative_path: str  # from dbt project root, so the UI can link to source


class DbtDocsResponse(BaseModel):
    dbt_project_relative_path: str
    overview_markdown: str | None = None
    overview_relative_path: str | None = None
    blocks: list[DbtDocsBlock] = []


_DOCS_BLOCK_RE = None
def _docs_block_pattern():
    global _DOCS_BLOCK_RE
    if _DOCS_BLOCK_RE is None:
        import re as _re
        # Capture {% docs block_name %}...{% enddocs %} — whitespace
        # around the tag is flexible in dbt. DOTALL to span newlines.
        _DOCS_BLOCK_RE = _re.compile(
            r"\{%\s*docs\s+([A-Za-z0-9_]+)\s*%\}(.*?)\{%\s*enddocs\s*%\}",
            _re.DOTALL,
        )
    return _DOCS_BLOCK_RE


@router.get('/{project_id}/dbt-docs', response_model=DbtDocsResponse)
async def get_dbt_docs(project_id: str, dbt_relative_path: str | None = None):
    """Return the project-level overview markdown + every {% docs %}
    block declared under the dbt project. Powers the Docs sub-tab in
    the dbt panel."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        return DbtDocsResponse(dbt_project_relative_path='', blocks=[])
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    dbt_root = dbt_outside.folder_to_read(root, chosen.relative_path)

    overview_md: str | None = None
    overview_rel: str | None = None
    # dbt's default location is models/overview.md; some projects use
    # docs/overview.md. Fall back to any *_overview.md at the project
    # root as well.
    for candidate in [
        dbt_root / 'models' / 'overview.md',
        dbt_root / 'docs' / 'overview.md',
        dbt_root / 'overview.md',
    ]:
        if candidate.exists() and candidate.is_file():
            try:
                overview_md = _docs_block_pattern().sub(lambda m: m.group(2).strip(), candidate.read_text(encoding="utf-8"))
                overview_rel = str(candidate.relative_to(dbt_root))
                break
            except Exception:
                pass

    blocks: list[DbtDocsBlock] = []
    pat = _docs_block_pattern()
    # Walk .md files under the dbt project, skipping vendored dirs.
    skip = {'target', 'dbt_packages', '.venv', 'venv', 'node_modules', '__pycache__'}
    for path in dbt_root.rglob('*.md'):
        try:
            rel = path.relative_to(dbt_root)
        except Exception:
            continue
        if any(part in skip for part in rel.parts):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except Exception:
            continue
        for m in pat.finditer(text):
            if str(rel) == overview_rel and m.group(1).strip('_').endswith('overview'):
                continue  # shown above
            blocks.append(DbtDocsBlock(
                name=m.group(1),
                content=m.group(2).strip(),
                relative_path=str(rel),
            ))

    return DbtDocsResponse(
        dbt_project_relative_path=chosen.relative_path,
        overview_markdown=overview_md,
        overview_relative_path=overview_rel,
        blocks=sorted(blocks, key=lambda b: b.name),
    )


class ScaffoldDbtDocsRequest(BaseModel):
    dbt_relative_path: str
    generate_blocks: bool = True  # also write a starter doc-blocks file


class ScaffoldDbtDocsResponse(BaseModel):
    success: bool
    overview_written: str | None = None      # relative path (dbt-root-relative)
    blocks_written: str | None = None        # ditto, if generate_blocks
    already_existed: bool = False


@router.post('/{project_id}/dbt-docs/scaffold', response_model=ScaffoldDbtDocsResponse, dependencies=[Depends(local_only)])
async def scaffold_dbt_docs(project_id: str, request: ScaffoldDbtDocsRequest):
    """Bootstrap dbt docs content from the current manifest so users
    don't stare at an empty Docs tab. Writes two files (both dbt-root
    relative):

      • models/overview.md — a project-level index grouped by subfolder,
        listing every model + its description. Non-destructive: leaves
        an existing overview.md untouched.
      • models/_generated_docs.md (opt-in) — one `{% docs %}` block per
        model that already has a description. Users can then reference
        these via `{{ doc('block_name') }}` from schema.yml without
        having to write the block themselves.
    """
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    _refuse_copy(root, request.dbt_relative_path)
    dbt_root = dbt_outside.folder_to_read(root, request.dbt_relative_path)
    if not dbt_root.exists() or not (dbt_root / 'dbt_project.yml').exists():
        raise HTTPException(status_code=404, detail=f"No dbt_project.yml at {request.dbt_relative_path}")

    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    nodes = manifest.get('nodes') or {}
    sources = manifest.get('sources') or {}

    # Group models by their first-level subfolder under models/ so the
    # overview reads like a table of contents ("staging", "marts",
    # "intermediate" — the folder shape most dbt projects use).
    models_by_folder: dict[str, list[dict]] = {}
    for uid, node in nodes.items():
        if node.get('resource_type') != 'model':
            continue
        path = node.get('original_file_path') or ''
        parts = path.split('/')
        # Expect models/<folder>/<file>.sql — if flatter, bucket under
        # "models".
        folder = parts[1] if len(parts) >= 3 and parts[0] == 'models' else 'models'
        models_by_folder.setdefault(folder, []).append({
            'name': node.get('name', ''),
            'description': (node.get('description') or '').strip(),
            'materialization': (node.get('config') or {}).get('materialized'),
            'tags': node.get('tags') or [],
        })
    for arr in models_by_folder.values():
        arr.sort(key=lambda m: m['name'])

    # Compose overview.md — safe to iterate on manually afterward. We
    # include one YAML-esque "at a glance" line per model so it's
    # scannable even before humans add prose.
    overview_lines: list[str] = []
    project_name = None
    try:
        import yaml as _yaml
        pj = _yaml.safe_load((dbt_root / 'dbt_project.yml').read_text()) or {}
        project_name = pj.get('name')
    except Exception:
        project_name = None
    title = project_name or dbt_root.name
    overview_lines.append(f'# {title}')
    overview_lines.append('')
    overview_lines.append(f'{{% docs __overview__ %}}')
    overview_lines.append('')
    overview_lines.append(f'Welcome to the **{title}** dbt project.')
    overview_lines.append('')
    total_models = sum(len(a) for a in models_by_folder.values())
    total_sources = len([s for s in sources.values() if s.get('resource_type') == 'source'])
    overview_lines.append(f'This project has **{total_models} models** across {len(models_by_folder)} folder(s) and **{total_sources} sources**.')
    overview_lines.append('')
    overview_lines.append('## Models')
    overview_lines.append('')
    for folder in sorted(models_by_folder.keys()):
        overview_lines.append(f'### `{folder}/`')
        overview_lines.append('')
        for m in models_by_folder[folder]:
            mat = f' _[{m["materialization"]}]_' if m['materialization'] else ''
            desc = m['description'] or '_No description yet._'
            overview_lines.append(f'- **`{m["name"]}`**{mat} — {desc}')
        overview_lines.append('')
    if total_sources > 0:
        overview_lines.append('## Sources')
        overview_lines.append('')
        for uid, node in sorted(sources.items()):
            src_name = node.get('source_name') or ''
            tbl = node.get('name') or ''
            desc = (node.get('description') or '').strip() or '_No description yet._'
            overview_lines.append(f'- **`{src_name}.{tbl}`** — {desc}')
        overview_lines.append('')
    overview_lines.append('{% enddocs %}')
    overview_lines.append('')

    overview_path = dbt_root / 'models' / 'overview.md'
    already_existed = overview_path.exists()
    overview_written: str | None = None
    if not already_existed:
        overview_path.parent.mkdir(parents=True, exist_ok=True)
        overview_path.write_text('\n'.join(overview_lines))
        overview_written = str(overview_path.relative_to(dbt_root))

    blocks_written: str | None = None
    if request.generate_blocks:
        # Write one {% docs %} block per model that has a description,
        # so users can reference them via {{ doc('<name>__doc') }}.
        block_lines: list[str] = ['<!-- Auto-generated dbt doc blocks.', '     Edit these to enrich descriptions, then reference them from', '     schema.yml via {{ doc(\'<name>__doc\') }}. -->', '']
        wrote_any = False
        for folder in sorted(models_by_folder.keys()):
            for m in models_by_folder[folder]:
                desc = m['description']
                if not desc:
                    continue
                block_lines.append(f'{{% docs {m["name"]}__doc %}}')
                block_lines.append(desc)
                block_lines.append('{% enddocs %}')
                block_lines.append('')
                wrote_any = True
        if wrote_any:
            blocks_path = dbt_root / 'models' / '_generated_docs.md'
            if not blocks_path.exists():
                blocks_path.parent.mkdir(parents=True, exist_ok=True)
                blocks_path.write_text('\n'.join(block_lines))
                blocks_written = str(blocks_path.relative_to(dbt_root))

    return ScaffoldDbtDocsResponse(
        success=True,
        overview_written=overview_written,
        blocks_written=blocks_written,
        already_existed=already_existed,
    )


class DocsGenerateResponse(BaseModel):
    success: bool
    duration_ms: int
    stdout: str
    stderr: str


@router.post('/{project_id}/dbt-docs/generate', response_model=DocsGenerateResponse, dependencies=[Depends(local_only)])
async def dbt_docs_generate(project_id: str, request: ScaffoldDbtDocsRequest):
    """Shell out to `dbt docs generate` for the target project — this
    populates target/catalog.json (column data types, row counts, byte
    sizes from the warehouse) which then feeds the Columns section in
    the drawer and the KPI cards.

    The scaffold endpoint above handles the "docs source content" side
    of the story (overview.md + doc blocks); this endpoint is for the
    dbt-native step that reads back from the warehouse."""
    import subprocess as _sp
    import time as _time
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_root = dbt_outside.folder_to_read(root, request.dbt_relative_path)
    if not dbt_root.exists() or not (dbt_root / 'dbt_project.yml').exists():
        raise HTTPException(status_code=404, detail=f"No dbt_project.yml at {request.dbt_relative_path}")

    # Use the venv's dbt if present; falls back to whatever is on PATH.
    from ..core.uv_binary import venv_bin_path as _venv_bin_path
    from ..services.dbt_edit import dbt_env as _proj_env
    _dbt_resolved = _venv_bin_path(root / '.venv', 'dbt')
    dbt_bin = str(_dbt_resolved) if _dbt_resolved.exists() else 'dbt'
    started = _time.time()
    try:
        r = await asyncio.to_thread(
            _sp.run, [dbt_bin, 'docs', 'generate', '--no-use-colors'],
            cwd=str(dbt_root), env=await asyncio.to_thread(_proj_env, root, dbt_root), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600,
        )
    except _sp.TimeoutExpired:
        raise HTTPException(status_code=504, detail="dbt docs generate timed out after 10 minutes")
    except FileNotFoundError:
        raise HTTPException(status_code=500, detail="dbt CLI not found — install a dbt adapter in the project venv first.")
    duration_ms = int((_time.time() - started) * 1000)
    return DocsGenerateResponse(
        success=r.returncode == 0,
        duration_ms=duration_ms,
        stdout=r.stdout,
        stderr=r.stderr,
    )


# ---------------------------------------------------------------------------
# dbt selectors — saved `--select` recipes users define in selectors.yml
# (or selectors.json in older projects). The Selectors sub-tab lists
# them and offers a one-click run button.
# ---------------------------------------------------------------------------

class DbtSelector(BaseModel):
    name: str
    description: str | None = None
    definition: dict = {}     # raw yaml — we render it as tree, not parse deeply
    default: bool = False


class DbtSelectorsResponse(BaseModel):
    dbt_project_relative_path: str
    selectors: list[DbtSelector] = []


@router.get('/{project_id}/dbt-selectors', response_model=DbtSelectorsResponse)
async def get_dbt_selectors(project_id: str, dbt_relative_path: str | None = None):
    """Parse selectors.yml at the dbt project root — returns the saved
    selection recipes. Empty list when the file doesn't exist (which is
    the common case for smaller projects)."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        return DbtSelectorsResponse(dbt_project_relative_path='', selectors=[])
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    dbt_root = dbt_outside.folder_to_read(root, chosen.relative_path)
    sel_yml = dbt_root / 'selectors.yml'
    selectors: list[DbtSelector] = []
    if sel_yml.exists():
        try:
            parsed = _yaml.safe_load(sel_yml.read_text()) or {}
            for s in parsed.get('selectors', []) or []:
                selectors.append(DbtSelector(
                    name=s.get('name', 'unnamed'),
                    description=s.get('description'),
                    definition=s.get('definition') or {},
                    default=bool(s.get('default')),
                ))
        except Exception:
            pass
    return DbtSelectorsResponse(
        dbt_project_relative_path=chosen.relative_path,
        selectors=selectors,
    )


# ---------------------------------------------------------------------------
# dbt exposures — declared downstream consumers (dashboards, ML models,
# notebooks). Parsed straight out of manifest.json.
# ---------------------------------------------------------------------------

class DbtExposure(BaseModel):
    unique_id: str
    name: str
    type: str | None = None            # dashboard | notebook | analysis | ml | application
    label: str | None = None
    description: str | None = None
    owner_name: str | None = None
    owner_email: str | None = None
    url: str | None = None
    maturity: str | None = None
    tags: list[str] = []
    depends_on_nodes: list[str] = []


class DbtExposuresResponse(BaseModel):
    dbt_project_relative_path: str
    exposures: list[DbtExposure] = []


@router.get('/{project_id}/dbt-exposures', response_model=DbtExposuresResponse)
async def get_dbt_exposures(project_id: str, dbt_relative_path: str | None = None):
    """List exposures declared in the dbt project's manifest. Empty when
    manifest hasn't been generated yet — recommend running `dbt parse`."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        return DbtExposuresResponse(dbt_project_relative_path='', exposures=[])
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    dbt_root = dbt_outside.folder_to_read(root, chosen.relative_path)
    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    exposures: list[DbtExposure] = []
    for uid, node in (manifest.get('exposures') or {}).items():
        owner = node.get('owner') or {}
        exposures.append(DbtExposure(
            unique_id=uid,
            name=node.get('name', uid.split('.')[-1]),
            type=node.get('type'),
            label=node.get('label'),
            description=node.get('description'),
            owner_name=owner.get('name'),
            owner_email=owner.get('email'),
            url=node.get('url'),
            maturity=node.get('maturity'),
            tags=list(node.get('tags') or []),
            depends_on_nodes=list((node.get('depends_on') or {}).get('nodes') or []),
        ))
    return DbtExposuresResponse(
        dbt_project_relative_path=chosen.relative_path,
        exposures=sorted(exposures, key=lambda e: e.name),
    )


# ---------------------------------------------------------------------------
# dbt semantic models — MetricFlow/semantic layer definitions (entities,
# dimensions, measures) declared on top of a dbt model. Read side parses
# straight out of manifest.json, same as exposures above. Write side
# (add_dbt_semantic_model/delete_dbt_semantic_model, below the read
# models) follows exposures' own merge-by-name pattern into a dedicated
# models/semantic_models.yml.
# ---------------------------------------------------------------------------

class DbtSemanticEntity(BaseModel):
    name: str
    type: str | None = None   # primary | foreign | unique | natural
    expr: str | None = None
    description: str | None = None


class DbtSemanticDimension(BaseModel):
    name: str
    type: str | None = None   # categorical | time
    expr: str | None = None
    description: str | None = None


class DbtSemanticMeasure(BaseModel):
    name: str
    agg: str | None = None    # sum | count | count_distinct | average | min | max | ...
    expr: str | None = None
    description: str | None = None
    agg_time_dimension: str | None = None


class DbtSemanticModel(BaseModel):
    unique_id: str
    name: str
    description: str | None = None
    model: str | None = None              # underlying dbt model ref, e.g. ref('orders')
    primary_entity: str | None = None
    entities: list[DbtSemanticEntity] = []
    dimensions: list[DbtSemanticDimension] = []
    measures: list[DbtSemanticMeasure] = []
    tags: list[str] = []
    depends_on_nodes: list[str] = []


class DbtSemanticModelsResponse(BaseModel):
    dbt_project_relative_path: str
    semantic_models: list[DbtSemanticModel] = []


@router.get('/{project_id}/dbt-semantic-models', response_model=DbtSemanticModelsResponse)
async def get_dbt_semantic_models(project_id: str, dbt_relative_path: str | None = None):
    """List semantic models declared in the dbt project's manifest (dbt's
    semantic layer / MetricFlow feature -- entities, dimensions, and
    measures layered on top of a model). Empty when the manifest hasn't
    been generated yet, or the project doesn't define any."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        return DbtSemanticModelsResponse(dbt_project_relative_path='', semantic_models=[])
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    dbt_root = dbt_outside.folder_to_read(root, chosen.relative_path)
    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    semantic_models: list[DbtSemanticModel] = []
    for uid, node in (manifest.get('semantic_models') or {}).items():
        semantic_models.append(DbtSemanticModel(
            unique_id=uid,
            name=node.get('name', uid.split('.')[-1]),
            description=node.get('description'),
            model=node.get('model'),
            primary_entity=node.get('primary_entity'),
            entities=[
                DbtSemanticEntity(
                    name=e.get('name', ''),
                    type=e.get('type'),
                    expr=e.get('expr'),
                    description=e.get('description'),
                )
                for e in (node.get('entities') or [])
            ],
            dimensions=[
                DbtSemanticDimension(
                    name=d.get('name', ''),
                    type=d.get('type'),
                    expr=d.get('expr'),
                    description=d.get('description'),
                )
                for d in (node.get('dimensions') or [])
            ],
            measures=[
                DbtSemanticMeasure(
                    name=m.get('name', ''),
                    agg=m.get('agg'),
                    expr=m.get('expr'),
                    description=m.get('description'),
                    agg_time_dimension=m.get('agg_time_dimension'),
                )
                for m in (node.get('measures') or [])
            ],
            tags=list(node.get('tags') or []),
            depends_on_nodes=list((node.get('depends_on') or {}).get('nodes') or []),
        ))
    return DbtSemanticModelsResponse(
        dbt_project_relative_path=chosen.relative_path,
        semantic_models=sorted(semantic_models, key=lambda s: s.name),
    )


class AddDbtSemanticEntityRequest(BaseModel):
    name: str
    type: str = 'foreign'        # primary | foreign | unique | natural
    expr: str | None = None      # defaults to `name` if the column differs
    description: str | None = None


class AddDbtSemanticDimensionRequest(BaseModel):
    name: str
    type: str = 'categorical'    # categorical | time
    time_granularity: str | None = None  # day | week | month | quarter | year -- only when type == 'time'
    expr: str | None = None
    description: str | None = None


class AddDbtSemanticMeasureRequest(BaseModel):
    name: str
    agg: str = 'sum'             # sum | count | count_distinct | average | min | max | sum_boolean | median
    expr: str | None = None
    description: str | None = None
    agg_time_dimension: str | None = None  # which time dimension this measure aggregates over


class AddDbtSemanticModelRequest(BaseModel):
    dbt_relative_path: str
    name: str
    model: str                   # dbt model name (wrapped into ref('...') on write)
    description: str | None = None
    primary_entity: str | None = None       # only needed if no entity below has type: primary
    default_agg_time_dimension: str | None = None  # written as defaults.agg_time_dimension
    entities: list[AddDbtSemanticEntityRequest] = []
    dimensions: list[AddDbtSemanticDimensionRequest] = []
    measures: list[AddDbtSemanticMeasureRequest] = []


@router.post('/{project_id}/dbt-semantic-models', response_model=DbtSemanticModelsResponse, dependencies=[Depends(local_only)])
async def add_dbt_semantic_model(project_id: str, request: AddDbtSemanticModelRequest):
    """Write a semantic model to <dbt_root>/models/semantic_models.yml.
    Non-destructive: merges with existing entries by name, same pattern
    as add_dbt_exposure."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    if not request.name.strip():
        raise HTTPException(status_code=400, detail="Semantic model name is required.")
    if not request.model.strip():
        raise HTTPException(status_code=400, detail="Underlying dbt model is required.")
    if not request.entities:
        raise HTTPException(status_code=400, detail="At least one entity is required (dbt needs exactly one marked type: primary).")

    sm_path = dbt_root / 'models' / 'semantic_models.yml'
    existing: dict = {}
    if sm_path.exists():
        try:
            existing = _yaml.safe_load(sm_path.read_text()) or {}
        except Exception:
            existing = {}
    existing.setdefault('version', 2)
    semantic_models = list(existing.get('semantic_models') or [])

    entities: list[dict] = []
    for e in request.entities:
        if not e.name.strip():
            continue
        item: dict = {'name': e.name.strip(), 'type': e.type}
        if e.expr: item['expr'] = e.expr
        if e.description: item['description'] = e.description
        entities.append(item)
    if not any(e.get('type') == 'primary' for e in entities) and not request.primary_entity:
        raise HTTPException(status_code=400, detail="dbt requires exactly one entity with type: primary (or set primary_entity explicitly).")

    dimensions: list[dict] = []
    for d in request.dimensions:
        if not d.name.strip():
            continue
        item = {'name': d.name.strip(), 'type': d.type}
        if d.type == 'time' and d.time_granularity:
            item['type_params'] = {'time_granularity': d.time_granularity}
        if d.expr: item['expr'] = d.expr
        if d.description: item['description'] = d.description
        dimensions.append(item)

    measures: list[dict] = []
    for m in request.measures:
        if not m.name.strip():
            continue
        item = {'name': m.name.strip(), 'agg': m.agg}
        if m.expr: item['expr'] = m.expr
        if m.description: item['description'] = m.description
        if m.agg_time_dimension: item['agg_time_dimension'] = m.agg_time_dimension
        measures.append(item)

    entry: dict = {
        'name': request.name.strip(),
        'model': f"ref('{request.model.strip()}')",
    }
    if request.description: entry['description'] = request.description
    if request.primary_entity: entry['primary_entity'] = request.primary_entity
    if entities: entry['entities'] = entities
    if dimensions: entry['dimensions'] = dimensions
    if measures: entry['measures'] = measures
    if request.default_agg_time_dimension:
        entry['defaults'] = {'agg_time_dimension': request.default_agg_time_dimension}

    semantic_models = [s for s in semantic_models if s.get('name') != request.name.strip()]
    semantic_models.append(entry)
    existing['semantic_models'] = semantic_models
    sm_path.parent.mkdir(parents=True, exist_ok=True)
    sm_path.write_text(_yaml.dump(existing, sort_keys=False))
    return await get_dbt_semantic_models(project_id, dbt_relative_path=request.dbt_relative_path)


# ---------------------------------------------------------------------------
# Write endpoints for selectors / exposures / sources — power the
# "Add" dialogs on each sub-tab. All three write yml non-destructively:
# we read any existing file, merge our entry into the collection, and
# write it back. Users still own the yml files; we're just editing.
# ---------------------------------------------------------------------------

def _refuse_copy(root: Path, dbt_relative_path: str) -> None:
    """Dagster's copy of a repository is replaced on the next refresh: what is written there would be lost."""
    repo = dbt_outside.repository(root, dbt_relative_path)
    if repo:
        raise HTTPException(status_code=409, detail=f"This dbt project lives in {repo.shown}, so change it there. Here you can add and change models with "
                                                    "steps or SQL: they are sent there as a pull request.")


def _resolve_dbt_root_for_write(project, dbt_relative_path: str | None) -> Path:
    """Shared helper — locate the (chosen) dbt project's root for the
    write endpoints. Raises 404 when no dbt project is present so the
    caller doesn't need to duplicate the enumeration boilerplate."""
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        raise HTTPException(status_code=404, detail="No dbt project found in this Dagster project.")
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    _refuse_copy(root, chosen.relative_path)
    return (root / chosen.relative_path).resolve()


class AddDbtSelectorRequest(BaseModel):
    dbt_relative_path: str
    name: str
    description: str | None = None
    definition: dict            # opaque dbt selector definition tree
    default: bool = False


@router.post('/{project_id}/dbt-selectors', response_model=DbtSelectorsResponse, dependencies=[Depends(local_only)])
async def add_dbt_selector(project_id: str, request: AddDbtSelectorRequest):
    """Add a selector to <dbt_root>/selectors.yml. Non-destructive: if
    the file already exists we upsert by name; if not, we create it."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    if not request.name.strip():
        raise HTTPException(status_code=400, detail="Selector name is required.")
    sel_path = dbt_root / 'selectors.yml'
    existing: dict = {}
    if sel_path.exists():
        try:
            existing = _yaml.safe_load(sel_path.read_text()) or {}
        except Exception:
            existing = {}
    selectors = list(existing.get('selectors') or [])
    entry = {'name': request.name.strip(), 'definition': request.definition}
    if request.description:
        entry['description'] = request.description
    if request.default:
        entry['default'] = True
    # Upsert by name so re-submitting overwrites.
    selectors = [s for s in selectors if s.get('name') != request.name.strip()]
    selectors.append(entry)
    existing['selectors'] = selectors
    sel_path.write_text(_yaml.dump(existing, sort_keys=False))
    # Return the updated list so the UI refreshes automatically.
    return await get_dbt_selectors(project_id, dbt_relative_path=request.dbt_relative_path)


class AddDbtExposureRequest(BaseModel):
    dbt_relative_path: str
    name: str
    type: str = 'dashboard'      # dashboard | notebook | analysis | ml | application
    label: str | None = None
    description: str | None = None
    owner_name: str | None = None
    owner_email: str | None = None
    url: str | None = None
    maturity: str | None = None  # low | medium | high
    depends_on: list[str] = []   # ref names or source.<name>.<table>


@router.post('/{project_id}/dbt-exposures', response_model=DbtExposuresResponse, dependencies=[Depends(local_only)])
async def add_dbt_exposure(project_id: str, request: AddDbtExposureRequest):
    """Write an exposure to <dbt_root>/models/exposures.yml. Non-
    destructive: merges with existing entries by name."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    if not request.name.strip():
        raise HTTPException(status_code=400, detail="Exposure name is required.")

    exp_path = dbt_root / 'models' / 'exposures.yml'
    existing: dict = {}
    if exp_path.exists():
        try:
            existing = _yaml.safe_load(exp_path.read_text()) or {}
        except Exception:
            existing = {}
    existing.setdefault('version', 2)
    exposures = list(existing.get('exposures') or [])

    # dbt expects each depends_on entry to be a jinja expression:
    #   - ref('my_model')      → pass "my_model"
    #   - source('foo', 'bar') → pass "source.foo.bar"
    # We convert on the write side so users just click model names.
    depends_on = []
    for d in request.depends_on:
        if d.startswith('source.'):
            parts = d.split('.', 2)
            if len(parts) == 3:
                depends_on.append(f"source('{parts[1]}', '{parts[2]}')")
        else:
            # Strip any leading "model." prefix from unique_ids.
            depends_on.append(f"ref('{d.split('.')[-1]}')")

    entry: dict = {'name': request.name.strip(), 'type': request.type}
    if request.label: entry['label'] = request.label
    if request.description: entry['description'] = request.description
    if request.maturity: entry['maturity'] = request.maturity
    if request.url: entry['url'] = request.url
    if depends_on: entry['depends_on'] = depends_on
    owner: dict = {}
    if request.owner_name: owner['name'] = request.owner_name
    if request.owner_email: owner['email'] = request.owner_email
    # dbt requires owner: {email}; add a stub email if user only gave a name.
    if owner:
        if 'email' not in owner:
            owner['email'] = f"{(request.owner_name or 'unknown').lower().replace(' ', '.')}@example.com"
        entry['owner'] = owner

    exposures = [e for e in exposures if e.get('name') != request.name.strip()]
    exposures.append(entry)
    existing['exposures'] = exposures
    exp_path.parent.mkdir(parents=True, exist_ok=True)
    exp_path.write_text(_yaml.dump(existing, sort_keys=False))
    return await get_dbt_exposures(project_id, dbt_relative_path=request.dbt_relative_path)


class DbtSourceColumn(BaseModel):
    name: str
    description: str | None = None
    tests: list[str] = []           # e.g. ['not_null', 'unique']


class DbtFreshnessThreshold(BaseModel):
    count: int
    period: str                      # 'minute' | 'hour' | 'day'


class AddDbtSourceRequest(BaseModel):
    dbt_relative_path: str
    source_name: str                 # top-level source: my_saas
    schema: str | None = None        # warehouse schema
    database: str | None = None      # optional
    table_name: str                  # e.g. orders
    description: str | None = None
    loaded_at_field: str | None = None
    warn_after: DbtFreshnessThreshold | None = None
    error_after: DbtFreshnessThreshold | None = None
    columns: list[DbtSourceColumn] = []


@router.post('/{project_id}/dbt-sources', dependencies=[Depends(local_only)])
async def add_dbt_source(project_id: str, request: AddDbtSourceRequest):
    """Write a source table entry to <dbt_root>/models/sources.yml.
    Merges tables into an existing source (by name) or creates a new
    source block. Freshness thresholds are optional."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    if not request.source_name.strip() or not request.table_name.strip():
        raise HTTPException(status_code=400, detail="source_name and table_name are required.")

    src_path = dbt_root / 'models' / 'sources.yml'
    existing: dict = {}
    if src_path.exists():
        try:
            existing = _yaml.safe_load(src_path.read_text()) or {}
        except Exception:
            existing = {}
    existing.setdefault('version', 2)
    sources = list(existing.get('sources') or [])

    # Find the source block or create it.
    src_block: dict | None = next((s for s in sources if s.get('name') == request.source_name.strip()), None)
    if src_block is None:
        src_block = {'name': request.source_name.strip(), 'tables': []}
        sources.append(src_block)
    if request.schema: src_block['schema'] = request.schema
    if request.database: src_block['database'] = request.database

    # Compose the table entry.
    table_entry: dict = {'name': request.table_name.strip()}
    if request.description: table_entry['description'] = request.description
    if request.loaded_at_field: table_entry['loaded_at_field'] = request.loaded_at_field
    freshness: dict = {}
    if request.warn_after: freshness['warn_after'] = {'count': request.warn_after.count, 'period': request.warn_after.period}
    if request.error_after: freshness['error_after'] = {'count': request.error_after.count, 'period': request.error_after.period}
    if freshness: table_entry['freshness'] = freshness
    if request.columns:
        table_entry['columns'] = [
            {k: v for k, v in {
                'name': c.name, 'description': c.description, 'tests': (c.tests or None),
            }.items() if v}
            for c in request.columns
        ]

    tables = list(src_block.get('tables') or [])
    tables = [t for t in tables if t.get('name') != request.table_name.strip()]
    tables.append(table_entry)
    src_block['tables'] = tables

    existing['sources'] = sources
    src_path.parent.mkdir(parents=True, exist_ok=True)
    src_path.write_text(_yaml.dump(existing, sort_keys=False))
    return {'success': True, 'relative_path': str(src_path.relative_to(dbt_root))}


# ---------------------------------------------------------------------------
# Delete endpoints for the yaml-backed writables. All non-destructive
# except the thing they explicitly remove; return the updated list so
# the UI refreshes without a second fetch.
# ---------------------------------------------------------------------------

class DeleteByNameRequest(BaseModel):
    dbt_relative_path: str
    name: str


@router.post('/{project_id}/dbt-selectors/delete', response_model=DbtSelectorsResponse, dependencies=[Depends(local_only)])
async def delete_dbt_selector(project_id: str, request: DeleteByNameRequest):
    """Remove a selector from selectors.yml by name."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    sel_path = dbt_root / 'selectors.yml'
    if not sel_path.exists():
        raise HTTPException(status_code=404, detail="No selectors.yml — nothing to remove.")
    try:
        existing = _yaml.safe_load(sel_path.read_text()) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse selectors.yml: {e}")
    selectors = list(existing.get('selectors') or [])
    filtered = [s for s in selectors if s.get('name') != request.name]
    if len(filtered) == len(selectors):
        raise HTTPException(status_code=404, detail=f"Selector '{request.name}' not found.")
    existing['selectors'] = filtered
    sel_path.write_text(_yaml.dump(existing, sort_keys=False))
    return await get_dbt_selectors(project_id, dbt_relative_path=request.dbt_relative_path)


@router.post('/{project_id}/dbt-exposures/delete', response_model=DbtExposuresResponse, dependencies=[Depends(local_only)])
async def delete_dbt_exposure(project_id: str, request: DeleteByNameRequest):
    """Remove an exposure from models/exposures.yml by name."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    exp_path = dbt_root / 'models' / 'exposures.yml'
    if not exp_path.exists():
        raise HTTPException(status_code=404, detail="No models/exposures.yml — nothing to remove.")
    try:
        existing = _yaml.safe_load(exp_path.read_text()) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse exposures.yml: {e}")
    exposures = list(existing.get('exposures') or [])
    filtered = [e for e in exposures if e.get('name') != request.name]
    if len(filtered) == len(exposures):
        raise HTTPException(status_code=404, detail=f"Exposure '{request.name}' not found.")
    existing['exposures'] = filtered
    exp_path.write_text(_yaml.dump(existing, sort_keys=False))
    return await get_dbt_exposures(project_id, dbt_relative_path=request.dbt_relative_path)


@router.post('/{project_id}/dbt-semantic-models/delete', response_model=DbtSemanticModelsResponse, dependencies=[Depends(local_only)])
async def delete_dbt_semantic_model(project_id: str, request: DeleteByNameRequest):
    """Remove a semantic model from models/semantic_models.yml by name."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    sm_path = dbt_root / 'models' / 'semantic_models.yml'
    if not sm_path.exists():
        raise HTTPException(status_code=404, detail="No models/semantic_models.yml — nothing to remove.")
    try:
        existing = _yaml.safe_load(sm_path.read_text()) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse semantic_models.yml: {e}")
    semantic_models = list(existing.get('semantic_models') or [])
    filtered = [s for s in semantic_models if s.get('name') != request.name]
    if len(filtered) == len(semantic_models):
        raise HTTPException(status_code=404, detail=f"Semantic model '{request.name}' not found.")
    existing['semantic_models'] = filtered
    sm_path.write_text(_yaml.dump(existing, sort_keys=False))
    return await get_dbt_semantic_models(project_id, dbt_relative_path=request.dbt_relative_path)


class DeleteDbtSourceRequest(BaseModel):
    dbt_relative_path: str
    source_name: str
    table_name: str


@router.post('/{project_id}/dbt-sources/delete', dependencies=[Depends(local_only)])
async def delete_dbt_source(project_id: str, request: DeleteDbtSourceRequest):
    """Remove one table from a source block in models/sources.yml. If
    the source block ends up empty, remove it entirely so we don't
    leave a dangling `- name:` with no tables."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    src_path = dbt_root / 'models' / 'sources.yml'
    if not src_path.exists():
        raise HTTPException(status_code=404, detail="No models/sources.yml — nothing to remove.")
    try:
        existing = _yaml.safe_load(src_path.read_text()) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse sources.yml: {e}")
    sources = list(existing.get('sources') or [])
    changed = False
    new_sources = []
    for s in sources:
        if s.get('name') != request.source_name:
            new_sources.append(s)
            continue
        tables = [t for t in (s.get('tables') or []) if t.get('name') != request.table_name]
        if len(tables) != len(s.get('tables') or []):
            changed = True
        if tables:
            s['tables'] = tables
            new_sources.append(s)
        # else drop the source block entirely
    if not changed:
        raise HTTPException(status_code=404, detail=f"Source '{request.source_name}.{request.table_name}' not found.")
    existing['sources'] = new_sources
    src_path.write_text(_yaml.dump(existing, sort_keys=False))
    return {'success': True, 'relative_path': str(src_path.relative_to(dbt_root))}


class DeleteDbtModelRequest(BaseModel):
    dbt_relative_path: str
    model_unique_id: str
    delete_schema_entry: bool = True   # also strip the model's block from schema.yml
    force: bool = False                # delete even if other models/exposures depend on it


def dbt_model_dependents(manifest: dict, unique_id: str) -> list[dict]:
    """Models, snapshots, seeds-free consumers and exposures that depend on `unique_id`, direct only.
    Tests are excluded: they belong to the model and go away with it. Deleting a model something else
    `ref()`s makes dbt fail to parse the whole project, so callers must warn first."""
    out: list[dict] = []
    nodes = manifest.get('nodes') or {}
    exposures = manifest.get('exposures') or {}
    for child_id in (manifest.get('child_map') or {}).get(unique_id, []):
        child = nodes.get(child_id) or exposures.get(child_id)
        if not child:
            continue
        rt = child.get('resource_type')
        if rt in ('model', 'snapshot', 'exposure'):
            out.append({'name': child.get('name') or child_id, 'kind': rt, 'unique_id': child_id})
    return out


class DbtModelDependentsRequest(BaseModel):
    dbt_relative_path: str
    model_unique_id: str


@router.post('/{project_id}/dbt-model/dependents')
async def get_dbt_model_dependents(project_id: str, request: DbtModelDependentsRequest):
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    return {'dependents': dbt_model_dependents(manifest, request.model_unique_id)}


class DeleteDbtModelResponse(BaseModel):
    success: bool
    deleted_sql: str | None = None      # relative path of the sql that was removed
    schema_yml_updated: str | None = None
    detail: str | None = None


@router.post('/{project_id}/dbt-model/delete', response_model=DeleteDbtModelResponse, dependencies=[Depends(local_only)])
async def delete_dbt_model(project_id: str, request: DeleteDbtModelRequest):
    """Remove a dbt model — deletes the .sql file and (by default)
    strips its block from the associated schema.yml. Non-destructive
    to other models in the same schema.yml."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)
    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    node = (manifest.get('nodes') or {}).get(request.model_unique_id)
    if not node:
        raise HTTPException(status_code=404, detail=f"Model '{request.model_unique_id}' not found in manifest.")
    rt = node.get('resource_type')
    if rt not in ('model', 'seed', 'snapshot'):
        raise HTTPException(status_code=400, detail=f"Cannot delete resource_type={rt} — only models/seeds/snapshots.")

    dependents = dbt_model_dependents(manifest, request.model_unique_id)
    if dependents and not request.force:
        raise HTTPException(status_code=409, detail={
            'message': f"{node.get('name')} is used by: {', '.join(d['name'] for d in dependents)}. Deleting it would break them.",
            'dependents': dependents,
        })

    sql_rel = node.get('original_file_path')
    deleted_sql: str | None = None
    if sql_rel:
        sql_file = dbt_root / sql_rel
        if sql_file.exists() and sql_file.is_file():
            sql_file.unlink()
            deleted_sql = sql_rel

    schema_updated: str | None = None
    if request.delete_schema_entry:
        patch_path = node.get('patch_path')
        if patch_path:
            rel = patch_path.split('://', 1)[-1]
            yml_path = dbt_root / rel
            if yml_path.exists():
                try:
                    yml_data = _yaml.safe_load(yml_path.read_text()) or {}
                except Exception:
                    yml_data = {}
                name = node.get('name')
                for key in ('models', 'seeds', 'snapshots'):
                    entries = yml_data.get(key)
                    if not entries:
                        continue
                    filtered = [e for e in entries if e.get('name') != name]
                    if len(filtered) != len(entries):
                        yml_data[key] = filtered
                        schema_updated = rel
                if schema_updated:
                    yml_path.write_text(_yaml.dump(yml_data, sort_keys=False))

    if not deleted_sql and not schema_updated:
        raise HTTPException(status_code=404, detail="Neither the SQL file nor a schema.yml entry was found for this model.")

    return DeleteDbtModelResponse(
        success=True,
        deleted_sql=deleted_sql,
        schema_yml_updated=schema_updated,
        detail=f"Removed {node.get('name')}",
    )


# ---------------------------------------------------------------------------
# dbt test authoring — add/remove tests from schema.yml (generic tests)
# or tests/ directory (singular / custom SQL tests). The frontend
# drawer's Tests section calls these to add/remove without users
# having to edit yaml by hand.
# ---------------------------------------------------------------------------

class AddDbtTestRequest(BaseModel):
    """Add a test to the given model. Kind determines what shape of yaml
    is written:
      • not_null / unique — column-level, no config
      • accepted_values — column-level, `values: [...]`
      • relationships — column-level, `to: ref('...')`, `field: ...`
      • dbt_utils — package test, pass through raw `config` dict
      • singular — writes a new SQL file under `tests/<name>.sql`
    """
    dbt_relative_path: str
    model_unique_id: str
    kind: str                              # not_null | unique | accepted_values | relationships | dbt_utils | singular
    # column: required for column-level generic tests + accepted_values + relationships
    column: str | None = None
    # accepted_values config
    values: list[str] | None = None
    # relationships config
    to_model_name: str | None = None       # bare model name — we wrap in ref(...)
    to_field: str | None = None
    # dbt_utils / package tests
    package_test_name: str | None = None   # e.g. 'dbt_utils.expression_is_true'
    package_test_config: dict | None = None
    # singular test
    test_name: str | None = None
    sql: str | None = None
    description: str | None = None


class DbtTestOpResponse(BaseModel):
    success: bool
    relative_path: str                     # where the change was applied
    detail: str | None = None


@router.post('/{project_id}/dbt-test', response_model=DbtTestOpResponse, dependencies=[Depends(local_only)])
async def add_dbt_test(project_id: str, request: AddDbtTestRequest):
    """Persist a dbt test. Locates the model's schema.yml via manifest
    patch_path (falling back to models/schema.yml next to the model
    file) and merges the test into the existing yaml — non-destructive
    to other models/columns/tests in that file."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)

    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    node = (manifest.get('nodes') or {}).get(request.model_unique_id)
    if not node:
        raise HTTPException(status_code=404, detail=f"Model '{request.model_unique_id}' not found in manifest — run `dbt parse` and try again.")
    model_name = node.get('name')

    # Singular test — write to tests/<name>.sql and return.
    if request.kind == 'singular':
        if not request.test_name or not request.sql:
            raise HTTPException(status_code=400, detail="Singular tests require test_name + sql.")
        name = request.test_name.strip()
        if not name or not name.replace('_', '').isalnum():
            raise HTTPException(status_code=400, detail="Test name must be snake_case (letters/digits/underscore).")
        tests_dir = dbt_root / 'tests'
        tests_dir.mkdir(parents=True, exist_ok=True)
        test_path = tests_dir / f'{name}.sql'
        if test_path.exists():
            raise HTTPException(status_code=409, detail=f"Test already exists at {test_path.relative_to(dbt_root)}")
        header = f"-- {request.description or f'Custom test: {name}'}\n\n"
        from ..services import dbt_edit
        try:
            await asyncio.to_thread(dbt_edit.changing, project_service._get_project_dir(project), dbt_root, [test_path],
                                    lambda: test_path.write_text(header + request.sql.strip() + '\n', encoding='utf-8'))
        except dbt_edit.DbtEditError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return DbtTestOpResponse(success=True, relative_path=str(test_path.relative_to(dbt_root)), detail=f"Wrote {name}.sql")

    from ..services import dbt_edit
    try:
        if request.kind == 'dbt_utils':
            if not request.package_test_name:
                raise HTTPException(status_code=400, detail="package_test_name required for dbt_utils tests.")
            entry = {request.package_test_name: (request.package_test_config or {})}
        else:
            entry = dbt_edit.test_entry(request.kind, values=request.values, to_model=request.to_model_name, to_field=request.to_field)
        yml_path = dbt_edit.file_of(dbt_root, node)
        await asyncio.to_thread(dbt_edit.changing, project_service._get_project_dir(project), dbt_root, [yml_path],
                                lambda: dbt_edit.change_model(dbt_root, node, tests=[(request.column, entry)]))
    except dbt_edit.DbtEditError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return DbtTestOpResponse(success=True, relative_path=str(yml_path.relative_to(dbt_root)), detail=f"Added {request.kind} test to {model_name}")


class DeleteDbtTestRequest(BaseModel):
    dbt_relative_path: str
    test_unique_id: str


@router.post('/{project_id}/dbt-test/delete', response_model=DbtTestOpResponse, dependencies=[Depends(local_only)])
async def delete_dbt_test(project_id: str, request: DeleteDbtTestRequest):
    """Remove a test. We use POST rather than DELETE because axios's
    default DELETE without-body support is spotty. The test_unique_id
    is looked up in manifest.json — for singular tests we delete the
    .sql file; for generic tests we scrub the corresponding entry from
    the schema.yml identified by patch_path."""
    from ..services import dbt_edit
    project = project_service.get_project(project_id)
    dbt_root = _resolve_dbt_root_for_write(project, request.dbt_relative_path)

    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    test_node = (manifest.get('nodes') or {}).get(request.test_unique_id)
    if not test_node:
        raise HTTPException(status_code=404, detail=f"Test '{request.test_unique_id}' not found in manifest.")

    meta = test_node.get('test_metadata') or {}
    test_kind = meta.get('name')            # not_null / unique / etc; None for singular
    kwargs = meta.get('kwargs') or {}
    target_col = kwargs.get('column_name') or test_node.get('column_name')

    # Singular test — one .sql file per test. Delete it.
    if not test_kind:
        rel = test_node.get('original_file_path')
        if not rel:
            raise HTTPException(status_code=400, detail="Cannot locate the source file for this singular test.")
        p = dbt_root / rel
        if p.exists() and p.suffix == '.sql':
            p.unlink()
            await asyncio.to_thread(dbt_edit.read_again, project_service._get_project_dir(project), dbt_root)
            return DbtTestOpResponse(success=True, relative_path=str(p.relative_to(dbt_root)), detail="Removed singular test file.")
        raise HTTPException(status_code=404, detail=f"Singular test file not found at {rel}")

    # Generic test — locate schema.yml via patch_path on the *model*
    # this test attaches to.
    depends_on = (test_node.get('depends_on') or {}).get('nodes') or []
    model_uid = test_node.get('attached_node') or next((d for d in depends_on if d.startswith('model.') or d.startswith('source.') or d.startswith('seed.')), None)
    if not model_uid:
        raise HTTPException(status_code=400, detail="Cannot locate the model this test attaches to.")
    model_node = (manifest.get('nodes') or {}).get(model_uid) or (manifest.get('sources') or {}).get(model_uid)
    if not model_node:
        raise HTTPException(status_code=404, detail=f"Model {model_uid} not found in manifest.")
    patch_path = model_node.get('patch_path')
    if not patch_path:
        raise HTTPException(status_code=400, detail="This test's model has no schema.yml patch — cannot locate the yaml to edit.")
    rel = patch_path.split('://', 1)[-1]
    yml_path = dbt_root / rel
    if not yml_path.exists():
        raise HTTPException(status_code=404, detail=f"schema.yml not found at {rel}")

    try:
        y, yml_data = dbt_edit.load(yml_path)
    except dbt_edit.DbtEditError as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse schema.yml: {e}")

    changed = False
    for entries_key in ('models', 'seeds', 'snapshots', 'sources'):
        for m in (yml_data.get(entries_key) or []):
            if m.get('name') != model_node.get('name'):
                continue
            # For sources: iterate the tables list to find the matching one
            tables = m.get('tables') if entries_key == 'sources' else [m]
            for tbl in tables or []:
                if target_col:
                    cols = tbl.get('columns') or []
                    for c in cols:
                        if c.get('name') != target_col:
                            continue
                        changed = _drop_test(c, test_kind, kwargs) or changed
                else:
                    changed = _drop_test(tbl, test_kind, kwargs) or changed

    if not changed:
        raise HTTPException(status_code=404, detail="Test entry not found in schema.yml (may have been removed manually).")

    dbt_edit.save(yml_path, y, yml_data)
    await asyncio.to_thread(dbt_edit.read_again, project_service._get_project_dir(project), dbt_root)
    return DbtTestOpResponse(success=True, relative_path=str(yml_path.relative_to(dbt_root)), detail=f"Removed {test_kind} test from {model_node.get('name')}")


def _drop_test(holder: dict, kind: str, kwargs: dict) -> bool:
    for key in ('tests', 'data_tests'):
        tests = holder.get(key) or []
        left = _filter_out_test(tests, kind, kwargs)
        if len(left) != len(tests):
            if left:
                holder[key] = left
            else:
                del holder[key]
            return True
    return False


def _filter_out_test(tests: list, kind: str, kwargs: dict) -> list:
    """Return `tests` with the matching entry stripped. Handles both
    bare-string form (`- not_null`) and mapping form (`- accepted_values:
    values: [...]`). For mapping-form tests, match on the config keys
    that mirror `kwargs` so we drop the right one when a column has
    multiple accepted_values / relationships tests."""
    result = []
    dropped = False
    for t in tests:
        if isinstance(t, str):
            if not dropped and t == kind:
                dropped = True
                continue
            result.append(t)
            continue
        if isinstance(t, dict) and len(t) == 1:
            k = next(iter(t.keys()))
            if not dropped and k == kind:
                cfg = {**(t[k] or {}), **((t[k] or {}).get('arguments') or {})}  # newer dbt puts them one deeper
                # For accepted_values: compare `values`. For
                # relationships: compare `to` + `field`. Otherwise
                # drop the first match (best-effort).
                if kind == 'accepted_values':
                    if list(cfg.get('values') or []) == list(kwargs.get('values') or []):
                        dropped = True
                        continue
                elif kind == 'relationships':
                    if (cfg.get('field') == kwargs.get('field')) and (str(cfg.get('to') or '').replace(" ", "") == str(kwargs.get('to') or '').replace(" ", "")):
                        dropped = True
                        continue
                else:
                    dropped = True
                    continue
            result.append(t)
            continue
        result.append(t)
    return result


# ---------------------------------------------------------------------------
# Monitors index — one unified surface across Dagster asset checks
# (native + community EnhancedAssetCheck), dbt tests. Read-only for
# v1; the frontend "Monitors" tab renders whatever this returns.
#
# The goal: match Monte Carlo's "at a glance, what monitors do we have
# and how are they doing" without leaving Dagster Designer.
# ---------------------------------------------------------------------------

class Monitor(BaseModel):
    id: str                             # stable identifier — dbt unique_id or asset_check key
    kind: str                           # 'dbt_test' | 'asset_check' | 'enhanced_check'
    label: str                          # short human-readable name
    check_kind: str | None = None       # not_null / unique / freshness / row_count / custom / ...
    target_asset_keys: list[str] = []   # assets this monitor watches
    severity: str = 'error'             # 'error' | 'warn' | 'info'
    last_status: str | None = None      # 'pass' | 'fail' | 'warn' | 'error' | None (never run)
    last_run_at: str | None = None      # ISO ts of the last run when known
    last_run_message: str | None = None
    last_run_failures: int | None = None
    duration_ms: int | None = None
    source_location: str | None = None  # file / defs.yaml where this monitor lives
    source_project: str | None = None   # dbt project name or component instance id
    code_location: str | None = None    # Dagster+ code location this monitor's asset lives in (cloud only)
    schedule: str | None = None         # cron or 'on_materialization' if attached
    tags: list[str] = []
    description: str | None = None
    # Populated by the /monitors index — last-N pass/fail markers so
    # the frontend can render a per-row sparkline without a second
    # round-trip.
    recent_statuses: list[str] = []
    # When each of those ran (ISO-8601, same order and length when known) -- for the sparkline's hover text.
    recent_times: list[str] = []


class MonitorsResponse(BaseModel):
    monitors: list[Monitor]
    stats: dict[str, int]               # total / passing / failing / warn / never_run


def _epoch_to_iso(ts) -> str | None:
    """Dagster's GraphQL timestamps are epoch seconds (float)."""
    try:
        from datetime import datetime, timezone

        return datetime.fromtimestamp(float(ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (TypeError, ValueError, OSError, OverflowError):
        return None


_CHECK_TRENDS_KEPT_SECONDS = 60
_check_trends: dict[tuple, tuple[float, dict[str, dict[str, list[str]]]]] = {}


async def _cloud_check_trends(project: Project) -> dict[str, dict[str, list[str]]]:
    """How each check's last 20 runs went, by monitor id. Dagster+ takes ten checks in a request, so a deployment with
    hundreds needs dozens: a few at a time, and kept for a minute."""
    from ..services.dagster_plus_client import DagsterPlusError, query
    kept_as = (project.id, project.dagster_plus_org, project.dagster_plus_deployment, project.dagster_plus_graph_hydrated_at)
    kept = _check_trends.get(kept_as)
    if kept and time.time() - kept[0] < _CHECK_TRENDS_KEPT_SECONDS:
        return kept[1]
    checks = [(f"{n.data.get('asset_key')}::{c['name']}", n.data.get("asset_key"), c["name"])
              for n in project.graph.nodes if n.node_kind == "asset" for c in n.data.get("checks") or [] if c.get("name") and c.get("last_status")]
    a_few = asyncio.Semaphore(8)
    found: dict[str, dict[str, list[str]]] = {}
    failed: list[str] = []

    async def ask(part: list[tuple]) -> None:
        names = ", ".join(f"$k{i}: AssetKeyInput!, $c{i}: String!" for i in range(len(part)))
        fields = " ".join(f"c{i}: assetCheckExecutions(assetKey: $k{i}, checkName: $c{i}, limit: 20) {{ status timestamp }}" for i in range(len(part)))
        given = {f"k{i}": {"path": key.split("/")} for i, (_, key, _) in enumerate(part)} | {f"c{i}": name for i, (_, _, name) in enumerate(part)}
        async with a_few:
            try:
                data = await query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_dagster_plus_token(project),
                                   f"query DagsterPlusCheckTrends({names}) {{ {fields} }}", given, region=project.dagster_plus_region)
            except DagsterPlusError as e:
                failed.append(str(e))
                return
        for i, (monitor, _, _) in enumerate(part):
            ran = [e for e in reversed(data.get(f"c{i}") or []) if e.get("status")]
            times = [_epoch_to_iso(e.get("timestamp")) for e in ran]
            found[monitor] = {"statuses": [e["status"].lower() for e in ran], "times": times if all(times) else []}

    await asyncio.gather(*(ask(checks[i:i + 10]) for i in range(0, len(checks), 10)))
    if failed and not found:
        raise HTTPException(status_code=502, detail=failed[0])
    if not failed:
        for old in [k for k in _check_trends if k[0] == project.id]:
            del _check_trends[old]
        _check_trends[kept_as] = (time.time(), found)
    return found


@router.get('/{project_id}/monitors/trends')
async def monitor_trends(project_id: str):
    """The recent runs of a Dagster+ project's checks. Apart from the list of monitors, which doesn't have to wait for it."""
    project = project_service.get_project(project_id)
    if not project or not project.is_dagster_plus:
        raise HTTPException(status_code=404, detail="Not a Dagster+ project.")
    return {"trends": await _cloud_check_trends(project)}


async def _enrich_recent_statuses_via_graphql(project: Project, monitors: list["Monitor"]) -> None:
    """Fan out per-monitor `assetCheckExecutions` queries to populate
    `recent_statuses` on each row's Trend sparkline. Works against
    Dagster+ (cloud) or local `dg dev` -- `_run_dagster_graphql`
    picks the right endpoint. Runs everything in parallel via
    asyncio.gather so ~50 monitors resolve in one effective
    round-trip. Failures per monitor are swallowed (the sparkline
    stays empty for that row)."""
    import asyncio
    from ..services.dagster_plus_client import ASSET_CHECK_HISTORY_QUERY

    async def _one(monitor: "Monitor") -> None:
        if "::" not in monitor.id:
            return
        asset_key_str, check_name = monitor.id.rsplit("::", 1)
        asset_key = {"path": asset_key_str.split("/")}
        data = await _run_dagster_graphql(
            project,
            ASSET_CHECK_HISTORY_QUERY,
            {"assetKey": asset_key, "checkName": check_name, "limit": 20, "cursor": None},
        )
        if not data:
            return
        execs = data.get("assetCheckExecutions") or []
        # Newest-first from Dagster; reverse to chronological so the
        # sparkline reads left-to-right (oldest -> newest).
        kept = [e for e in execs if e.get("status")]
        statuses = [(e.get("status") or "").lower() for e in kept]
        statuses.reverse()
        monitor.recent_statuses = statuses[-20:]
        times = [_epoch_to_iso(e.get("timestamp")) for e in kept]
        times.reverse()
        monitor.recent_times = times[-20:] if all(times) else []

    # Only asset-check monitors have `<asset>::<check>` ids that map
    # to Dagster's `assetCheckExecutions` query.
    targets = [m for m in monitors if m.kind == "asset_check" and "::" in m.id]
    if not targets:
        return
    await asyncio.gather(*(_one(m) for m in targets), return_exceptions=True)


def _finalize_monitors_response(monitors: list["Monitor"]) -> "MonitorsResponse":
    """Compute bucket stats + sort monitors for the response. Extracted
    so the cloud path (no local dbt / no monitor history file) can bail
    out early after collecting checks from the graph."""
    def _b(status: str | None) -> str:
        # Local Dagster / dbt use pass|success|fail|error|warn.
        # Dagster+ GraphQL surfaces SUCCEEDED|FAILED|STARTED|SKIPPED
        # from AssetCheckExecutionResolvedStatus. Accept both.
        s = (status or '').lower()
        if s in ('pass', 'success', 'succeeded'): return 'passing'
        if s in ('fail', 'error', 'runtime error', 'failed', 'execution_failed'): return 'failing'
        if s == 'warn': return 'warn'
        return 'never_run'
    stats = {
        'total': len(monitors),
        'passing': sum(1 for m in monitors if _b(m.last_status) == 'passing'),
        'failing': sum(1 for m in monitors if _b(m.last_status) == 'failing'),
        'warn':    sum(1 for m in monitors if _b(m.last_status) == 'warn'),
        'never_run': sum(1 for m in monitors if _b(m.last_status) == 'never_run'),
        'dbt_tests':      sum(1 for m in monitors if m.kind == 'dbt_test'),
        'asset_checks':   sum(1 for m in monitors if m.kind == 'asset_check'),
        'enhanced_checks': sum(1 for m in monitors if m.kind == 'enhanced_check'),
    }
    order = {'failing': 0, 'warn': 1, 'passing': 2, 'never_run': 3}
    monitors.sort(key=lambda m: (order.get(_b(m.last_status), 4), m.label.lower()))
    return MonitorsResponse(monitors=monitors, stats=stats)


@router.get('/{project_id}/monitors', response_model=MonitorsResponse)
async def list_monitors(project_id: str):
    """Aggregate every monitor in the project into one flat list. Sources:

      • Dagster asset checks (native @asset_check or AssetCheckSpec)
        — read from the project graph's per-asset `checks` list which
        is populated on the last regenerate-assets run.
      • Community EnhancedAssetCheckComponent instances — detected via
        component_type string on the graph nodes.
      • dbt tests — parsed from every dbt project's manifest.json +
        run_results.json (last-run status).

    Each source is normalised into a `Monitor` record so the frontend
    doesn't care which flavour created it. Future write endpoints will
    edit the right file kind based on `Monitor.kind`.
    """
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    monitors: list[Monitor] = []

    # Dagster+ projects: skip re-hydrating the EXPENSIVE part here (the
    # real Dagster+ GraphQL query) -- the project graph is already
    # refreshed on GET /projects/{id}, which happens before /monitors
    # on tab switch, and re-running that query here doubled the
    # response time (5-10s for large orgs) and was tripping the
    # frontend 500 timeout without any new information gained.
    #
    # The sandbox merge is a different story though: it's a cheap,
    # local-only call (no real Dagster+ round trip), and its output is
    # explicitly never persisted to disk (see _merge_sandbox_graph's
    # docstring -- the sandbox is ephemeral, so its nodes are recomputed
    # fresh every time rather than cached). project_service.get_project
    # above always reloads from disk, so without re-running this merge
    # here, a monitor scaffolded into the sandbox (e.g. "Generate
    # monitors with AI" on a Dagster+ project) would NEVER show up on
    # this page no matter how many times it's refreshed -- confirmed
    # live as the root cause of exactly that symptom.
    if project.is_dagster_plus:
        await _merge_sandbox_graph(project)

    # --- Native + enhanced asset checks (from the stored project graph) ---
    def _coerce_ts(v) -> str | None:
        """Defensive: some pre-fix cloud project files stored last_run_at
        as a Unix-epoch float. Coerce to ISO string so the Monitor model
        accepts it without a re-hydrate."""
        if v is None or isinstance(v, str):
            return v
        try:
            from datetime import datetime as _d, timezone as _t
            return _d.fromtimestamp(float(v), tz=_t.utc).isoformat()
        except Exception:
            return None

    # Monitors the wizard wrote live in defs/monitors/<name>/ and name their check
    # <name>; whichever component type wrote them (Designer's or the community
    # EnhancedDataQualityChecks), they are deletable from the UI like before.
    _wizard_dir = project_service._get_project_dir(project) / 'src' / (project_service.get_project_root_module(project) or '') / 'defs' / 'monitors'
    wizard_monitor_names = {d.name for d in _wizard_dir.iterdir() if d.is_dir()} if _wizard_dir.is_dir() else set()

    # Checks on a watched database say in words what they look at.
    from ..services import watch
    in_words = watch.sentences(project)

    for node in project.graph.nodes:
        if node.node_kind != 'asset':
            continue
        asset_key = node.data.get('asset_key', '')
        component_type = node.data.get('component_type', '') or ''
        is_enhanced = 'EnhancedAssetCheck' in component_type
        checks = node.data.get('checks') or []
        for check in checks:
            name = check.get('name') or check.get('key') or 'check'
            monitors.append(Monitor(
                id=str(check.get('key') or f"{asset_key}::{name}"),
                kind='enhanced_check' if (is_enhanced or name in wizard_monitor_names or (asset_key, name) in in_words) else 'asset_check',
                label=name,
                check_kind=(check.get('check_kind') or check.get('kind') or None),
                target_asset_keys=[asset_key] if asset_key else [],
                severity=(check.get('severity') or 'error').lower(),
                description=in_words.get((asset_key, name)) or check.get('description'),
                source_location=check.get('source') or node.data.get('source'),
                source_project=node.data.get('code_location') if project.is_dagster_plus else node.data.get('component_id') or component_type.rsplit('.', 1)[-1] if component_type else None,
                code_location=node.data.get('code_location'),
                last_status=check.get('last_status'),
                last_run_at=_coerce_ts(check.get('last_run_at')),
            ))

    # --- dbt tests across every dbt project inside this Dagster project ---
    # Skip for Dagster+ cloud projects: there's no local file system to
    # walk for manifest.json / run_results.json. Asset-check monitors
    # already came from the graph above via the cloud hydrate.
    root = project_service._get_project_dir(project)
    if project.is_dagster_plus:
        # Their recent runs come from /monitors/trends, after the list is on screen.
        # Wrap up early -- everything below (dbt walk + monitor history)
        # depends on a local project directory that cloud projects lack.
        return _finalize_monitors_response(monitors)
    # Snapshot the current run_results.json into monitor history so
    # first-time visits populate a data point without waiting for a
    # subsequent dbt run. Idempotent via de-dupe on (monitor_id, ts).
    try:
        from ..services.monitor_history import snapshot_dbt_run_results
    except Exception:
        snapshot_dbt_run_results = None  # type: ignore
    asset_keys = [str(n.data['asset_key']) for n in project.graph.nodes if n.node_kind == 'asset' and n.data.get('asset_key')]
    for dbt_proj in _find_dbt_projects(root):
        dbt_root = dbt_outside.folder_to_read(root, dbt_proj.relative_path)
        manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
        run_results = _load_dbt_artifact(dbt_root / 'target' / 'run_results.json')
        if snapshot_dbt_run_results and run_results:
            try:
                snapshot_dbt_run_results(root, run_results)
            except Exception:
                pass
        run_by_id: dict[str, dict] = {}
        for r in run_results.get('results', []) or []:
            uid = r.get('unique_id')
            if uid:
                run_by_id[uid] = r

        nodes = manifest.get('nodes') or {}
        for uid, node in nodes.items():
            if node.get('resource_type') != 'test':
                continue
            test_meta = node.get('test_metadata') or {}
            kind = test_meta.get('name') or 'singular'
            kwargs = test_meta.get('kwargs') or {}
            target_col = kwargs.get('column_name') or node.get('column_name')
            # Which asset(s) does this test target? Use depends_on nodes;
            # convert dbt unique_ids into asset-key-like strings so the
            # UI can join monitors ↔ assets when we display them.
            deps = (node.get('depends_on') or {}).get('nodes') or []
            targets = [d for d in deps if d.startswith(('model.', 'source.', 'seed.', 'snapshot.'))]
            # Dagster lists the same test as a check of its asset. That is one check, not two: keep the
            # test, which knows its kind, its column and what its last failure said, and take the asset's own key.
            models = {d.rsplit('.', 1)[-1] for d in targets}
            twins = [m for m in monitors if m.kind == 'asset_check' and m.label == node.get('name') and m.target_asset_keys and m.target_asset_keys[0].rsplit('/', 1)[-1] in models]
            twin = next((m for m in twins if m.source_project in (dbt_proj.name, node.get('package_name'))), twins[0] if len(twins) == 1 else None)
            if twin:
                monitors.remove(twin)
                target_keys = twin.target_asset_keys
            else:
                target_keys = [next((k for k in asset_keys if k.rsplit('/', 1)[-1] == d.rsplit('.', 1)[-1]), d.replace('.', '/')) for d in targets]

            rr = run_by_id.get(uid) or {}
            monitors.append(Monitor(
                id=uid,
                kind='dbt_test',
                label=(f"{kind}.{target_col}" if target_col else (node.get('name') or kind)),
                check_kind=kind,
                target_asset_keys=target_keys,
                severity=(node.get('config') or {}).get('severity', 'error').lower(),
                description=None,
                source_location=node.get('original_file_path'),
                source_project=dbt_proj.name,
                last_status=rr.get('status'),
                last_run_at=rr.get('completed_at') if isinstance(rr.get('completed_at'), str) else None,
                last_run_message=(rr.get('message') or None),
                last_run_failures=rr.get('failures') if isinstance(rr.get('failures'), int) else None,
                duration_ms=int(rr.get('execution_time', 0) * 1000) if rr.get('execution_time') is not None else None,
                tags=list(node.get('tags') or []),
            ))

    # Results Dagster itself recorded in this project's instance (every run, whichever
    # way it was launched). dbt's run_results.json isn't updated by the Dagster dbt
    # component and `dg dev` may not be running, so without this checks read "never run".
    try:
        from ..services.local_check_results import apply_local_check_results
        await asyncio.to_thread(apply_local_check_results, root, monitors)
    except Exception as _e:
        print(f"[monitors] couldn't read check results from the instance: {_e}", flush=True)

    def _bucket(status: str | None) -> str:
        s = (status or '').lower()
        if s in ('pass', 'success'): return 'passing'
        if s in ('fail', 'error', 'runtime error'): return 'failing'
        if s == 'warn': return 'warn'
        return 'never_run'

    stats = {
        'total': len(monitors),
        'passing': sum(1 for m in monitors if _bucket(m.last_status) == 'passing'),
        'failing': sum(1 for m in monitors if _bucket(m.last_status) == 'failing'),
        'warn':    sum(1 for m in monitors if _bucket(m.last_status) == 'warn'),
        'never_run': sum(1 for m in monitors if _bucket(m.last_status) == 'never_run'),
        'dbt_tests':      sum(1 for m in monitors if m.kind == 'dbt_test'),
        'asset_checks':   sum(1 for m in monitors if m.kind == 'asset_check'),
        'enhanced_checks': sum(1 for m in monitors if m.kind == 'enhanced_check'),
    }

    # Sort: failing first (attention!), then warn, then passing, then never-run.
    order = {'failing': 0, 'warn': 1, 'passing': 2, 'never_run': 3}
    monitors.sort(key=lambda m: (order.get(_bucket(m.last_status), 4), m.label.lower()))

    # Sparkline data — pull the last 20 statuses per monitor from the
    # history log so the frontend can render an inline strip per row
    # without a follow-up request per monitor.
    try:
        from ..services.monitor_history import read_events
        raw = read_events(root, limit=5000)
        by_id: dict[str, list[str]] = {}
        times_by_id: dict[str, list[str | None]] = {}
        for evt in raw:
            mid = evt.get('monitor_id')
            st = evt.get('status')
            if not mid or not st:
                continue
            by_id.setdefault(mid, []).append(st)
            times_by_id.setdefault(mid, []).append(evt.get('ts'))
        for m in monitors:
            # Results read from the project's own Dagster instance (above) are the real history;
            # this log only fills monitors the instance knows nothing about. Overwriting
            # unconditionally erased the trend (it showed "no runs") for every check whose
            # history lived in the instance rather than in this log.
            if m.recent_statuses:
                continue
            statuses = by_id.get(m.id) or []
            # Keep only the tail (already chronological — newest last).
            m.recent_statuses = statuses[-20:]
            times = (times_by_id.get(m.id) or [])[-20:]
            m.recent_times = [t for t in times if t] if len(times) == len(m.recent_statuses) and all(times) else []
    except Exception as e:
        print(f"[monitors] sparkline enrichment failed: {e}", flush=True)

    return MonitorsResponse(monitors=monitors, stats=stats)


def _params_from_first_class_form(request) -> dict:
    """Compose the enhanced-check params dict from the flat request
    fields we have first-class forms for. Anything not covered here
    should go through the params_json escape hatch."""
    ck = request.check_kind
    p: dict = {}
    if ck == 'freshness':
        if request.max_age_seconds is None:
            raise HTTPException(status_code=400, detail="freshness requires max_age_seconds.")
        p['max_age_seconds'] = request.max_age_seconds
    elif ck == 'row_count':
        if request.min_row_count is not None: p['min_row_count'] = request.min_row_count
        if request.max_row_count is not None: p['max_row_count'] = request.max_row_count
        if request.row_count_z_score is not None: p['z_score_threshold'] = request.row_count_z_score
        if not p:
            raise HTTPException(status_code=400, detail="row_count needs at least one of: min_row_count, max_row_count, row_count_z_score.")
    elif ck == 'null_ratio':
        if not request.column or request.max_null_ratio is None:
            raise HTTPException(status_code=400, detail="null_ratio needs column + max_null_ratio.")
        p['column'] = request.column; p['max_null_ratio'] = request.max_null_ratio
    elif ck == 'uniqueness':
        if not request.column:
            raise HTTPException(status_code=400, detail="uniqueness needs column.")
        p['column'] = request.column
    elif ck == 'accepted_values':
        if not request.column or not request.accepted_values:
            raise HTTPException(status_code=400, detail="accepted_values needs column + at least one value.")
        p['column'] = request.column; p['values'] = list(request.accepted_values)
    elif ck == 'accepted_range':
        if not request.column or (request.min_value is None and request.max_value is None):
            raise HTTPException(status_code=400, detail="accepted_range needs column + min_value and/or max_value.")
        p['column'] = request.column
        if request.min_value is not None: p['min_value'] = request.min_value
        if request.max_value is not None: p['max_value'] = request.max_value
    elif ck == 'not_null':
        if not request.column:
            raise HTTPException(status_code=400, detail="not_null needs column.")
        p['column'] = request.column
    elif ck == 'custom':
        if not request.custom_sql and not request.custom_python:
            raise HTTPException(status_code=400, detail="custom needs either custom_sql or custom_python.")
        if request.custom_sql: p['sql'] = request.custom_sql
        if request.custom_python: p['python'] = request.custom_python
    elif ck == 'any':
        # No first-class fields — user must send params_json.
        raise HTTPException(status_code=400, detail="'any' kind requires params_json.")
    else:
        # Unknown kind but no params_json — surface a helpful error
        # rather than writing an empty params block.
        raise HTTPException(status_code=400, detail=f"check_kind '{ck}' has no first-class form — send params_json.")
    return p


class AddMonitorRequest(BaseModel):
    """Create a new monitor via the wizard. `implementation` decides
    where the check gets written:
      • 'dbt_test'       → falls through to add_dbt_test (schema.yml)
      • 'enhanced_check' → writes a new EnhancedAssetCheck instance
                           under src/<project>/defs/monitors/<name>/defs.yaml
    """
    implementation: str                      # 'dbt_test' | 'enhanced_check'
    name: str                                # snake_case identifier
    target_asset_key: str                    # asset this monitor watches
    check_kind: str                          # freshness | row_count | null_ratio | uniqueness | accepted_values | accepted_range | not_null | custom
    description: str | None = None
    severity: str = 'error'                  # 'error' | 'warn' | 'info'
    # Kind-specific params (only the fields relevant to check_kind matter):
    max_age_seconds: int | None = None       # freshness
    min_row_count: int | None = None         # row_count lower bound
    max_row_count: int | None = None         # row_count upper bound
    row_count_z_score: float | None = None   # row_count anomaly detection threshold
    column: str | None = None                # null_ratio / uniqueness / accepted_* target column
    max_null_ratio: float | None = None      # null_ratio (0.0..1.0)
    accepted_values: list[str] | None = None
    min_value: float | None = None           # accepted_range
    max_value: float | None = None           # accepted_range
    custom_sql: str | None = None            # kind=custom
    custom_python: str | None = None         # kind=custom
    # Advanced escape hatches for enhanced-check kinds beyond our
    # first-class presets. When the frontend picks a kind we don't
    # have a dedicated form for (drift, quantile, regex, etc.) it
    # sends the config as a raw JSON dict here. Also used by the
    # "any" kind where users type the kind name themselves.
    params_json: dict | None = None
    check_kind_override: str | None = None   # only used when check_kind=='any'
    # Scheduling — attaches to the resulting monitor. cron takes
    # precedence over interval_minutes.
    schedule_cron: str | None = None
    schedule_interval_minutes: int | None = None
    schedule_timezone: str | None = None
    run_on_materialization: bool = True
    # Routing — kept generic; users refine channel per team.
    slack_channel: str | None = None
    email: str | None = None
    # For dbt_test implementation, which dbt project to write into
    dbt_relative_path: str | None = None
    # For dbt_test implementation, which dbt model this test attaches to
    dbt_model_unique_id: str | None = None


class AddMonitorResponse(BaseModel):
    success: bool
    kind: str                                # implementation kind that was used
    relative_path: str                       # where the config was written
    detail: str | None = None
    draft: bool = False                      # it waits among the drafts, to go to Dagster+ as a pull request


@router.post('/{project_id}/monitors', response_model=AddMonitorResponse)
async def add_monitor(project_id: str, request: AddMonitorRequest):
    """Create a monitor. Routes to either the dbt test writer (existing
    endpoint's logic) or the enhanced-check yaml writer depending on
    `implementation`. Non-destructive to any existing defs."""
    import yaml as _yaml
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    name = (request.name or '').strip()
    if not name or not name.replace('_', '').isalnum() or name[0].isdigit():
        raise HTTPException(status_code=400, detail="Monitor name must be snake_case and start with a letter.")

    # -----------------------------------------------------------------
    # Path A: dbt test — delegate to add_dbt_test with a mapped kind.
    # -----------------------------------------------------------------
    if request.implementation == 'dbt_test':
        local_only(project_id)
        if not request.dbt_relative_path or not request.dbt_model_unique_id:
            raise HTTPException(status_code=400, detail="dbt_relative_path + dbt_model_unique_id required for dbt implementation.")
        # Map wizard's check_kind → dbt test kind
        dbt_kind_map = {
            'not_null': 'not_null',
            'uniqueness': 'unique',
            'accepted_values': 'accepted_values',
            'accepted_range': 'dbt_utils',
            'custom': 'singular',
        }
        dbt_kind = dbt_kind_map.get(request.check_kind)
        if not dbt_kind:
            raise HTTPException(status_code=400, detail=f"check_kind '{request.check_kind}' cannot be expressed as a dbt test — try 'enhanced_check'.")
        add_req = AddDbtTestRequest(
            dbt_relative_path=request.dbt_relative_path,
            model_unique_id=request.dbt_model_unique_id,
            kind=dbt_kind,
            column=request.column,
            values=request.accepted_values,
            package_test_name='dbt_utils.accepted_range' if dbt_kind == 'dbt_utils' else None,
            package_test_config={'min_value': request.min_value, 'max_value': request.max_value} if dbt_kind == 'dbt_utils' else None,
            test_name=name if dbt_kind == 'singular' else None,
            sql=request.custom_sql if dbt_kind == 'singular' else None,
            description=request.description,
        )
        result = await add_dbt_test(project_id, add_req)
        return AddMonitorResponse(
            success=result.success,
            kind='dbt_test',
            relative_path=result.relative_path,
            detail=result.detail,
        )

    # -----------------------------------------------------------------
    # Path B: enhanced_check — write a new component instance yaml.
    # We aim for a canonical shape that community EnhancedAssetCheck
    # components can consume. If the user's component expects a
    # slightly different schema, they edit the yaml — the wizard just
    # gives them a good starting point.
    # -----------------------------------------------------------------
    if request.implementation != 'enhanced_check':
        raise HTTPException(status_code=400, detail=f"Unknown implementation: {request.implementation}")

    # A table from a watched database: the check has to know its table and connection, and runs with that table's others.
    from ..services import watch
    if not project.is_dagster_plus and watch.table_of(project, request.target_asset_key):
        from .watch import add_monitor as add_to_watched
        kind = (request.check_kind_override or '').strip() if request.check_kind == 'any' else request.check_kind
        params = dict(request.params_json) if request.params_json is not None else _params_from_first_class_form(request)
        await add_to_watched(project_id, request.target_asset_key, name, kind, {**params, 'column': params.get('column') or request.column, 'text': request.description},
                             request.schedule_cron)
        return AddMonitorResponse(success=True, kind='enhanced_check', relative_path='', detail="Added to this table's checks.")

    # Dagster+ projects have no local code a real deployment ever reads --
    # writing a local defs.yaml here (the plain-project path below) went
    # nowhere, confirmed live the same way "Add data" did (see
    # AddDataDialog's onCloudSourcePicked). Route through the
    # Designer-managed sandbox instead; the already-built "Promote to PR"
    # / "Publish to Dagster+" flow (SandboxStatusPill) picks it up from
    # there same as any other sandbox-authored component.
    is_cloud = bool(project.is_dagster_plus)
    root = project_service._get_project_dir(project)
    defs_root = None
    if not is_cloud:
        if not project.directory_name:
            raise HTTPException(status_code=500, detail="Project has no directory_name — cannot locate defs dir.")
        defs_root = root / 'src' / project_service.get_project_root_module(project) / 'defs' / 'monitors' / name
        if defs_root.exists():
            raise HTTPException(status_code=409, detail=f"Monitor '{name}' already exists at defs/monitors/{name}. Pick a different name.")
        defs_root.mkdir(parents=True, exist_ok=True)

    # Resolve the effective kind + params. If the frontend sent a
    # params_json blob (advanced / any kind path), use it verbatim so
    # we don't gatekeep what kinds the enhanced-check component
    # supports. Otherwise fall back to our first-class forms below.
    effective_kind = request.check_kind_override.strip() if (request.check_kind == 'any' and request.check_kind_override) else request.check_kind
    if request.params_json is not None:
        params: dict[str, Any] = dict(request.params_json)
        # Nothing further to validate — the community component owns
        # the schema and users see errors the next time Dagster loads.
        pass
    else:
        params = _params_from_first_class_form(request)

    # A check always runs when its table or file is made. At its own time as well: a schedule that runs only the check.
    from ..services.community_monitor import SCHEDULE_TYPE, own_time
    cron = (request.schedule_cron or '').strip() or (f'*/{request.schedule_interval_minutes} * * * *' if 0 < (request.schedule_interval_minutes or 0) < 60 else '')
    if cron and len(cron.split()) != 5:
        raise HTTPException(status_code=400, detail=f"'{cron}' isn't a time Dagster understands. It needs five parts, such as 0 6 * * * for every day at 6:00.")
    schedule = own_time(name, request.target_asset_key, cron, request.schedule_timezone) if cron else None

    if is_cloud:
        from ..services import drafts_service
        from ..services.community_monitor import COMMUNITY_TYPE, advanced
        node = next((n for n in project.graph.nodes if (n.data or {}).get('asset_key') == request.target_asset_key), None)
        location = (node.data or {}).get('code_location') if node else None
        if location and location != '__sandbox__':
            checks = advanced(effective_kind, params, name=name, asset=request.target_asset_key, severity=request.severity or 'warn')
            if checks is None:
                raise HTTPException(status_code=400, detail="This kind of check can't be added to a live project yet. Pick another one. For how old something may get, use a late-data rule.")
            drafts_service.add_checks(project_id, location, project.dagster_plus_deployment, COMMUNITY_TYPE, request.target_asset_key, checks, schedule)
            return AddMonitorResponse(success=True, kind='enhanced_check', relative_path='', draft=True, detail='Saved as a draft. It runs on Dagster+ once its pull request is merged.')

    alerts_block: dict[str, Any] = {}
    if request.slack_channel:
        alerts_block['slack_channel'] = request.slack_channel
    if request.email:
        alerts_block['email'] = request.email

    attributes: dict[str, Any] = {
        'name': name,
        'asset': request.target_asset_key,
        'kind': effective_kind,
        'severity': request.severity,
        'params': params,
    }
    if request.description:
        attributes['description'] = request.description
    if alerts_block:
        attributes['alerts'] = alerts_block

    # Canonical component type. `_copy_component_classes_to_project` (called
    # whenever any other component gets written — see
    # project_service._generate_component_yaml_files) copies
    # dagster_designer_components INTO the project's own package, at
    # `<module_name>.dagster_designer_components`, not as a top-level
    # importable module — same convention SqlTransformerComponent,
    # DbtProjectWithTranslatorComponent, etc. all use for their `type:`.
    # Writing the bare, unprefixed name here was a real, confirmed-live
    # bug: `dg list defs` fails the whole location with
    # "Module `dagster_designer_components` not found" the first time any
    # monitor actually gets added to a Designer-scaffolded project (import
    # projects with their own top-level dagster_designer_components
    # dependency are the one case the bare name ever worked for, which is
    # presumably how this went unnoticed).
    if is_cloud:
        from ..services import designer_loc_service
        state = await designer_loc_service.ensure_running(project_id)
        sandbox_module = state.dir().name
        doc_type = f'{sandbox_module}.dagster_designer_components.EnhancedAssetCheckComponent'
        doc: dict[str, Any] = {'type': doc_type, 'attributes': attributes}
        header = (
            "# Monitor authored via Dagster Designer's Add-monitor wizard, routed\n"
            "# into the Designer sandbox -- this project is connected to Dagster+\n"
            "# with no local code of its own to write into. Open the Sandbox\n"
            "# status pill and \"Promote to PR\" or \"Publish to Dagster+\" to ship\n"
            "# this to a real deployment.\n"
        )
        try:
            result = await designer_loc_service.scaffold_component(
                project_id=project_id,
                component_type=doc_type,
                attributes_yaml=header + _yaml.dump(doc, sort_keys=False),
                component_id=name,
            )
        except RuntimeError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return AddMonitorResponse(
            success=True,
            kind='enhanced_check',
            relative_path=result['path'],
            detail=(
                "Authored in the Designer sandbox (not your real deployment yet) -- "
                "open the Sandbox status pill and \"Promote to PR\" or "
                "\"Publish to Dagster+\" to ship it."
            ),
        )

    module_name = project_service.get_project_root_module(project) or ''
    # Prefer the community EnhancedDataQualityChecks component (ships in
    # dagster-community-components, nothing to copy into the project). Kinds it
    # has no equivalent for (freshness, advanced params_json) still use
    # Designer's own component, which needs its package copied into the
    # project first -- otherwise the whole project fails to load on that monitor.
    from ..services.community_monitor import COMMUNITY_TYPE, advanced as _community_attributes
    community_attrs = _community_attributes(
        effective_kind, params, name=name, asset=request.target_asset_key, severity=request.severity or 'warn',
    )
    if community_attrs is not None:
        doc: dict[str, Any] = {'type': COMMUNITY_TYPE, 'attributes': community_attrs}
    else:
        if not (project_service._get_project_dir(project) / 'src' / module_name / 'dagster_designer_components').exists():
            project_service._copy_component_classes_to_project(project)
        doc = {
            'type': f'{module_name}.dagster_designer_components.EnhancedAssetCheckComponent',
            'attributes': attributes,
        }

    defs_yaml_path = defs_root / 'defs.yaml'
    header = (
        f"# Monitor written by Dagster Designer's Add-monitor wizard.\n"
        + ("# Uses the community EnhancedDataQualityChecks component.\n" if community_attrs is not None else
           "# Rename `type:` to match your project's enhanced-check component if different.\n")
        + f"# See docs: https://dagster.io/community-components/enhanced-asset-check\n"
    )
    defs_yaml_path.write_text(header + _yaml.dump(doc, sort_keys=False))
    if schedule:
        beside = defs_root.parent / schedule['schedule_name']
        beside.mkdir(exist_ok=True)
        (beside / 'defs.yaml').write_text(_yaml.safe_dump({'type': SCHEDULE_TYPE, 'attributes': schedule}, sort_keys=False, allow_unicode=True))
    return AddMonitorResponse(
        success=True,
        kind='enhanced_check',
        relative_path=str(defs_yaml_path.relative_to(root)),
        detail=f"Wrote {defs_yaml_path.name} — re-run Dagster to pick up the new check.",
    )


# ---------------------------------------------------------------------------
# Blast radius — given a failing monitor, walk downstream from its
# target asset(s) so users see what's actually at risk. Returns both
# affected assets and exposures. Powers the "Impact" section in the
# Monitors drawer.
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# AI features — Claude-backed "Ask this monitor" + "Generate monitors
# for an asset". Both endpoints call the Anthropic Messages API when
# ANTHROPIC_API_KEY is set. Non-blocking degradation: if the key is
# missing we surface a clear "configure ANTHROPIC_API_KEY" error, not
# a stack trace.
# ---------------------------------------------------------------------------

class MonitorAskRequest(BaseModel):
    question: str
    # Optional chat history so users can ask follow-ups. Each turn is
    # {role: 'user' | 'assistant', content: str}.
    history: list[dict] = []


class MonitorAskResponse(BaseModel):
    answer: str
    used_context: dict  # what we passed to the model — helps debugging


def _openai_params(url: str, body: dict) -> dict:
    from ..services.genie_service import _openai_modern_params  # lazy: genie_service is heavy and imported elsewhere on demand

    return _openai_modern_params(url, body)


ANTHROPIC_MODEL = "claude-sonnet-5-6"
OPENAI_MODEL = "gpt-5.4-mini"


async def _call_llm(system_prompt: str, user_prompt: str, prior_turns: list[dict] | None = None) -> str:
    """LLM wrapper that transparently uses whichever provider key is
    configured. Prefers Anthropic when both are set (Claude is the
    tighter fit for structured reasoning we do here). Returns the
    model's text reply. Falls back to a clear error when neither key
    is present."""
    import os as _os
    import httpx as _httpx

    anthropic_key = _os.getenv("ANTHROPIC_API_KEY")
    openai_key = _os.getenv("OPENAI_API_KEY")

    from ..services import ai_program, claude_code_llm
    from ..services.genie_service import GenieError

    has_key = bool(anthropic_key or openai_key)
    if await asyncio.to_thread(claude_code_llm.preferred) or (not has_key and claude_code_llm.available()):
        msgs = [t for t in (prior_turns or []) if t.get("role") in ("user", "assistant") and t.get("content")]
        try:
            return await claude_code_llm.complete(system_prompt, msgs + [{"role": "user", "content": user_prompt}])
        except GenieError as e:
            if not has_key:
                raise HTTPException(status_code=502, detail=str(e))
            print(f"[ai] {ai_program.name()} could not answer, using the API key: {e}", flush=True)
    if not has_key:
        raise HTTPException(
            status_code=400,
            detail=(
                "No LLM API key configured. Add one in Settings (or turn on Claude Code or another AI program there, which needs no key), "
                "or set ANTHROPIC_API_KEY / OPENAI_API_KEY in your .env and restart the backend."
            ),
        )

    # Normalize chat history to a shape both providers accept.
    normalized: list[dict] = []
    for turn in (prior_turns or []):
        role = turn.get("role")
        content = turn.get("content")
        if role in ("user", "assistant") and content:
            normalized.append({"role": role, "content": content})

    if anthropic_key:
        messages = normalized + [{"role": "user", "content": user_prompt}]
        async with _httpx.AsyncClient(timeout=120.0) as client:
            r = await client.post(
                "https://api.anthropic.com/v1/messages",
                headers={
                    "x-api-key": anthropic_key,
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                json={
                    "model": ANTHROPIC_MODEL,
                    "max_tokens": 16000,  # it thinks first, and that counts
                    "output_config": {"effort": "medium"},
                    "system": system_prompt,
                    "messages": messages,
                },
            )
        if r.status_code != 200:
            raise HTTPException(status_code=502, detail=f"Anthropic error {r.status_code}: {r.text[:400]}")
        data = r.json()
        blocks = data.get("content") or []
        text = next((b.get("text", "") for b in blocks if b.get("type") == "text"), "")
        return text.strip()

    # OpenAI path — system prompt goes as the first message.
    messages = [{"role": "system", "content": system_prompt}] + normalized + [{"role": "user", "content": user_prompt}]
    async with _httpx.AsyncClient(timeout=120.0) as client:
        r = await client.post(
            "https://api.openai.com/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {openai_key}",
                "content-type": "application/json",
            },
            json=_openai_params("https://api.openai.com", {
                "model": OPENAI_MODEL,
                "messages": messages,
                "temperature": 0.3,
                "max_tokens": 2048,
            }),
        )
    if r.status_code != 200:
        raise HTTPException(status_code=502, detail=f"OpenAI error {r.status_code}: {r.text[:400]}")
    data = r.json()
    choices = data.get("choices") or []
    if not choices:
        raise HTTPException(status_code=502, detail="OpenAI returned no choices.")
    return (choices[0].get("message") or {}).get("content", "").strip()


# Keep the old name as an alias for any earlier code that references it.
_call_claude = _call_llm


async def _call_llm_with_mcp(
    system_prompt: str,
    user_prompt: str,
    project: "Project",
    prior_turns: list[dict] | None = None,
    max_tool_iterations: int = 4,
    only_look: bool = False,
) -> tuple[str, list[str]]:
    """Like _call_llm, but for a live Dagster+ connection, gives the model
    real tool access via Dagster+'s hosted MCP server (live run status,
    asset health, run logs, Insights metrics, ...) instead of only
    reasoning over whatever static snapshot we baked into the prompt.
    Falls back to plain _call_llm for local projects, or if the MCP
    session can't be established (non-fatal -- a chat turn should still
    answer from context rather than fail outright).

    Returns (answer, tool_names_used) -- the caller can surface which
    tools were consulted so users see when the assistant looked something
    up live vs. answered from the page's own context."""
    if not getattr(project, "is_dagster_plus", False) or not project.dagster_plus_org or not project_dagster_plus_token(project):
        return await _call_llm(system_prompt, user_prompt, prior_turns), []

    from ..services.dagster_plus_mcp import DagsterPlusMcpSession, DagsterPlusMcpError

    try:
        async with DagsterPlusMcpSession(
            project.dagster_plus_org, project_dagster_plus_token(project), project.dagster_plus_region,
        ) as mcp:
            tools = await mcp.list_tools()
            if only_look:  # nothing that starts, stops or changes anything
                tools = [t for t in tools if str(t.get("name", "")).startswith(("get_", "list_"))]
            # Tool schemas require a `deployment_name` argument the model
            # has no way to know -- hint it so it doesn't have to ask the
            # user or guess.
            hinted_prompt = (
                f"{user_prompt}\n\n"
                f"(For any tool call needing a deployment_name, use \"{project.dagster_plus_deployment}\".)"
            )
            return await _run_mcp_tool_loop(system_prompt, hinted_prompt, prior_turns, mcp, tools, max_tool_iterations)
    except DagsterPlusMcpError as e:
        print(f"[mcp] session failed, falling back to context-only answer: {e}", flush=True)
        return await _call_llm(system_prompt, user_prompt, prior_turns), []


async def _cc_mcp_tool_loop(system_prompt, user_prompt, prior_turns, mcp, tools, max_iterations) -> tuple[str, list[str]]:
    """The same loop as _run_mcp_tool_loop, answered by the chosen AI program (no API key): each turn it either calls Dagster+ tools or replies."""
    from ..services import ai_program, claude_code_llm
    from ..services.dagster_plus_mcp import DagsterPlusMcpError
    from ..services.genie_service import GenieError

    anth_tools = [
        {"name": t["name"], "description": t.get("description", ""), "input_schema": t.get("inputSchema") or {"type": "object", "properties": {}}}
        for t in tools
    ]
    messages: list[dict] = [t for t in (prior_turns or []) if t.get("role") in ("user", "assistant") and t.get("content")]
    messages.append({"role": "user", "content": user_prompt})
    used: list[str] = []
    talk: dict = {}
    if ai_program.chosen() == "agy":  # it looks things up one at a time, in one conversation
        max_iterations *= 4
    try:
        for _ in range(max_iterations):
            try:
                resp = await claude_code_llm.messages_response({"system": system_prompt, "messages": messages, "tools": anth_tools, "talk": talk})
            except GenieError as e:
                raise HTTPException(status_code=502, detail=str(e))
            calls = [b for b in resp["content"] if b["type"] == "tool_use"]
            text = "\n".join(b["text"] for b in resp["content"] if b["type"] == "text").strip()
            if not calls:
                return text, used
            results = []
            for c in calls:
                used.append(c["name"])
                try:
                    out = await mcp.call_tool(c["name"], c["input"])
                except DagsterPlusMcpError as e:
                    out = f"Error calling {c['name']}: {e}"
                results.append({"type": "tool_result", "tool_use_id": c["id"], "content": str(out)})
            messages.append({"role": "assistant", "content": resp["content"]})
            messages.append({"role": "user", "content": results})
    finally:
        await claude_code_llm.done(talk)
    return text or "I looked things up but ran out of steps before finishing. Ask again, a bit narrower.", used


async def _run_mcp_tool_loop(
    system_prompt: str,
    user_prompt: str,
    prior_turns: list[dict] | None,
    mcp: "Any",
    tools: list[dict],
    max_iterations: int,
) -> tuple[str, list[str]]:
    """Provider-specific agentic loop: send messages + tool schemas, and
    whenever the model asks to call a tool, execute it against the live
    MCP session and feed the result back, repeating until the model
    answers in plain text or we hit max_iterations (bounds latency/cost
    against a model that keeps calling tools)."""
    import os as _os
    import json as _json
    import httpx as _httpx
    from ..services.dagster_plus_mcp import DagsterPlusMcpError

    anthropic_key = _os.getenv("ANTHROPIC_API_KEY")
    openai_key = _os.getenv("OPENAI_API_KEY")
    from ..services import ai_program, claude_code_llm

    has_key = bool(anthropic_key or openai_key)
    if await asyncio.to_thread(claude_code_llm.preferred) or (not has_key and claude_code_llm.available()):
        try:
            return await _cc_mcp_tool_loop(system_prompt, user_prompt, prior_turns, mcp, tools, max_iterations)
        except HTTPException as e:
            if not has_key:
                raise
            print(f"[ai] {ai_program.name()} could not answer, using the API key: {e.detail}", flush=True)
    if not has_key:
        raise HTTPException(status_code=400, detail="No LLM API key configured. Add one in Settings, or turn on Claude Code or another AI program there.")

    normalized: list[dict] = []
    for turn in (prior_turns or []):
        role = turn.get("role")
        content = turn.get("content")
        if role in ("user", "assistant") and content:
            normalized.append({"role": role, "content": content})

    tools_used: list[str] = []

    async def _exec_tool(name: str, arguments: dict) -> str:
        tools_used.append(name)
        try:
            return await mcp.call_tool(name, arguments)
        except DagsterPlusMcpError as e:
            # Feed the error back to the model as the tool result rather
            # than failing the whole turn -- it can often route around a
            # bad argument (e.g. retry with a different filter) or just
            # tell the user it couldn't look something up.
            return f"Error calling {name}: {e}"

    if anthropic_key:
        anthropic_tools = [
            {"name": t["name"], "description": t.get("description", ""), "input_schema": t.get("inputSchema") or {"type": "object", "properties": {}}}
            for t in tools
        ]
        messages: list[dict] = normalized + [{"role": "user", "content": user_prompt}]
        async with _httpx.AsyncClient(timeout=120.0) as client:
            for _ in range(max_iterations):
                r = await client.post(
                    "https://api.anthropic.com/v1/messages",
                    headers={"x-api-key": anthropic_key, "anthropic-version": "2023-06-01", "content-type": "application/json"},
                    json={
                        "model": ANTHROPIC_MODEL, "max_tokens": 16000, "output_config": {"effort": "medium"}, "system": system_prompt,
                        "messages": messages, "tools": anthropic_tools,
                    },
                )
                if r.status_code != 200:
                    raise HTTPException(status_code=502, detail=f"Anthropic error {r.status_code}: {r.text[:400]}")
                data = r.json()
                blocks = data.get("content") or []
                messages.append({"role": "assistant", "content": blocks})
                if data.get("stop_reason") != "tool_use":
                    text = next((b.get("text", "") for b in blocks if b.get("type") == "text"), "")
                    return text.strip(), tools_used
                tool_results = []
                for b in blocks:
                    if b.get("type") != "tool_use":
                        continue
                    result_text = await _exec_tool(b.get("name", ""), b.get("input") or {})
                    tool_results.append({"type": "tool_result", "tool_use_id": b.get("id"), "content": result_text})
                messages.append({"role": "user", "content": tool_results})
        return "I looked into this but couldn't finish in time -- try a narrower question.", tools_used

    # OpenAI path.
    openai_tools = [
        {"type": "function", "function": {"name": t["name"], "description": t.get("description", ""), "parameters": t.get("inputSchema") or {"type": "object", "properties": {}}}}
        for t in tools
    ]
    messages = [{"role": "system", "content": system_prompt}] + normalized + [{"role": "user", "content": user_prompt}]
    async with _httpx.AsyncClient(timeout=120.0) as client:
        for _ in range(max_iterations):
            r = await client.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": f"Bearer {openai_key}", "content-type": "application/json"},
                json=_openai_params("https://api.openai.com", {"model": OPENAI_MODEL, "messages": messages, "tools": openai_tools, "temperature": 0.3, "max_tokens": 2048}),
            )
            if r.status_code != 200:
                raise HTTPException(status_code=502, detail=f"OpenAI error {r.status_code}: {r.text[:400]}")
            data = r.json()
            choices = data.get("choices") or []
            if not choices:
                raise HTTPException(status_code=502, detail="OpenAI returned no choices.")
            msg = choices[0].get("message") or {}
            tool_calls = msg.get("tool_calls") or []
            messages.append(msg)
            if not tool_calls:
                return (msg.get("content") or "").strip(), tools_used
            for tc in tool_calls:
                fn = tc.get("function") or {}
                try:
                    args = _json.loads(fn.get("arguments") or "{}")
                except _json.JSONDecodeError:
                    args = {}
                result_text = await _exec_tool(fn.get("name", ""), args)
                messages.append({"role": "tool", "tool_call_id": tc.get("id"), "content": result_text})
    return "I looked into this but couldn't finish in time -- try a narrower question.", tools_used


# ---------------------------------------------------------------------------
# Auto Coverage -- Sifflet-style "suggest a monitoring baseline for me"
# for a single asset. Heuristics-only for now: freshness (when the asset
# has a schedule), row_count anomaly, null_ratio per column, uniqueness
# on id-shaped columns. No LLM required; deterministic + explainable.
# ---------------------------------------------------------------------------


class AutoCoverageSuggestion(BaseModel):
    """One proposed check. The shape maps 1:1 to the fields the
    /monitors POST endpoint understands so apply-flow can forward
    without translation."""
    name: str
    check_kind: str                          # freshness | row_count | null_ratio | uniqueness
    description: str
    severity: str = 'error'
    target_column: str | None = None
    # Per-kind params (only the relevant ones are populated):
    max_age_seconds: int | None = None
    min_row_count: int | None = None
    max_row_count: int | None = None
    row_count_z_score: float | None = None
    max_null_ratio: float | None = None
    min_value: float | None = None
    accepted_values: list[str] | None = None
    # Rationale for the suggestion -- lets users understand WHY we
    # suggested it. Shows in the UI as a helper line.
    rationale: str
    # Confidence: 'high' | 'medium' | 'low'. UI can pre-check high-
    # confidence suggestions and leave the rest for the user to opt in.
    confidence: str = 'medium'


class AutoCoverageSuggestResponse(BaseModel):
    asset_key: str
    suggestions: list[AutoCoverageSuggestion]
    # Why there aren't more: its data couldn't be looked at.
    note: str | None = None


@router.post('/{project_id}/assets/coverage-suggest', response_model=AutoCoverageSuggestResponse)
async def suggest_auto_coverage(project_id: str, request: dict):
    """Given an asset key, propose a set of monitors to add. Reads
    from the hydrated project graph so it works for both local and
    Dagster+ projects (though only local can currently apply)."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    asset_key = (request.get('asset_key') or '').strip()
    if not asset_key:
        raise HTTPException(status_code=400, detail="asset_key is required.")

    node = next(
        (n for n in (project.graph.nodes if project.graph else []) if
         n.node_kind == 'asset' and (n.data.get('asset_key') == asset_key or n.id == asset_key)),
        None,
    )
    if not node:
        raise HTTPException(status_code=404, detail=f"Asset '{asset_key}' not found in this project.")

    from ..services import watch
    if watch.table_of(project, asset_key):
        from .watch import look_at
        have = {c.get('name') for c in (node.data or {}).get('checks') or []}
        kinds = {'fresh': 'freshness', 'rows': 'row_count', 'blank': 'not_null', 'unique': 'uniqueness', 'values': 'accepted_values', 'positive': 'accepted_range'}
        return AutoCoverageSuggestResponse(asset_key=asset_key, suggestions=[
            AutoCoverageSuggestion(name=c['id'], check_kind=kinds[c['kind']], description=watch.words(c), confidence='high' if c['on'] else 'medium',
                                   rationale=c.get('note') or 'Suggested from what the data looks like today.')
            for c in watch.suggest(await look_at(project_id, asset_key)) if c['id'] not in have])

    d = node.data or {}
    columns: dict = d.get('columns') or {}
    if project.is_dagster_plus and not columns:
        known = request.get('columns')
        columns = {c: {} for c in (known if known is not None else (await _columns_of(project, [asset_key])).get(asset_key, []))}
    schedules: list = d.get('schedules') or []
    existing_checks: list = d.get('checks') or []
    existing_kinds = {(c.get('check_kind') or c.get('kind') or '').lower() for c in existing_checks}
    existing_by_col = {(c.get('target_column') or ''): (c.get('check_kind') or '').lower()
                       for c in existing_checks if c.get('target_column')}

    suggestions: list[AutoCoverageSuggestion] = []
    safe_name = asset_key.replace('/', '_').replace('.', '_').replace('-', '_').lower()

    # ---- What its last result looks like --------------------------------
    names = {str(c.get('name') or '') for c in existing_checks}
    data = await _rows_of(project, asset_key, saved_only=bool(request.get('saved_only')))
    if data:
        from ..services import suggest_checks
        for c in await asyncio.to_thread(suggest_checks.suggest, *data):
            name = f"{safe_name}_{watch.slug(c['id']).lower()}"
            if name in names or (c['check_kind'] == 'row_count' and 'row_count' in existing_kinds):
                continue
            suggestions.append(AutoCoverageSuggestion(
                name=name, confidence='high' if c['on'] else 'medium', rationale=c['rationale'] or "Suggested from what it gave last.",
                **{k: v for k, v in c.items() if k not in ('id', 'on', 'rationale')}))
        columns = {}  # its rows say more than the names of its columns

    # ---- 1) Freshness ---------------------------------------------------
    # If the asset has a schedule, suggest an SLA at 2x the perceived
    # cadence. Without cron parsing we use a heuristic tiered ceiling:
    # daily → 26h, hourly → 90m, weekly → 8d. Otherwise no suggestion.
    if 'freshness' not in existing_kinds and schedules and not project.is_dagster_plus:  # there, late data has its own rules
        cron = (schedules[0] or {}).get('cron') or ''
        max_age = _infer_freshness_max_age_seconds(cron)
        if max_age:
            suggestions.append(AutoCoverageSuggestion(
                name=f"{safe_name}_freshness",
                check_kind='freshness',
                description="It is made on time",
                max_age_seconds=max_age,
                rationale="It runs on a schedule. This fails when it was last made too long ago for that.",
                confidence='high',
            ))

    # ---- 2) Row-count anomaly ------------------------------------------
    # Broadly applicable -- z-score detects sudden drops / spikes without
    # needing the user to hard-code min/max bounds. Skip if the asset
    # already has ANY row-count check to avoid duplicates.
    if 'row_count' not in existing_kinds:
        suggestions.append(AutoCoverageSuggestion(
            name=f"{safe_name}_row_count_anomaly",
            check_kind='row_count',
            description="The number of rows is about what it usually is",
            row_count_z_score=3.0,
            rationale="Learns what is usual from its runs, so it needs a few before it says anything.",
            confidence='medium' if data else 'high',
        ))

    # ---- 3) Uniqueness on id-shaped columns ----------------------------
    ID_PATTERNS = ('_id', '_key', '_pk', '_uid')
    for col in columns.keys():
        col_l = col.lower()
        looks_id = (col_l in ('id', 'pk', 'uid', 'uuid') or any(col_l.endswith(p) for p in ID_PATTERNS))
        if not looks_id:
            continue
        if existing_by_col.get(col) in ('uniqueness', 'unique'):
            continue
        suggestions.append(AutoCoverageSuggestion(
            name=f"{safe_name}_{col}_unique",
            check_kind='uniqueness',
            description=f"Every {col} appears once",
            target_column=col,
            rationale="It looks like a number or code that tells the rows apart.",
            confidence='high',
        ))

    # ---- 4) Null ratio on columns without an obvious nullable name -----
    # For every column not already covered, propose a null_ratio<=1%.
    # Pre-checking only 'high confidence' (id + freshness) is intentional;
    # we mark null_ratio suggestions medium so users opt in per-column.
    NULLABLE_HINTS = ('optional', 'nullable', 'note', 'comment', 'nickname')
    for col in columns.keys():
        col_l = col.lower()
        if any(h in col_l for h in NULLABLE_HINTS):
            continue  # column name suggests nulls are expected
        if existing_by_col.get(col) in ('null_ratio', 'not_null'):
            continue
        suggestions.append(AutoCoverageSuggestion(
            name=f"{safe_name}_{col}_not_null",
            check_kind='null_ratio',
            description=f"{col} is almost never empty",
            target_column=col,
            max_null_ratio=0.01,
            rationale="Fails when more than 1% of the rows have nothing there.",
            confidence='medium',
        ))

    return AutoCoverageSuggestResponse(asset_key=asset_key, suggestions=suggestions,
                                       note=None if data or columns else "There is no table to look at yet, so this is all that can be suggested. Run it first for checks on its columns.")


async def _rows_of(project, asset_key: str, saved_only: bool) -> tuple[list[dict], list[str], int | None] | None:
    """(rows, columns, how many there are) of a step's last result, or None when there is no table to see. `saved_only`: don't open it now."""
    if project.is_dagster_plus:
        return None
    from ..services import preview_store
    from .assets import preview_asset_data
    for limit in (1000, 100):
        kept = await asyncio.to_thread(preview_store.load, project.id, asset_key, limit)
        if kept and kept.get('data') and kept.get('columns'):
            return kept['data'], kept['columns'], kept.get('row_count')
    if saved_only:
        return None
    try:
        seen = await preview_asset_data(project.id, asset_key, sample_limit=1000)
    except Exception as e:  # noqa: BLE001 -- there is less to suggest, that's all
        print(f"[checks] couldn't look at {asset_key}: {e}", flush=True)
        return None
    return (seen.data, seen.columns, seen.row_count) if seen.success and seen.data and seen.columns else None


def _infer_freshness_max_age_seconds(cron: str) -> int | None:
    """Very rough cron parser -- we're not trying to be a real cron
    library, just to get a ballpark cadence. Falls back to daily.
    Returns 2x the cadence as the SLA."""
    if not cron:
        return 26 * 3600  # 26h -- generous daily
    c = cron.strip().lower()
    # Common shortcuts first
    if c in ('@hourly', '0 * * * *'):
        return 2 * 3600 + 30 * 60      # 2h30m
    if c in ('@daily', '@midnight', '0 0 * * *'):
        return 26 * 3600                # 26h
    if c in ('@weekly',) or c.endswith(' * 0'):
        return 8 * 24 * 3600            # 8d
    # If there's a specific minute + hour with a day-of-week, treat as weekly
    parts = c.split()
    if len(parts) == 5:
        _min, hour, dom, mon, dow = parts
        # Very roughly: if dom+mon+dow are wildcards → daily; if dow is set → weekly.
        if dom == '*' and mon == '*' and dow == '*':
            return 26 * 3600
        if dow != '*' and dom == '*':
            return 8 * 24 * 3600
    return 26 * 3600


class ApplyCoverageRequest(BaseModel):
    asset_key: str
    suggestions: list[AutoCoverageSuggestion]


class ApplyCoverageResponse(BaseModel):
    applied: int
    failed: list[dict] = []                  # [{name, error}]
    drafts: int = 0                          # how many of them wait as a draft for Dagster+


@router.post('/{project_id}/assets/coverage-apply', response_model=ApplyCoverageResponse)
async def apply_auto_coverage(project_id: str, request: ApplyCoverageRequest):
    """Apply a batch of AutoCoverage suggestions. Each becomes an
    EnhancedAssetCheck instance via the existing add_monitor logic.
    Continues past individual failures so a bad suggestion doesn't
    block the rest."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    from ..services import watch
    if watch.table_of(project, request.asset_key):
        from .watch import AddRequest, add, look_at
        chosen = {s.name for s in request.suggestions}
        checks = [{**c, 'on': True} for c in watch.suggest(await look_at(project_id, request.asset_key)) if c['id'] in chosen]
        if checks:
            await add(project_id, AddRequest(asset=request.asset_key, checks=checks))
        return ApplyCoverageResponse(applied=len(checks), failed=[{'name': n, 'error': "It doesn't fit the data any more."} for n in chosen - {c['id'] for c in checks}])

    applied = drafts = 0
    failed: list[dict] = []
    for s in request.suggestions:
        try:
            req = AddMonitorRequest(
                implementation='enhanced_check',
                name=s.name,
                target_asset_key=request.asset_key,
                check_kind=s.check_kind,
                description=s.description,
                severity=s.severity,
                max_age_seconds=s.max_age_seconds,
                min_row_count=s.min_row_count,
                max_row_count=s.max_row_count,
                row_count_z_score=s.row_count_z_score,
                column=s.target_column,
                max_null_ratio=s.max_null_ratio,
                min_value=s.min_value,
                accepted_values=s.accepted_values,
                # Uniqueness for enhanced-check uses null_ratio=0 shim
                # on the column when we don't have first-class uniqueness
                # in the enhanced form yet. But the add_monitor validator
                # accepts 'uniqueness' as a kind, so pass through.
            )
            made = await add_monitor(project_id, req)
            applied += 1
            drafts += made.draft
        except HTTPException as e:
            failed.append({"name": s.name, "error": _safe(str(e.detail))})
        except Exception as e:
            failed.append({"name": s.name, "error": _safe(str(e))})

    return ApplyCoverageResponse(applied=applied, failed=failed, drafts=drafts)


# ---- Bulk versions -- used by the Monitors "Coverage gaps" flow ------


class BulkCoverageSuggestRequest(BaseModel):
    asset_keys: list[str]


class BulkCoverageSuggestResponse(BaseModel):
    per_asset: list[AutoCoverageSuggestResponse]


@router.post('/{project_id}/assets/coverage-suggest-bulk', response_model=BulkCoverageSuggestResponse)
async def suggest_auto_coverage_bulk(project_id: str, request: BulkCoverageSuggestRequest):
    """Fan-out the single-asset suggestion endpoint across a batch.
    Used by the Monitors page "Coverage gaps" flow so the user can
    review a fleet-wide baseline without N sequential round-trips."""
    project = project_service.get_project(project_id)
    live = await _columns_of(project, request.asset_keys) if project and project.is_dagster_plus and request.asset_keys else None
    at_once = asyncio.Semaphore(6)

    async def one(k: str) -> AutoCoverageSuggestResponse | None:
        async with at_once:
            try:
                return await suggest_auto_coverage(project_id, {"asset_key": k, "saved_only": True, "columns": live.get(k, []) if live is not None else None})
            except HTTPException:
                return None  # nothing to say about this one; the rest still counts
    per_asset = [r for r in await asyncio.gather(*(one(k) for k in request.asset_keys or [])) if r]
    return BulkCoverageSuggestResponse(per_asset=per_asset)


class BulkApplyCoverageRequest(BaseModel):
    per_asset: list[ApplyCoverageRequest]


class BulkApplyCoverageResponse(BaseModel):
    applied: int
    failed: list[dict] = []
    drafts: int = 0


@router.post('/{project_id}/assets/coverage-apply-bulk', response_model=BulkApplyCoverageResponse)
async def apply_auto_coverage_bulk(project_id: str, request: BulkApplyCoverageRequest):
    """Apply per-asset selections for several assets in one call."""
    total_applied = drafts = 0
    all_failed: list[dict] = []
    for entry in (request.per_asset or []):
        try:
            r = await apply_auto_coverage(project_id, entry)
            total_applied += r.applied
            drafts += r.drafts
            for f in (r.failed or []):
                all_failed.append({**f, "asset_key": entry.asset_key})
        except HTTPException as e:
            all_failed.append({"name": "-", "asset_key": entry.asset_key, "error": _safe(str(e.detail))})
        except Exception as e:
            all_failed.append({"name": "-", "asset_key": entry.asset_key, "error": _safe(str(e))})
    return BulkApplyCoverageResponse(applied=total_applied, failed=all_failed, drafts=drafts)


@router.post('/{project_id}/monitors/{monitor_id:path}/ask', response_model=MonitorAskResponse)
async def ask_monitor(project_id: str, monitor_id: str, request: MonitorAskRequest):
    """Ask Claude about a specific monitor. We package up:
      • The monitor's config (kind, target, severity, description)
      • Recent run history (last 30 events)
      • Blast radius (downstream assets + exposures + other monitors)
    …then let the model answer the user's question in plain English.
    """
    from ..services.monitor_history import read_events

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)

    all_monitors = await list_monitors(project_id)
    target = next((m for m in all_monitors.monitors if m.id == monitor_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Monitor not found")

    # History — last 30 events, chronological
    events = read_events(root, monitor_id=monitor_id, limit=30)
    # Blast radius (may be empty for leaf assets)
    try:
        impact = await monitor_impact(project_id, monitor_id)
    except Exception:
        impact = None

    # Compose context for Claude. Keep it structured so it can reference
    # facts cleanly in its answer.
    context_lines = [
        f"MONITOR: {target.label}",
        f"kind: {target.kind}",
        f"check_kind: {target.check_kind}",
        f"target_asset_keys: {target.target_asset_keys}",
        f"severity: {target.severity}",
        f"last_status: {target.last_status}",
        f"description: {target.description}",
        "",
        "RECENT_RUNS (last 30, chronological):",
    ]
    for e in events[-30:]:
        line = f"  • {e.get('ts')} · {e.get('status')}"
        if e.get('value') is not None:
            line += f" · value={e.get('value')}"
        if e.get('expected_min') is not None or e.get('expected_max') is not None:
            line += f" · expected=[{e.get('expected_min')}, {e.get('expected_max')}]"
        if e.get('failures'):
            line += f" · {e.get('failures')} failed"
        if e.get('message'):
            line += f" · {e.get('message')[:120]}"
        context_lines.append(line)
    if impact:
        context_lines.append("")
        context_lines.append("BLAST_RADIUS (if this fails, these are affected):")
        context_lines.append(f"  downstream_assets: {impact.affected_assets[:20]}")
        if impact.affected_exposures:
            context_lines.append(f"  exposures: {[e.get('name') for e in impact.affected_exposures]}")
        if impact.affected_monitors:
            context_lines.append(f"  other_monitors_in_reach: {impact.affected_monitors[:10]}")

    system_prompt = (
        "You are a senior data reliability engineer helping a colleague understand "
        "a data-quality monitor inside Dagster. You have access to the monitor's "
        "config, recent run history, and blast radius. Answer their question in "
        "plain English, concisely (usually 3-6 sentences unless they ask for detail). "
        "Reference concrete facts from the context — status, values, timestamps, "
        "affected downstream assets — rather than being vague. If they ask 'why is "
        "this failing?' walk through the last failing run's evidence. If they ask "
        "'what's a healthy baseline?' cite the historical values you see. If you "
        "don't have enough data to answer, say so and suggest what to gather."
    )
    user_prompt = (
        f"CONTEXT:\n{chr(10).join(context_lines)}\n\n"
        f"QUESTION: {request.question}"
    )

    answer = await _call_claude(system_prompt, user_prompt, prior_turns=request.history)
    return MonitorAskResponse(
        answer=answer,
        used_context={
            "monitor_kind": target.kind,
            "run_count": len(events),
            "has_impact": bool(impact and impact.affected_assets),
        },
    )


class FleetAskRequest(BaseModel):
    """Ask Claude about the whole Monitors fleet. Powers the AI
    Assistant panel on the Monitors index — "which monitors are
    trending toward failure?", "what's underprotected?", etc."""
    question: str
    history: list[dict] = []


class FleetInsight(BaseModel):
    kind: str          # 'concern' | 'suggestion' | 'observation'
    title: str
    detail: str
    action: str | None = None    # optional actionable follow-up
    monitor_ids: list[str] = []  # related monitors, if any
    asset_keys: list[str] = []   # related assets, if any


class FleetInsightsResponse(BaseModel):
    insights: list[FleetInsight]
    summary: str  # one-paragraph fleet health summary


@router.get('/{project_id}/monitors/insights', response_model=FleetInsightsResponse)
async def monitor_fleet_insights(project_id: str):
    """Fleet-level AI-generated insights. Claude looks at all monitors
    + their statuses + assets without any monitors, and returns 3-6
    actionable observations. Cheap to compute even for large projects
    because we only send counts + samples, not full history per
    monitor."""
    import json as _json

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    all_monitors = await list_monitors(project_id)
    m_list = all_monitors.monitors
    stats = all_monitors.stats

    # Which assets have NO monitors? Compare against every asset in graph.
    watched: set[str] = set()
    for m in m_list:
        for t in m.target_asset_keys:
            watched.add(t)
    all_assets = [n.data.get('asset_key') for n in project.graph.nodes if n.node_kind == 'asset']
    all_assets = [a for a in all_assets if a]
    unwatched = [a for a in all_assets if a not in watched]

    failing = [m for m in m_list if (m.last_status or '').lower() in ('fail', 'error', 'runtime error')]
    never_run = [m for m in m_list if not m.last_status]

    # Compose a concise fleet snapshot for Claude.
    snapshot_lines = [
        f"FLEET_SUMMARY:",
        f"  total: {stats.get('total', 0)}",
        f"  passing: {stats.get('passing', 0)}",
        f"  failing: {stats.get('failing', 0)}",
        f"  warn: {stats.get('warn', 0)}",
        f"  never_run: {stats.get('never_run', 0)}",
        f"  by_kind: dbt={stats.get('dbt_tests', 0)}, native={stats.get('asset_checks', 0)}, enhanced={stats.get('enhanced_checks', 0)}",
        "",
        f"FAILING_NOW ({len(failing)}):",
    ]
    for m in failing[:15]:
        snapshot_lines.append(f"  • {m.label} on {m.target_asset_keys} — {m.last_status}")
    if len(failing) > 15:
        snapshot_lines.append(f"  … +{len(failing) - 15} more")
    snapshot_lines.append("")
    snapshot_lines.append(f"UNWATCHED_ASSETS ({len(unwatched)}):")
    for a in unwatched[:20]:
        snapshot_lines.append(f"  • {a}")
    if len(unwatched) > 20:
        snapshot_lines.append(f"  … +{len(unwatched) - 20} more")
    snapshot_lines.append("")
    snapshot_lines.append(f"NEVER_RUN_MONITORS ({len(never_run)}):")
    for m in never_run[:10]:
        snapshot_lines.append(f"  • {m.label} on {m.target_asset_keys}")

    system_prompt = (
        "You are a senior data reliability engineer reviewing a Dagster project's "
        "monitor fleet. You look at aggregate health + specific failing checks + "
        "assets with no coverage, and surface 3-6 concrete insights. Each insight "
        "should be actionable — 'X is failing, likely because Y, try Z' rather "
        "than 'consider improving reliability'.\n\n"
        "Return STRICT JSON (no prose, no code fences):\n"
        '{"summary": "<one-paragraph fleet health>", "insights": [{'
        '"kind": "concern|suggestion|observation", '
        '"title": "<short>", "detail": "<1-2 sentences>", '
        '"action": "<concrete next step or null>", '
        '"monitor_ids": [...], "asset_keys": [...]}]}\n\n'
        "Rules:\n"
        "- Prioritize actionable concerns over generic observations.\n"
        "- Mention specific monitor / asset names in title + detail.\n"
        "- Use monitor_ids and asset_keys to reference concrete items so the UI can link.\n"
        "- Cap at 6 insights — pick the highest-signal ones.\n"
    )
    user_prompt = (
        f"{chr(10).join(snapshot_lines)}\n\n"
        f"Analyze this fleet and return STRICT JSON matching the schema. If everything looks healthy, say so briefly (still return valid JSON)."
    )

    try:
        text = await _advice_text(system_prompt, user_prompt)
    except HTTPException as e:
        if e.status_code == 400 and 'API key' in str(e.detail):
            # Return a graceful empty response when no key — UI hides the panel.
            return FleetInsightsResponse(insights=[], summary='')
        raise

    stripped = text.strip()
    if stripped.startswith("```"):
        stripped = stripped.split("```", 2)[1]
        if stripped.startswith("json"):
            stripped = stripped[len("json"):]
        stripped = stripped.strip("` \n")
    try:
        parsed = _json.loads(stripped)
    except Exception:
        parsed = {"summary": text[:280], "insights": []}

    insights: list[FleetInsight] = []
    for r in (parsed.get("insights") or [])[:6]:
        try:
            insights.append(FleetInsight(
                kind=str(r.get("kind") or "observation"),
                title=str(r.get("title") or ""),
                detail=str(r.get("detail") or ""),
                action=r.get("action"),
                monitor_ids=list(r.get("monitor_ids") or []),
                asset_keys=list(r.get("asset_keys") or []),
            ))
        except Exception:
            continue
    return FleetInsightsResponse(
        insights=insights,
        summary=str(parsed.get("summary") or ''),
    )


@router.post('/{project_id}/monitors/ask-fleet', response_model=MonitorAskResponse)
async def ask_monitor_fleet(project_id: str, request: FleetAskRequest):
    """Fleet-level Q&A. Answers questions like 'what's underprotected?'
    or 'which monitors are trending badly?' using the full monitor
    list + stats as context."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    all_monitors = await list_monitors(project_id)
    stats = all_monitors.stats

    # Compact fleet dump — same shape as insights but shorter.
    lines = [
        f"FLEET: total={stats.get('total', 0)} passing={stats.get('passing', 0)} "
        f"failing={stats.get('failing', 0)} warn={stats.get('warn', 0)} "
        f"never_run={stats.get('never_run', 0)}",
        "",
        "MONITORS:",
    ]
    for m in all_monitors.monitors[:80]:
        lines.append(
            f"  • [{m.kind}] {m.label} on {m.target_asset_keys} → {m.last_status}"
        )
    if len(all_monitors.monitors) > 80:
        lines.append(f"  … +{len(all_monitors.monitors) - 80} more")

    system_prompt = (
        "You are a senior data reliability engineer helping a colleague understand "
        "a Dagster project's monitor fleet. Answer their question concisely (3-8 "
        "sentences), referencing concrete monitor names + asset keys from the "
        "context. If they ask a question you can't answer from the fleet snapshot, "
        "say what you'd need to gather."
    )
    user_prompt = f"CONTEXT:\n{chr(10).join(lines)}\n\nQUESTION: {request.question}"
    answer = await _call_llm(system_prompt, user_prompt, prior_turns=request.history)
    return MonitorAskResponse(answer=answer, used_context={"monitor_count": len(all_monitors.monitors)})


# ---------------------------------------------------------------------------
# Cross-page AI Assistants — reuses the shared insights response shape
# so the frontend can render every page's assistant with one component.
# Each endpoint gathers surface-specific context and hands it to the
# same _call_llm helper. Graceful degradation (empty response) when
# no LLM key is configured so the UI hides the panel.
# ---------------------------------------------------------------------------

class PageInsight(BaseModel):
    kind: str                 # 'concern' | 'suggestion' | 'observation'
    title: str
    detail: str
    action: str | None = None
    refs: list[str] = []      # entity references — model names, asset keys, etc.


class PageInsightsResponse(BaseModel):
    summary: str
    insights: list[PageInsight]


class PageAskRequest(BaseModel):
    question: str
    history: list[dict] = []


class PageAskResponse(BaseModel):
    answer: str
    # Names of any Dagster+ MCP tools the assistant called live while
    # answering (e.g. ["list_runs", "get_asset"]) -- empty for local
    # projects, or when the answer came entirely from page context.
    tools_used: list[str] = []


# The same facts get the same advice, however often a page is opened and from how many tabs: one question to the AI for all of
# them. When something in the project changes, so do the facts, and it is asked again.
_ADVICE_SECONDS = 3600
_advice: dict[str, tuple[float, str]] = {}
_advice_asked: dict[str, "asyncio.Future[str]"] = {}


async def _advice_text(system_prompt: str, prompt: str) -> str:
    import hashlib
    import time as _time
    key = hashlib.sha256(f"{system_prompt}\0{prompt}".encode("utf-8", "replace")).hexdigest()
    now = _time.time()
    for old in [k for k, (at, _) in _advice.items() if now - at > _ADVICE_SECONDS]:
        _advice.pop(old, None)
    if key in _advice:
        return _advice[key][1]
    asked = _advice_asked.get(key)
    if asked is None:
        asked = _advice_asked[key] = asyncio.ensure_future(_call_llm(system_prompt, prompt))
        asked.add_done_callback(lambda _: _advice_asked.pop(key, None))
    text = await asyncio.shield(asked)
    _advice[key] = (_time.time(), text)
    return text


async def _run_insights(system_prompt: str, context_lines: list[str], intro: str) -> PageInsightsResponse:
    """Shared insights runner — sends context + a JSON contract prompt
    to the LLM and parses the result. Returns an empty response when
    no LLM key is configured so the UI hides the panel."""
    import json as _json
    prompt = (
        f"{intro}\n\n"
        f"CONTEXT:\n{chr(10).join(context_lines)}\n\n"
        "Return STRICT JSON (no prose, no code fences):\n"
        '{"summary": "<one-paragraph>", "insights": [{"kind": "concern|suggestion|observation", '
        '"title": "<short>", "detail": "<1-2 sentences>", "action": "<next step or null>", '
        '"refs": [<entity refs>]}]}\n'
        "Cap at 6 insights."
    )
    try:
        text = await _advice_text(system_prompt, prompt)
    except HTTPException as e:
        if e.status_code == 400 and 'API key' in str(e.detail):
            return PageInsightsResponse(insights=[], summary='')
        raise

    stripped = text.strip()
    if stripped.startswith("```"):
        stripped = stripped.split("```", 2)[1]
        if stripped.startswith("json"):
            stripped = stripped[len("json"):]
        stripped = stripped.strip("` \n")
    try:
        parsed = _json.loads(stripped)
    except Exception:
        parsed = {"summary": text[:280], "insights": []}
    ins: list[PageInsight] = []
    for r in (parsed.get("insights") or [])[:6]:
        try:
            ins.append(PageInsight(
                kind=str(r.get("kind") or "observation"),
                title=str(r.get("title") or ""),
                detail=str(r.get("detail") or ""),
                action=r.get("action"),
                refs=list(r.get("refs") or []),
            ))
        except Exception:
            continue
    return PageInsightsResponse(summary=str(parsed.get("summary") or ''), insights=ins)


# ---- dbt page ---------------------------------------------------------

@router.get('/{project_id}/dbt/insights', response_model=PageInsightsResponse)
async def dbt_page_insights(project_id: str):
    """AI-generated insights for the dbt project — coverage gaps
    (models without tests / docs), failing tests, expensive models."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    r = await list_dbt_models(project_id, dbt_relative_path=None)
    if not r.dbt_project_relative_path:
        return PageInsightsResponse(insights=[], summary='No dbt project detected.')
    stats = r.stats
    undocumented = [m.name for m in r.models if not m.description]
    untested = [m.name for m in r.models if not m.tests]
    failing = [m.name for m in r.models if (m.last_run_status or '').lower() in ('error', 'fail', 'runtime error')]

    lines = [
        f"DBT_PROJECT: {r.project_name}",
        f"STATS: total={stats.get('total', 0)} documented={stats.get('with_docs', 0)} "
        f"with_tests={stats.get('with_tests', 0)} run_success={stats.get('run_success', 0)} "
        f"run_failure={stats.get('run_failure', 0)}",
        "",
        f"UNTESTED_MODELS ({len(untested)}):",
        *[f"  • {n}" for n in untested[:20]],
        "",
        f"UNDOCUMENTED_MODELS ({len(undocumented)}):",
        *[f"  • {n}" for n in undocumented[:20]],
        "",
        f"FAILING_LAST_RUN ({len(failing)}):",
        *[f"  • {n}" for n in failing[:20]],
        "",
        "MODEL_SAMPLE:",
        *[
            f"  • {m.name} · {m.materialization} · {len(m.columns)} cols · {len(m.tests)} tests · last_run={m.last_run_status}"
            for m in r.models[:15]
        ],
    ]
    return await _run_insights(
        system_prompt=(
            "You are a senior data engineer reviewing a dbt project. Surface "
            "actionable concerns: untested critical models, missing docs, "
            "failing tests, expensive models. Reference specific model names. "
            "Prioritize impact — a staging model with no tests matters less than "
            "a marts model with no tests."
        ),
        context_lines=lines,
        intro="Analyze this dbt project.",
    )


@router.post('/{project_id}/dbt/ask', response_model=PageAskResponse)
async def dbt_page_ask(project_id: str, request: PageAskRequest):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    r = await list_dbt_models(project_id, dbt_relative_path=None)
    lines = [
        f"DBT_PROJECT: {r.project_name}",
        f"MODELS ({len(r.models)}):",
    ]
    for m in r.models[:60]:
        lines.append(f"  • {m.name} · {m.materialization} · {len(m.columns)}col · {len(m.tests)}tests · last_run={m.last_run_status}")
    if len(r.models) > 60:
        lines.append(f"  … +{len(r.models) - 60} more")

    sys = (
        "You are a senior data engineer answering questions about a dbt project. "
        "Reference specific model names + counts from the context. Concise "
        "answers (3-8 sentences)."
        + (
            " You also have live tools against this org's Dagster+ deployment -- "
            "use them (e.g. list_runs, get_run_logs, get_asset) when the question "
            "needs current state or a specific failure reason the static context "
            "below doesn't cover, rather than guessing."
            if getattr(project, "is_dagster_plus", False) else ""
        )
    )
    answer, tools_used = await _call_llm_with_mcp(
        sys, f"CONTEXT:\n{chr(10).join(lines)}\n\nQUESTION: {request.question}", project, prior_turns=request.history,
    )
    return PageAskResponse(answer=answer, tools_used=tools_used)


# ---- Ingestions page --------------------------------------------------

@router.get('/{project_id}/ingestions/insights', response_model=PageInsightsResponse)
async def ingestions_page_insights(project_id: str):
    """AI insights on the ingestion fleet — reads the ingestion event
    log to spot failures, stale sources, missing schedules."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if getattr(project, "is_dagster_plus", False):
        from .assets import _cloud_ingestion_events, _cloud_ingestion_keys
        events = await _cloud_ingestion_events(project, 3000, _cloud_ingestion_keys(project))
    else:
        from ..services.ingestion_history import read_events
        root = project_service._get_project_dir(project)
        events = read_events(root, limit=500)

    # Aggregate: per-asset success/failure counts + most recent status
    per_asset: dict[str, dict] = {}
    for e in events:
        ak = e.get('asset_key') or ''
        if not ak: continue
        entry = per_asset.setdefault(ak, {'successes': 0, 'failures': 0, 'last_ts': None, 'last_status': None})
        s = (e.get('status') or '').lower()
        if s == 'success': entry['successes'] += 1
        elif s == 'failure': entry['failures'] += 1
        ts = e.get('ts')
        if ts and (entry['last_ts'] is None or ts > entry['last_ts']):
            entry['last_ts'] = ts
            entry['last_status'] = s

    lines = [
        f"INGESTIONS_EVENT_LOG: {len(events)} recorded events across {len(per_asset)} assets",
        "",
        "PER_ASSET_HEALTH:",
    ]
    for ak, e in list(per_asset.items())[:30]:
        rate = e['failures'] / (e['successes'] + e['failures']) if (e['successes'] + e['failures']) else 0
        lines.append(f"  • {ak} · {e['successes']} succ / {e['failures']} fail (rate {rate:.0%}) · last={e['last_status']} @ {e['last_ts']}")

    return await _run_insights(
        system_prompt=(
            "You are a data platform SRE reviewing an ingestion fleet. Surface "
            "concerns: assets with high failure rates, ingestions that haven't "
            "run recently, missing schedules. Prioritize actionable, specific "
            "insights over generic advice. Reference asset keys."
        ),
        context_lines=lines,
        intro="Analyze this ingestion event log.",
    )


@router.post('/{project_id}/ingestions/ask', response_model=PageAskResponse)
async def ingestions_page_ask(project_id: str, request: PageAskRequest):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    # Cloud has no local ingestion-history JSONL to read (no project
    # directory at all for a pure connection) -- this used to silently
    # answer from zero context. Reuse the same real-materialization-history
    # source the Ingestions tab itself now uses.
    if getattr(project, "is_dagster_plus", False):
        from .assets import _cloud_ingestion_events, _cloud_ingestion_keys
        events = await _cloud_ingestion_events(project, 3000, _cloud_ingestion_keys(project))
    else:
        from ..services.ingestion_history import read_events
        root = project_service._get_project_dir(project)
        events = read_events(root, limit=500)
    lines = [f"INGESTIONS_EVENTS ({len(events)}):"]
    for e in events[-60:]:
        lines.append(f"  • {e.get('ts')} · {e.get('type')} · {e.get('asset_key')} · {e.get('status')}"
                     f"{' · ' + str(e.get('rows')) + ' rows' if e.get('rows') else ''}"
                     f"{' · ' + str(e.get('duration_ms')) + 'ms' if e.get('duration_ms') else ''}")
    sys = (
        "You are a data platform SRE answering questions about ingestion health. "
        "Reference specific asset keys + timestamps. Concise answers."
        + (
            " You also have live tools against this org's Dagster+ deployment -- "
            "use them (e.g. list_runs, get_run_logs, get_asset) when the question "
            "needs current run state or a specific failure reason the event log "
            "below doesn't cover."
            if getattr(project, "is_dagster_plus", False) else ""
        )
    )
    answer, tools_used = await _call_llm_with_mcp(
        sys, f"CONTEXT:\n{chr(10).join(lines)}\n\nQUESTION: {request.question}", project, prior_turns=request.history,
    )
    return PageAskResponse(answer=answer, tools_used=tools_used)


# ---- Automation page --------------------------------------------------

# ---- Activate page ----------------------------------------------------

async def _activation_lines(project) -> list[str]:
    """The steps that send data out and how their runs went. Never their settings: those can hold account details."""
    from .templates_registry import get_manifest
    kinds = {(c.component_type or "").split(".")[-1]: c.name for c in (await get_manifest()).components if (c.category or "").lower() == "reverse_etl"}
    sends = [c for c in project.components if (c.component_type or "").split(".")[-1] in kinds]
    if not sends:
        return []
    if getattr(project, "is_dagster_plus", False):
        from .assets import _cloud_ingestion_events
        events = await _cloud_ingestion_events(project, 500, [(c.attributes or {}).get("asset_name") or c.id for c in sends])
    else:
        from ..services.ingestion_history import read_events
        events = read_events(project_service._get_project_dir(project), limit=500)
    lines = []
    for c in sends:
        what = kinds.get(c.component_type.split(".")[-1])
        if not what:
            continue
        settings = c.attributes or {}
        key = settings.get("asset_name") or c.id
        runs = [e for e in events if e.get("asset_key") == key and e.get("type") == "materialize"]
        source = settings.get("upstream_asset_key") or settings.get("source_asset") or "unknown"
        last = f"last={runs[-1].get('status')} @ {runs[-1].get('ts')} rows={runs[-1].get('rows')}" if runs else "never run"
        missing = [k for k, v in settings.items() if isinstance(v, str) and v.startswith("TODO")]
        lines.append(f"  • {key} · {what} · sends={source} · {sum(e.get('status') == 'failure' for e in runs)} failed of {len(runs)} runs · {last}"
                     + (f" · not filled in: {', '.join(missing)}" if missing else ""))
    return lines


@router.get('/{project_id}/activate/insights', response_model=PageInsightsResponse)
async def activate_page_insights(project_id: str):
    """AI insights on the steps that send data out to other tools."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    lines = await _activation_lines(project)
    if not lines:
        return PageInsightsResponse(insights=[], summary="Nothing in this project sends data out to another tool yet.")
    return await _run_insights(
        system_prompt=(
            "You review the steps of a data project that send finished data out to other tools, like a CRM. Surface concerns: "
            "steps that fail, never ran, haven't run recently or aren't filled in. Be specific and actionable, in plain words. "
            "Reference asset keys."
        ),
        context_lines=[f"SENDS_DATA_OUT ({len(lines)}):", *lines[:40]],
        intro="Analyze these steps.",
    )


@router.post('/{project_id}/activate/ask', response_model=PageAskResponse)
async def activate_page_ask(project_id: str, request: PageAskRequest):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    lines = await _activation_lines(project)
    assets = [str(n.data.get("asset_key")) for n in project.graph.nodes if n.node_kind == "asset" and n.data.get("asset_key")]
    answer, tools_used = await _call_llm_with_mcp(
        "You answer questions about the steps of a data project that send finished data out to other tools, like a CRM, and what else could "
        "be sent. Use the context only. Plain words, short answers. Reference asset keys.",
        "CONTEXT:\n" + "\n".join([f"SENDS_DATA_OUT ({len(lines)}):", *lines[:60], f"ALL_ASSETS ({len(assets)}):", *(f"  • {a}" for a in assets[:80])])
        + f"\n\nQUESTION: {request.question}", project, prior_turns=request.history,
    )
    return PageAskResponse(answer=answer, tools_used=tools_used)


async def _automation_facts(project) -> list[str]:
    from ..services import automations
    if not project.is_dagster_plus:
        return automations.facts(project)
    try:
        return await automations.live_facts(project)
    except automations.Unavailable as e:
        raise HTTPException(status_code=503, detail=str(e)) from None


@router.get('/{project_id}/automation/insights', response_model=PageInsightsResponse)
async def automation_page_insights(project_id: str):
    """AI insights on automation coverage — schedules + sensors +
    automation conditions in the project graph."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    lines = await _automation_facts(project)

    return await _run_insights(
        system_prompt=(
            "You are a Dagster automation expert reviewing schedules, sensors, "
            "and automation conditions across a project. Surface concerns: "
            "critical assets without automation, redundant schedules, gaps "
            "in coverage. Reference asset keys."
        ),
        context_lines=lines,
        intro="Analyze automation coverage.",
    )


@router.post('/{project_id}/automation/ask', response_model=PageAskResponse)
async def automation_page_ask(project_id: str, request: PageAskRequest):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    lines = await _automation_facts(project)
    sys = (
        "You are a Dagster automation expert answering questions about a "
        "project's schedules / sensors / automation conditions. Reference "
        "asset keys. Concise answers. Say times in words, such as 'weekdays at 8:00 AM', not as cron."
    )
    answer = await _call_llm(sys, f"CONTEXT:\n{chr(10).join(lines)}\n\nQUESTION: {request.question}", prior_turns=request.history)
    return PageAskResponse(answer=answer)


# ---- Pipelines page --------------------------------------------------

@router.get('/{project_id}/pipelines/insights', response_model=PageInsightsResponse)
async def pipelines_page_insights(project_id: str):
    """AI insights on the pipeline graph — component composition,
    orphaned components, missing dependencies."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    kind_counts: dict[str, int] = {}
    orphans: list[str] = []
    for n in project.graph.nodes:
        ct = n.data.get('component_type', '') or ''
        short = ct.rsplit('.', 1)[-1] if ct else 'unknown'
        kind_counts[short] = kind_counts.get(short, 0) + 1
        if n.node_kind == 'asset':
            # Orphan = no incoming edges, and not a source/seed by convention
            has_in = any(e.target == n.id for e in project.graph.edges)
            has_out = any(e.source == n.id for e in project.graph.edges)
            if not has_in and not has_out:
                orphans.append(n.data.get('asset_key') or n.id)

    lines = [
        f"PIPELINE_SHAPE: {len(project.graph.nodes)} nodes, {len(project.graph.edges)} edges",
        "",
        "COMPONENT_MIX:",
        *[f"  • {k}: {v}" for k, v in sorted(kind_counts.items(), key=lambda x: -x[1])[:15]],
        "",
        f"ORPHAN_ASSETS ({len(orphans)}):",
        *[f"  • {a}" for a in orphans[:20]],
    ]
    return await _run_insights(
        system_prompt=(
            "You are a Dagster pipeline architect reviewing the shape of a "
            "project's asset graph. Surface concerns: unreferenced assets, "
            "opportunities to consolidate, missing lineage. Reference "
            "component names + asset keys."
        ),
        context_lines=lines,
        intro="Analyze this pipeline graph.",
    )


@router.post('/{project_id}/pipelines/ask', response_model=PageAskResponse)
async def pipelines_page_ask(project_id: str, request: PageAskRequest):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    lines = [
        f"NODES: {len(project.graph.nodes)}",
        f"EDGES: {len(project.graph.edges)}",
        "",
        "SAMPLE:",
    ]
    for n in project.graph.nodes[:60]:
        ak = n.data.get('asset_key') or n.id
        ct = (n.data.get('component_type', '') or '').rsplit('.', 1)[-1]
        lines.append(f"  • {ak} ({ct})")
    sys = (
        "You are a Dagster pipeline architect answering questions about a "
        "project's asset graph. Reference component types + asset keys. "
        "Concise answers."
    )
    answer = await _call_llm(sys, f"CONTEXT:\n{chr(10).join(lines)}\n\nQUESTION: {request.question}", prior_turns=request.history)
    return PageAskResponse(answer=answer)


class GenerateMonitorsRequest(BaseModel):
    asset_key: str
    # Optional hints: number of proposals + focus area
    max_proposals: int = 5
    focus: str | None = None  # e.g. "freshness", "volume", "value quality"


class GeneratedMonitor(BaseModel):
    """A Claude-proposed monitor that can be fed straight into
    POST /monitors after review. Users see these in a modal and pick
    which ones to create."""
    name: str
    check_kind: str
    implementation: str = "enhanced_check"
    column: str | None = None
    severity: str = "error"
    description: str
    reasoning: str                # why Claude proposed this
    params: dict = {}
    schedule_cron: str | None = None
    run_on_materialization: bool = True


class GenerateMonitorsResponse(BaseModel):
    asset_key: str
    proposals: list[GeneratedMonitor]


@router.post('/{project_id}/monitors/generate', response_model=GenerateMonitorsResponse)
async def generate_monitors(project_id: str, request: GenerateMonitorsRequest):
    """Ask Claude to propose a starter pack of enhanced-check monitors
    for the given asset. We send the asset's inferred metadata (schema
    hints from the graph, column list from dbt catalog when
    available) so Claude can suggest column-specific checks.

    Returns strict JSON that maps 1:1 onto AddMonitorRequest shapes so
    the frontend can hand each accepted proposal to POST /monitors."""
    import json as _json

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)

    # Find the asset in the graph — pull its description + columns.
    asset_node = None
    for n in project.graph.nodes:
        if n.node_kind == 'asset' and n.data.get('asset_key') == request.asset_key:
            asset_node = n
            break
    columns: list[str] = []
    description = ''
    if asset_node:
        description = asset_node.data.get('description') or ''
        columns = list(asset_node.data.get('io_output_columns') or [])

    # For dbt-backed assets, pull columns from the dbt catalog too.
    for dbt_proj in _find_dbt_projects(root):
        dbt_root = dbt_outside.folder_to_read(root, dbt_proj.relative_path)
        manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
        catalog = _load_dbt_artifact(dbt_root / 'target' / 'catalog.json')
        # Try to match by name suffix
        target_name = request.asset_key.rsplit('/', 1)[-1]
        for uid, node in (manifest.get('nodes') or {}).items():
            if node.get('name') != target_name:
                continue
            cols = list((node.get('columns') or {}).keys())
            cat_cols = list(((catalog.get('nodes') or {}).get(uid) or {}).get('columns') or {}).__iter__()
            cols = list({*cols, *cat_cols})
            if cols:
                columns = cols
            if not description:
                description = node.get('description') or ''
            break

    system_prompt = (
        "You are a senior data reliability engineer configuring monitors on an "
        "asset in Dagster. You propose a starter pack of data-quality checks "
        "using the community EnhancedAssetCheck component. Available check "
        "kinds include: freshness, row_count, null_ratio, uniqueness, not_null, "
        "accepted_values, accepted_range, distribution_drift, anomaly_detection, "
        "mean_shift, quantile_check, regex_match, schema_change, "
        "referential_integrity, duplicate_count, zero_count, sum_check, "
        "min_max_check.\n\n"
        "Return STRICT JSON with this shape (no prose, no code fences):\n"
        '{"proposals": [{"name": "<snake_case>", "check_kind": "<kind>", '
        '"column": "<col or null>", "severity": "error"|"warn", '
        '"description": "<short>", "reasoning": "<why>", "params": {...}, '
        '"schedule_cron": "<cron or null>"}]}\n\n'
        "Rules:\n"
        "- Propose 3-6 monitors, prioritized by likely impact.\n"
        "- Use conservative defaults (freshness: 24h if unclear).\n"
        "- Prefer specific columns over generic ones when column list is provided.\n"
        "- Prefer freshness / row_count / null_ratio for early-stage projects.\n"
        "- Anomaly-detection kinds should pick a reasonable window (14–30 runs).\n"
        "- Populate `params` with the shape each kind expects — see hints below.\n"
        "- reasoning must be one sentence explaining why this check for THIS asset.\n"
        "- name should describe the check (e.g. `no_null_customer_ids`).\n"
    )
    param_hints = (
        "Param shapes by kind:\n"
        "- freshness: {max_age_seconds: int}\n"
        "- row_count: {min_row_count?: int, max_row_count?: int, z_score_threshold?: float}\n"
        "- null_ratio: {column: str, max_null_ratio: float}\n"
        "- uniqueness: {column: str}\n"
        "- not_null: {column: str}\n"
        "- accepted_values: {column: str, values: [str]}\n"
        "- accepted_range: {column: str, min_value?: number, max_value?: number}\n"
        "- distribution_drift: {column: str, method: 'ks'|'psi', p_threshold: float, baseline_window: int}\n"
        "- anomaly_detection: {metric: str, method: 'zscore'|'iqr', threshold: float, window: int}\n"
        "- referential_integrity: {column: str, to_asset: str, to_column: str}\n"
        "- schema_change: {fail_on: [str]}\n"
        "- duplicate_count: {columns: [str], max_duplicates: int}\n"
        "- zero_count: {column: str, max_zeros: int}\n"
        "- min_max_check: {column: str, min_of_min?: number, max_of_max?: number}\n"
    )

    user_prompt = (
        f"ASSET: {request.asset_key}\n"
        f"DESCRIPTION: {description or 'None'}\n"
        f"COLUMNS ({len(columns)}): {', '.join(columns) if columns else 'unknown — dbt docs generate would populate this'}\n"
        f"{('FOCUS: ' + request.focus) if request.focus else ''}\n\n"
        f"{param_hints}\n\n"
        f"Propose up to {request.max_proposals} monitors. STRICT JSON only."
    )

    text = await _call_claude(system_prompt, user_prompt)

    # Strip markdown fences if Claude wraps despite instructions.
    stripped = text.strip()
    if stripped.startswith("```"):
        stripped = stripped.split("```", 2)[1]
        if stripped.startswith("json"):
            stripped = stripped[len("json"):]
        stripped = stripped.strip("` \n")
    try:
        parsed = _json.loads(stripped)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Claude returned non-JSON: {e}. Raw: {text[:400]}")

    proposals_raw = parsed.get("proposals") or []
    proposals: list[GeneratedMonitor] = []
    for r in proposals_raw[: request.max_proposals]:
        try:
            proposals.append(GeneratedMonitor(
                name=str(r.get("name") or "unnamed_check"),
                check_kind=str(r.get("check_kind") or "custom"),
                column=r.get("column"),
                severity=str(r.get("severity") or "error").lower(),
                description=str(r.get("description") or ""),
                reasoning=str(r.get("reasoning") or ""),
                params=dict(r.get("params") or {}),
                schedule_cron=r.get("schedule_cron"),
            ))
        except Exception:
            continue

    return GenerateMonitorsResponse(asset_key=request.asset_key, proposals=proposals)


class CoverageRecommendation(BaseModel):
    asset_key: str
    label: str | None = None
    current_monitor_count: int
    downstream_count: int          # assets that depend on this one
    upstream_count: int
    has_freshness_check: bool
    has_row_count_check: bool
    has_null_check: bool
    score: float                    # higher = more urgent to monitor
    reasons: list[str]              # user-visible explanations for the rank


class CoverageRecommendationsResponse(BaseModel):
    recommendations: list[CoverageRecommendation]
    total_assets: int
    unmonitored_asset_count: int


@router.get('/{project_id}/monitors/coverage-recommendations', response_model=CoverageRecommendationsResponse)
async def coverage_recommendations(project_id: str, limit: int = 10):
    """Rank the project's assets by "how much they need a monitor".

    Cheap-to-compute heuristic (no LLM call — this is the *pre-*step
    before "Generate with AI"). For each asset we combine:
      • Zero monitors → strong signal
      • Downstream fan-out — an asset with many downstream deps is a
        higher blast radius when it breaks
      • Absence of specific check families (freshness / row-count /
        null) — a monitored asset without a freshness check still has
        a gap
      • Upstream depth — root sources are especially worth guarding

    Returns top `limit` assets with the reasons rendered as short
    explanatory bullets the UI can show below each candidate."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Load current monitor list to compute coverage per asset.
    try:
        monitors_resp = await list_monitors(project_id)   # reuse existing endpoint
        monitors = monitors_resp.monitors
    except Exception:
        monitors = []

    per_asset_monitors: dict[str, list] = {}
    for m in monitors:
        for k in m.target_asset_keys or []:
            per_asset_monitors.setdefault(k, []).append(m)

    # Build a downstream count per asset from the project graph edges.
    downstream: dict[str, int] = {}
    upstream: dict[str, int] = {}
    id_to_key: dict[str, str] = {}
    for n in project.graph.nodes:
        if n.node_kind == 'asset':
            k = n.data.get('asset_key') or n.data.get('label') or n.id
            id_to_key[n.id] = k
    for e in project.graph.edges or []:
        src = id_to_key.get(e.source)
        tgt = id_to_key.get(e.target)
        if src and tgt:
            downstream[src] = downstream.get(src, 0) + 1
            upstream[tgt] = upstream.get(tgt, 0) + 1

    def _has_check(mlist: list, needles: tuple[str, ...]) -> bool:
        for m in mlist:
            hay = f"{getattr(m, 'check_kind', '') or ''} {getattr(m, 'label', '') or ''}".lower()
            if any(needle in hay for needle in needles):
                return True
        return False

    recs: list[CoverageRecommendation] = []
    total_assets = 0
    unmonitored = 0
    for n in project.graph.nodes:
        if n.node_kind != 'asset':
            continue
        total_assets += 1
        key = n.data.get('asset_key') or n.data.get('label') or n.id
        mlist = per_asset_monitors.get(key, [])
        current = len(mlist)
        if current == 0:
            unmonitored += 1
        down = downstream.get(key, 0)
        up = upstream.get(key, 0)
        has_fresh = _has_check(mlist, ('fresh', 'stale', 'lag'))
        has_row = _has_check(mlist, ('row_count', 'rowcount', 'volume', 'nonempty'))
        has_null = _has_check(mlist, ('null', 'missing'))

        # Score composition — tuned by hand for demo readability:
        #   +50 if unmonitored, +5 per downstream, +3 for missing
        #   freshness on a table with any downstream, +2 for missing
        #   row-count, +1 for missing null-check.
        score = 0.0
        reasons: list[str] = []
        if current == 0:
            score += 50
            reasons.append("no monitors yet")
        else:
            reasons.append(f"{current} monitor{'s' if current != 1 else ''} today")
        if down > 0:
            score += down * 5
            reasons.append(f"{down} downstream asset{'s' if down != 1 else ''} depend on it")
        if up == 0 and down > 0:
            score += 10
            reasons.append("root source (no upstream) — data quality issues cascade")
        if not has_fresh and down > 0:
            score += 3
            reasons.append("missing freshness check")
        if not has_row:
            score += 2
            reasons.append("missing row-count / volume check")
        if not has_null:
            score += 1
            reasons.append("missing null-rate check")

        recs.append(CoverageRecommendation(
            asset_key=key,
            label=n.data.get('label'),
            current_monitor_count=current,
            downstream_count=down,
            upstream_count=up,
            has_freshness_check=has_fresh,
            has_row_count_check=has_row,
            has_null_check=has_null,
            score=score,
            reasons=reasons,
        ))

    recs.sort(key=lambda r: -r.score)
    return CoverageRecommendationsResponse(
        recommendations=recs[:limit],
        total_assets=total_assets,
        unmonitored_asset_count=unmonitored,
    )


class DeleteMonitorRequest(BaseModel):
    """Delete a monitor. Behavior depends on the monitor's kind:
      • enhanced_check → deletes the src/<project>/defs/monitors/<name>/
        directory (the component instance we created)
      • dbt_test → delegates to delete_dbt_test
      • asset_check → not supported in v1 (native @asset_check code
        would need to be edited/deleted from user's Python; we punt)
    """
    kind: str                              # 'enhanced_check' | 'dbt_test' | 'asset_check'
    monitor_id: str                        # for dbt_test → the test unique_id; for enhanced → the name
    dbt_relative_path: str | None = None   # for dbt_test only


class DeleteMonitorResponse(BaseModel):
    success: bool
    detail: str | None = None


@router.post('/{project_id}/monitors/delete', response_model=DeleteMonitorResponse, dependencies=[Depends(local_only)])
async def delete_monitor(project_id: str, request: DeleteMonitorRequest):
    """Remove a monitor. Routes to the right file writer based on kind."""
    import shutil as _shutil
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)

    if request.kind == 'dbt_test':
        if not request.dbt_relative_path:
            raise HTTPException(status_code=400, detail="dbt_relative_path required for dbt_test delete.")
        r = await delete_dbt_test(project_id, DeleteDbtTestRequest(
            dbt_relative_path=request.dbt_relative_path,
            test_unique_id=request.monitor_id,
        ))
        return DeleteMonitorResponse(success=r.success, detail=r.detail)

    if request.kind in ('enhanced_check', 'asset_check'):
        from ..services import watch
        asset, _, check = request.monitor_id.replace('::', ':').rpartition(':')
        if asset and watch.table_of(project, asset):
            from .watch import remove
            await remove(project_id, asset, check)
            return DeleteMonitorResponse(success=True, detail="Removed from this table's checks.")

    if request.kind == 'enhanced_check':
        # The monitor_id shape for enhanced checks we wrote is the
        # check's `name` (that we set on creation). The defs dir is
        # src/<project>/defs/monitors/<name>/. Users can also delete
        # via the file editor.
        if not project.directory_name:
            raise HTTPException(status_code=500, detail="Project has no directory_name.")
        # monitor_id can be a full check key like "asset_key::check_name" — take the last segment
        candidate_name = request.monitor_id.replace('::', ':').rsplit(':', 1)[-1]
        # Sanitize — no path traversal.
        if not candidate_name.replace('_', '').replace('-', '').isalnum():
            raise HTTPException(status_code=400, detail=f"Cannot infer safe monitor directory name from '{request.monitor_id}'.")
        target = (root / 'src' / project_service.get_project_root_module(project) / 'defs' / 'monitors' / candidate_name).resolve()
        if not str(target).startswith(str((root / 'src').resolve())):
            raise HTTPException(status_code=400, detail="Invalid target path.")
        if not target.exists():
            raise HTTPException(status_code=404, detail=f"No monitor found at defs/monitors/{candidate_name}.")
        _shutil.rmtree(target, ignore_errors=False)
        _shutil.rmtree(target.parent / f'{candidate_name}_schedule', ignore_errors=True)  # what ran only this check
        gone = False  # the map and the catalog count the checks the project remembers
        for node in project.graph.nodes if project.graph else []:
            checks = node.data.get("checks") or []
            kept = [c for c in checks if f"/defs/monitors/{candidate_name}/" not in str(c.get("source") or "")]
            if len(kept) != len(checks):
                node.data["checks"], gone = kept, True
        if gone:
            project_service._save_project(project)
        return DeleteMonitorResponse(success=True, detail=f"Removed defs/monitors/{candidate_name}")

    if request.kind == 'asset_check':
        raise HTTPException(status_code=400, detail=(
            "Native @asset_check monitors are defined in Python code — remove them by editing "
            "the source file. Only enhanced_check + dbt_test monitors can be deleted from the UI."
        ))

    raise HTTPException(status_code=400, detail=f"Unknown monitor kind: {request.kind}")


class BlastRadiusResponse(BaseModel):
    affected_assets: list[str] = []          # downstream asset keys
    affected_exposures: list[dict] = []      # dbt exposures reachable from target
    affected_monitors: list[str] = []        # other monitors on downstream assets
    hop_counts: dict[str, int] = {}          # asset_key → hops from source


@router.get('/{project_id}/monitors/{monitor_id:path}/impact', response_model=BlastRadiusResponse)
async def monitor_impact(project_id: str, monitor_id: str):
    """Walk downstream from the monitor's target assets. Uses the
    stored project graph edges for asset-to-asset lineage + the dbt
    manifest for exposure downstream nodes. BFS with hop tracking so
    the UI can rank impact by proximity."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # First, resolve the monitor → target asset keys via list_monitors.
    all_monitors = await list_monitors(project_id)
    target = next((m for m in all_monitors.monitors if m.id == monitor_id), None)
    if not target:
        raise HTTPException(status_code=404, detail=f"Monitor '{monitor_id}' not found.")
    seeds = list(target.target_asset_keys or [])
    if not seeds:
        return BlastRadiusResponse()

    # Adjacency: asset_key → downstream asset_keys. Nodes carry
    # asset_key in data; edges reference node IDs (not asset keys),
    # so we build a node_id → asset_key map + walk from node IDs.
    key_to_node_id: dict[str, str] = {}
    node_id_to_key: dict[str, str] = {}
    for n in project.graph.nodes:
        if n.node_kind == 'asset':
            ak = n.data.get('asset_key') or ''
            if ak:
                key_to_node_id[ak] = n.id
                node_id_to_key[n.id] = ak
    downstream: dict[str, list[str]] = {}
    for e in project.graph.edges:
        downstream.setdefault(e.source, []).append(e.target)

    # BFS from every seed asset. Track hops so the UI ranks close-in
    # blast first.
    hops: dict[str, int] = {}
    visited_ids: set[str] = set()
    queue: list[tuple[str, int]] = []
    for seed in seeds:
        node_id = key_to_node_id.get(seed)
        if node_id:
            queue.append((node_id, 0))
            visited_ids.add(node_id)
    while queue:
        nid, d = queue.pop(0)
        # Record the asset (skip the seed itself in hop count 0)
        ak = node_id_to_key.get(nid)
        if ak and ak not in seeds:
            if ak not in hops or d < hops[ak]:
                hops[ak] = d
        for child in downstream.get(nid, []):
            if child in visited_ids:
                continue
            visited_ids.add(child)
            queue.append((child, d + 1))

    affected_assets = sorted(hops.keys(), key=lambda k: (hops[k], k))

    # Exposures — pull from every dbt project and include those whose
    # depends_on nodes intersect the affected set (or the seeds).
    root = project_service._get_project_dir(project)
    affected_exposures: list[dict] = []
    all_affected_set = set(seeds) | set(affected_assets)
    # dbt exposures use the "model.<pkg>.<name>" form for their deps;
    # we compare against a dot→slash version to line up with our asset_keys.
    for dbt_proj in _find_dbt_projects(root):
        dbt_root = dbt_outside.folder_to_read(root, dbt_proj.relative_path)
        manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
        for uid, node in (manifest.get('exposures') or {}).items():
            deps = list((node.get('depends_on') or {}).get('nodes') or [])
            dep_as_keys = {d.replace('.', '/') for d in deps}
            if not (dep_as_keys & all_affected_set):
                # Also consider matching by base model name suffix
                deps_names = {d.rsplit('.', 1)[-1] for d in deps}
                seed_names = {s.rsplit('/', 1)[-1] for s in all_affected_set}
                if not (deps_names & seed_names):
                    continue
            affected_exposures.append({
                'unique_id': uid,
                'name': node.get('name'),
                'type': node.get('type'),
                'label': node.get('label'),
                'url': node.get('url'),
                'owner': (node.get('owner') or {}).get('name'),
            })

    # Other monitors that touch the affected set.
    affected_monitors: list[str] = []
    for m in all_monitors.monitors:
        if m.id == monitor_id:
            continue
        if any(t in all_affected_set for t in m.target_asset_keys):
            affected_monitors.append(m.id)

    return BlastRadiusResponse(
        affected_assets=affected_assets,
        affected_exposures=affected_exposures,
        affected_monitors=affected_monitors,
        hop_counts=hops,
    )


class MonitorHistoryPoint(BaseModel):
    ts: str
    status: str
    duration_ms: int | None = None
    failures: int | None = None
    message: str | None = None
    value: float | None = None
    value_label: str | None = None
    expected_min: float | None = None
    expected_max: float | None = None
    # The Dagster run that produced this check evaluation -- only
    # populated for Dagster+ (cloud); local monitor_events.jsonl doesn't
    # track a run id per check execution.
    run_id: str | None = None
    # Full typed metadata the check reported (row_count, a markdown
    # summary, a link to a dashboard, etc.) -- cloud only; `value` above
    # is just the first numeric one, pulled out for the chart.
    metadata: list[dict] = []


class NumericMetricSeries(BaseModel):
    label: str                              # metadata entry label
    points: list[dict]                      # [{ts, value}] chronological
    is_default: bool = False                # highlighted / pre-selected in UI


class MonitorHistoryResponse(BaseModel):
    monitor_id: str
    events: list[MonitorHistoryPoint]
    numeric_series: list[dict]              # legacy: primary metric points
    numeric_label: str | None               # legacy: y-axis label for primary metric
    numeric_metrics: list[NumericMetricSeries] = []  # every numeric metadata metric found in history


@router.get('/{project_id}/monitors/history', response_model=MonitorHistoryResponse)
async def get_monitor_history(project_id: str, monitor_id: str, limit: int = 200):
    """Return the recorded event log for one monitor.

    For local projects: read from monitor_events.jsonl (dbt tests are
    snapshotted on each /monitors call + each dbt run).

    For Dagster+ projects: fetch history live from the GraphQL API's
    assetCheckExecutions endpoint. Requires the monitor_id to encode
    the asset_key + check name — we store them as
    "<asset_key>::<check_name>" when hydrating cloud checks, which
    matches the existing local shape.
    """
    from ..services.monitor_history import read_events
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    if project.is_dagster_plus:
        # Cloud: authoritative source is Dagster+ GraphQL.
        events = await _asset_check_history(project, monitor_id, limit)
    else:
        # Local: Dagster has recorded every run of every check (dbt tests included -- dagster-dbt
        # emits them as asset checks) in the project's own instance, with status, message, run id
        # and typed metadata. Read that first: it needs neither `dg dev` nor dbt's run_results.json,
        # so history shows after any run however it was launched. Only if the instance has nothing
        # for this monitor fall back to the older sources (`dg dev` GraphQL for '::' ids, then the
        # jsonl snapshots).
        root = project_service._get_project_dir(project)
        from ..services.local_check_results import read_check_history
        events = await asyncio.to_thread(read_check_history, root, monitor_id, limit)
        if not events and "::" in monitor_id:
            events = await _asset_check_history(project, monitor_id, limit)
        if not events:
            events = read_events(root, monitor_id=monitor_id, limit=limit)
    points = [MonitorHistoryPoint(**{k: v for k, v in e.items() if k in MonitorHistoryPoint.model_fields}) for e in events]

    # Collect every numeric metadata entry across all events, keyed by
    # label. Each entry in `event.metadata` looks like {label, type,
    # value, description} — we filter to numeric-value types.
    # `status` rides along on every point -- the chart marks a point
    # anomalous when EITHER its value falls outside the expected band
    # OR the run's own status was a failure/warning, matching exactly
    # what the Datapoint Summary list below uses. Without this, a check
    # that fails on every run (a chronic issue, not a rare glitch --
    # e.g. assert_total_order_non_zero here) shows almost nothing
    # flagged on the chart, because its failed_row_count barely moves
    # run to run and so rarely leaves its own recent-history band, while
    # the list (status-only) flags every single point -- two "anomaly"
    # views of the same data visibly disagreeing with each other.
    metrics_by_label: dict[str, list[dict]] = {}
    for e in events:
        ts = e.get("ts")
        status = e.get("status")
        for me in (e.get("metadata") or []):
            # Number-looking text ("1234", "12.5%") trends too: a check that
            # used to report text and now reports a real number is one series.
            # Bools chart as 1/0 and JSON dicts expand to one series per
            # numeric key (`label.key`).
            from ..core.metadata_numeric import series_numbers
            for series_label, v in series_numbers(me):
                metrics_by_label.setdefault(series_label, []).append({"ts": ts, "value": v, "status": status})
    # `event.value`/`value_label` — the legacy single-metric fallback,
    # used by locally-recorded dbt-test events which don't have a
    # `metadata` list. Keep it in the map so those series still render.
    #
    # The `not in metrics_by_label` guard is meant to defer to a richer
    # metadata-based series when one already exists under the same label
    # (the loop above) -- it must check against a snapshot of THOSE
    # labels taken before this loop starts, not the dict being built
    # live here. Checking the live dict was a real, confirmed bug: the
    # very first dbt-test event for a given value_label (e.g.
    # "execution_time_s") creates the key, so every subsequent event
    # with that same label then saw it "already present" and got
    # silently dropped -- capping every legacy series at exactly one
    # point no matter how many times the test had actually run, which
    # is why its chart never rendered (BigTimeSeriesChart requires >1
    # point) even on a test with a long, real run history.
    metadata_labels = set(metrics_by_label.keys())
    for e in events:
        vl = e.get("value_label")
        v = e.get("value")
        # "execution_time_s" is excluded here -- the block right below
        # derives it from every event's `duration_ms` instead, which is a
        # strict superset of what this loop would add for it (same
        # number, just not gated on `failures` having been absent) and
        # would otherwise double up those few events' points.
        if vl and vl != "execution_time_s" and isinstance(v, (int, float)) and vl not in metadata_labels:
            metrics_by_label.setdefault(vl, []).append({"ts": e.get("ts"), "value": float(v), "status": e.get("status")})

    # "execution_time_s" independently from `duration_ms` -- NOT from the
    # value/value_label pair above. snapshot_dbt_run_results only ever
    # populates ONE of value_label="failures" or "execution_time_s" per
    # event (it prefers "failures" whenever dbt reports a failure count
    # at all), so on any test/adapter combo where `failures` is reliably
    # present -- the common case -- "execution_time_s" would almost never
    # win that slot and its chart would stay stuck at 0-1 points no
    # matter how many times the test actually ran. `duration_ms` is
    # recorded unconditionally on every such event regardless of which
    # label won, so build this series from that directly instead.
    if "execution_time_s" not in metadata_labels:
        for e in events:
            dur = e.get("duration_ms")
            if isinstance(dur, (int, float)):
                metrics_by_label.setdefault("execution_time_s", []).append(
                    {"ts": e.get("ts"), "value": dur / 1000.0, "status": e.get("status")},
                )

    # Pick a default: prefer things that read as data-quality signals
    # (row counts, null ratios, failures) over Dagster-auto metadata
    # like "Execution Duration". Case-insensitive substring match.
    def _score(lbl: str) -> int:
        low = lbl.lower()
        if any(k in low for k in ("failed_row", "failure_row", "failures")): return 0
        if any(k in low for k in ("row_count", "record_count", "null_ratio",
                                   "null_count", "distinct", "unique")): return 1
        if any(k in low for k in ("freshness", "age")): return 2
        if "duration" in low or "execution_time" in low: return 9
        return 5
    default_label = min(metrics_by_label.keys(), key=_score) if metrics_by_label else None

    numeric_metrics = [
        NumericMetricSeries(
            label=label,
            points=points_,
            is_default=(label == default_label),
        )
        for label, points_ in sorted(metrics_by_label.items(), key=lambda kv: _score(kv[0]))
    ]
    # Legacy fields: default metric's series (preserves existing chart).
    default_series = metrics_by_label.get(default_label) if default_label else []
    return MonitorHistoryResponse(
        monitor_id=monitor_id,
        events=points,
        numeric_series=default_series or [],
        numeric_label=default_label,
        numeric_metrics=numeric_metrics,
    )


class DbtModelSqlDiffResponse(BaseModel):
    """Current on-disk SQL for a dbt model vs the version committed at
    HEAD. Both are raw strings; the frontend does the diff rendering
    via Monaco's diff editor."""
    current: str
    committed: str
    committed_sha: str | None = None
    is_dirty: bool = False


@router.get('/{project_id}/dbt-model-diff', response_model=DbtModelSqlDiffResponse)
async def dbt_model_diff(project_id: str, dbt_relative_path: str, relative_sql_path: str):
    """Return the working copy vs the HEAD-committed SQL for one dbt
    model file. Used by the SQL diff view. `relative_sql_path` is the
    path from the dbt project root (from DbtModelSummary.relative_sql_path)."""
    from git import Repo, InvalidGitRepositoryError
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_root = dbt_outside.folder_to_read(root, dbt_relative_path)
    sql_file = (dbt_root / relative_sql_path).resolve()
    if not sql_file.exists():
        raise HTTPException(status_code=404, detail=f"SQL file not found: {relative_sql_path}")
    current = sql_file.read_text()
    committed = ''
    committed_sha: str | None = None
    is_dirty = True
    try:
        repo = Repo(dbt_root, search_parent_directories=True)
        repo_root = Path(repo.working_tree_dir)
        try:
            rel_from_repo = sql_file.relative_to(repo_root).as_posix()
        except ValueError:
            rel_from_repo = None
        if rel_from_repo:
            try:
                committed = repo.git.show(f"HEAD:{rel_from_repo}")
                committed_sha = repo.head.commit.hexsha[:12]
            except Exception:
                # No committed version yet — file is new; leave committed blank.
                committed = ''
                committed_sha = repo.head.commit.hexsha[:12] if repo.head.is_valid() else None
            is_dirty = current.strip() != committed.strip()
    except InvalidGitRepositoryError:
        pass
    return DbtModelSqlDiffResponse(
        current=current,
        committed=committed,
        committed_sha=committed_sha,
        is_dirty=is_dirty,
    )


class DbtSourceFreshness(BaseModel):
    """One source's declared freshness config + last-run status (from
    freshness runs recorded in dbt's sources.json artifact)."""
    unique_id: str            # source.<project>.<source_name>.<table_name>
    source_name: str
    table_name: str
    schema: str | None = None
    loaded_at_field: str | None = None
    max_loaded_at_field_pass: dict | None = None   # {count, period} — warn threshold
    max_loaded_at_field_error: dict | None = None  # {count, period} — error threshold
    last_run_status: str | None = None  # pass | warn | error | None
    last_loaded_at: str | None = None
    max_age_seconds: int | None = None


class DbtSourceFreshnessResponse(BaseModel):
    dbt_project_relative_path: str
    project_name: str | None = None
    sources: list[DbtSourceFreshness]


@router.get('/{project_id}/dbt-source-freshness', response_model=DbtSourceFreshnessResponse)
async def dbt_source_freshness(project_id: str, dbt_relative_path: str | None = None):
    """Read every source declaration in manifest.json + latest freshness
    results in sources.json (if `dbt source freshness` has run). Powers
    the freshness dashboard."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        return DbtSourceFreshnessResponse(dbt_project_relative_path='', sources=[])
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    dbt_root = dbt_outside.folder_to_read(root, chosen.relative_path)
    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')
    sources_artifact = _load_dbt_artifact(dbt_root / 'target' / 'sources.json')

    # Index freshness results by unique_id.
    fresh_by_id: dict[str, dict] = {}
    for r in sources_artifact.get('results', []):
        uid = r.get('unique_id')
        if uid:
            fresh_by_id[uid] = r

    out: list[DbtSourceFreshness] = []
    for uid, node in (manifest.get('sources') or {}).items():
        freshness = node.get('freshness') or {}
        loaded_at = node.get('loaded_at_field')
        fresh = fresh_by_id.get(uid)
        max_age = None
        if fresh:
            crit = fresh.get('criteria') or {}
            max_age = int(fresh.get('max_loaded_at_time_ago_in_s', 0) or 0) or None
            _ = crit  # keep for future use if we want to surface thresholds
        out.append(DbtSourceFreshness(
            unique_id=uid,
            source_name=node.get('source_name', ''),
            table_name=node.get('name', ''),
            schema=node.get('schema'),
            loaded_at_field=loaded_at,
            # dbt writes a limit nobody set as one with an empty count.
            max_loaded_at_field_pass=(freshness.get('warn_after') if (freshness.get('warn_after') or {}).get('count') else None),
            max_loaded_at_field_error=(freshness.get('error_after') if (freshness.get('error_after') or {}).get('count') else None),
            last_run_status=(fresh or {}).get('status'),
            last_loaded_at=(fresh or {}).get('max_loaded_at'),
            max_age_seconds=max_age,
        ))
    return DbtSourceFreshnessResponse(
        dbt_project_relative_path=chosen.relative_path,
        project_name=chosen.name,
        sources=out,
    )


class ColumnLineageEdge(BaseModel):
    """One column-to-column dependency: the `to` model's `to_column`
    reads from the `from` model's `from_column`. Heuristic — sourced
    from a regex over compiled/raw SQL, not a formal SQL parser, so
    treat as best-effort. Confidence is included so the frontend can
    dim low-confidence edges."""
    from_unique_id: str
    from_column: str
    to_unique_id: str
    to_column: str
    confidence: float = 1.0    # 0..1


class ColumnLineageResponse(BaseModel):
    dbt_project_relative_path: str
    project_name: str | None = None
    columns_by_model: dict[str, list[str]]
    edges: list[ColumnLineageEdge]
    warnings: list[str] = []
    # False when target/manifest.json doesn't exist or has no nodes yet --
    # distinguishes "nothing's been compiled" (needs `dbt parse`, fast, no
    # warehouse connection) from "this specific model just has no columns:
    # block in schema.yml" (a manifest exists but is legitimately empty for
    # that model). The frontend shows different guidance for each.
    manifest_found: bool = True


def _extract_column_lineage(manifest: dict) -> tuple[dict[str, list[str]], list[ColumnLineageEdge], list[str]]:
    """Heuristic column-level lineage extractor.

    We do NOT parse SQL — a proper implementation would need a real
    parser like sqlglot's lineage traversal. Instead we combine three
    signals to get "good enough" column edges:

      1. Each model declares its output columns in manifest.nodes.<uid>.columns.
      2. depends_on.nodes gives cross-model edges we already have.
      3. For each output column NAME, if the same name exists on any
         upstream model, we assume an edge from upstream.col → this.col
         with high confidence. If it doesn't match any upstream col by
         name, we look for `<col>` mentioned in the raw SQL body — same
         name in the SELECT/GROUP BY etc. gives a lower-confidence
         edge (~0.5).

    This gives users a passable column lineage view for the common
    `select foo.a, foo.b from {{ ref('foo') }}` case without dragging
    in a heavy SQL parser dep. Users needing exact lineage can run
    dbt with the built-in column-level tools.
    """
    import re
    nodes = manifest.get('nodes') or {}
    sources = manifest.get('sources') or {}
    # Map unique_id → column names (as declared in schema.yml/manifest).
    cols_by_uid: dict[str, list[str]] = {}
    for uid, node in {**nodes, **sources}.items():
        rt = node.get('resource_type')
        if rt not in ('model', 'seed', 'snapshot', 'source'):
            continue
        cols = list((node.get('columns') or {}).keys())
        cols_by_uid[uid] = cols

    edges: list[ColumnLineageEdge] = []
    warnings: list[str] = []
    for uid, node in nodes.items():
        if node.get('resource_type') != 'model':
            continue
        my_cols = cols_by_uid.get(uid, [])
        deps = list((node.get('depends_on') or {}).get('nodes') or [])
        raw_code = node.get('raw_code') or node.get('compiled_code') or ''
        raw_lower = raw_code.lower()
        for my_col in my_cols:
            # Same-name match against any upstream first — highest confidence.
            matched = False
            for dep in deps:
                dep_cols = cols_by_uid.get(dep, [])
                if my_col in dep_cols:
                    edges.append(ColumnLineageEdge(
                        from_unique_id=dep,
                        from_column=my_col,
                        to_unique_id=uid,
                        to_column=my_col,
                        confidence=1.0,
                    ))
                    matched = True
            if matched:
                continue
            # Fall back: look for the column name in the raw SQL body of
            # this model. Word-boundary match. Confidence 0.5 because we
            # can't tell which upstream it actually came from — split
            # the edge across each declared dep.
            token = re.compile(rf'\b{re.escape(my_col.lower())}\b')
            if token.search(raw_lower):
                if not deps:
                    continue
                share = round(0.5 / max(1, len(deps)), 3)
                for dep in deps:
                    edges.append(ColumnLineageEdge(
                        from_unique_id=dep,
                        from_column='?',
                        to_unique_id=uid,
                        to_column=my_col,
                        confidence=share,
                    ))
        if not my_cols and node.get('description'):
            warnings.append(f"{uid} has description but no columns declared — add them to schema.yml for column lineage.")
    return cols_by_uid, edges, warnings


@router.get('/{project_id}/dbt-column-lineage', response_model=ColumnLineageResponse)
async def dbt_column_lineage(project_id: str, dbt_relative_path: str | None = None):
    """Return heuristic column-level lineage across the dbt project's
    manifest. Empty edge list is fine — projects without column-level
    schema.yml just get an empty response; the frontend renders "add
    column docs to enable column-level lineage" then."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        return ColumnLineageResponse(
            dbt_project_relative_path='',
            columns_by_model={},
            edges=[],
            manifest_found=False,
        )
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    manifest = _load_dbt_artifact(dbt_outside.folder_to_read(root, chosen.relative_path) / 'target' / 'manifest.json')
    cols_by_uid, edges, warnings = _extract_column_lineage(manifest)
    return ColumnLineageResponse(
        dbt_project_relative_path=chosen.relative_path,
        project_name=chosen.name,
        columns_by_model=cols_by_uid,
        edges=edges,
        warnings=warnings,
        manifest_found=bool(manifest.get('nodes')),
    )


class DbtModelPreviewResponse(BaseModel):
    """Materialized preview of a single dbt model against the dev
    warehouse. Compiled SQL is included so users can see what dbt
    generated + copy-paste it. Row/column data mirrors the shape the
    AssetPreview endpoints use so we can render with the same table."""
    success: bool
    columns: list[str] = []
    dtypes: dict[str, str] = {}
    data: list[dict] = []
    row_count: int = 0
    compiled_sql: str | None = None
    error: str | None = None
    duration_ms: int = 0


class DbtModelPreviewRequest(BaseModel):
    dbt_relative_path: str
    model_name: str
    limit: int = 100
    target: str | None = None


def dbt_show_rows(said: str) -> tuple[list[str], list[dict]]:
    """(columns, rows) in what `dbt show --output json` printed."""
    # dbt show --output json may emit rows in different formats across versions:
    #   dbt 1.5–1.7: structured log event with data.show = list-of-dicts
    #   dbt 1.8+:    structured log event with data.preview = list-of-dicts
    #   dbt 1.9+:    --log-format json wraps each entry; rows in data.preview
    #   some builds: bare JSON array on its own line: [{"col": val}, ...]
    # Strategy: scan every JSON line from both stdout+stderr; accept the first
    # list-of-dicts found anywhere in the object tree OR as a bare array.
    def _coerce_row_list(val):
        """Return val as a list-of-dicts if possible; None otherwise.
        dbt 1.10 serializes the preview as a JSON *string* inside the
        structured log event, so we json.loads() strings before checking."""
        if isinstance(val, str):
            try:
                val = json.loads(val)
            except Exception:
                return None
        if isinstance(val, list) and val and isinstance(val[0], dict):
            return val
        return None

    def _find_row_list(obj, depth=0):
        """Return first list-of-dicts found anywhere in obj (BFS, max depth 6)."""
        if depth > 6:
            return None
        candidate = _coerce_row_list(obj)
        if candidate is not None:
            return candidate
        if isinstance(obj, dict):
            for key in ('preview', 'show', 'rows', 'results', 'table'):
                candidate = _coerce_row_list(obj.get(key))
                if candidate is not None:
                    return candidate
            for val in obj.values():
                if isinstance(val, (dict, list, str)):
                    found = _find_row_list(val, depth + 1)
                    if found is not None:
                        return found
        return None

    def _scan_json_values(text: str):
        """Yield every complete top-level JSON value in text, in order,
        regardless of internal formatting. Splitting on lines (the
        original approach here) assumes one JSON value per line -- true
        for dbt's structured-log events, but NOT always: confirmed live
        (in scripts/preview_asset.py's identical parser, ported back here)
        that `dbt --quiet show --output json` can also pretty-print its
        result across many indented lines, where no single line is
        independently parseable, silently losing real row data to a "no
        rows found" fallback. `raw_decode` parses exactly one value
        starting at a given position and reports where it ended, so it
        finds a value correctly whether it's on one line or pretty-printed
        across many, and lets us resume scanning right after it for any
        further values (the concatenated-structured-log-events case this
        was originally written for)."""
        decoder = json.JSONDecoder()
        i, n = 0, len(text)
        while i < n:
            while i < n and text[i] not in '{[':
                i += 1
            if i >= n:
                break
            try:
                obj, end = decoder.raw_decode(text, i)
                yield obj
                i = end
            except json.JSONDecodeError:
                i += 1

    columns: list[str] = []
    rows: list[dict] = []
    for evt in _scan_json_values(said):
        # Bare JSON array of row dicts
        if isinstance(evt, list) and evt and isinstance(evt[0], dict):
            columns = list(evt[0].keys())
            rows = evt
            break
        # Structured log object — search for rows nested inside
        if isinstance(evt, dict):
            candidate = _find_row_list(evt)
            if candidate is not None:
                columns = list(candidate[0].keys())
                rows = candidate
                break
    return columns, rows


@router.post('/{project_id}/dbt-model-preview', response_model=DbtModelPreviewResponse)
async def dbt_model_preview(project_id: str, request: DbtModelPreviewRequest):
    """Preview a dbt model's compiled SQL result against the dev warehouse
    without materializing anything. Uses `dbt show --limit N` which
    compiles refs+sources and executes read-only. Also parses the
    compiled SQL from target/compiled/ so the frontend can display it
    alongside the results."""
    import subprocess as _sp
    import time as _time
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if request.dbt_relative_path == "__cloud__":
        return DbtModelPreviewResponse(
            success=False,
            error="Preview isn't available for Dagster+-hydrated dbt models — there's no local "
                  "dbt project to compile against. Connect the dbt repo locally to preview data.",
        )
    root = project_service._get_project_dir(project)
    dbt_root = dbt_outside.folder_to_read(root, request.dbt_relative_path)
    if not (dbt_root / 'dbt_project.yml').exists():
        raise HTTPException(status_code=404, detail=f"No dbt_project.yml at {request.dbt_relative_path}")

    # Resolve dbt binary — Windows uses Scripts\dbt.exe, Unix uses bin/dbt.
    from ..core.uv_binary import venv_bin_path as _venv_bin_path
    dbt_bin = _venv_bin_path(root / '.venv', 'dbt')
    if not dbt_bin.exists():
        return DbtModelPreviewResponse(
            success=False,
            error="dbt CLI not found in the project venv — install a dbt adapter first.",
        )

    cmd = [
        str(dbt_bin),
        '--log-format', 'json',
        '--no-write-json',  # looking isn't a run, and the page reads the last run from those files
        'show',
        '--select', request.model_name,
        '--limit', str(max(1, min(request.limit, 1000))),
        '--output', 'json',
        '--no-use-colors',
    ]
    cmd += ['--target', request.target] if request.target else dbt_outside.dbt_options(root, request.dbt_relative_path)

    from ..services.dbt_edit import dbt_env as _proj_env
    started = _time.time()
    try:
        r = await asyncio.to_thread(_sp.run, cmd, cwd=str(dbt_root), env=await asyncio.to_thread(_proj_env, root, dbt_root), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
    except _sp.TimeoutExpired:
        return DbtModelPreviewResponse(success=False, error="dbt show timed out after 3 minutes.", duration_ms=int((_time.time() - started) * 1000))

    duration_ms = int((_time.time() - started) * 1000)

    if r.returncode != 0:
        # Pull the useful error out of stderr/stdout. dbt writes friendly
        # multi-line errors that we should surface as-is.
        tail = (r.stderr or r.stdout or 'unknown error').splitlines()
        detail = '\n'.join(tail[-8:])
        return DbtModelPreviewResponse(success=False, error=detail, duration_ms=duration_ms)

    columns, rows = dbt_show_rows(r.stdout + "\n" + r.stderr)

    # Pull the compiled SQL from disk if it exists — target/compiled/
    # is written by dbt on any show/build.
    compiled_sql = None
    # dbt writes to target/compiled/<project>/<original_file_path>
    # Search shallowly rather than guessing the project layout.
    compiled_dir = dbt_root / 'target' / 'compiled'
    if compiled_dir.exists():
        for cand in compiled_dir.rglob(f"{request.model_name}.sql"):
            try:
                compiled_sql = cand.read_text()
                break
            except Exception:
                pass

    # Rough dtype inference from the first non-null value per column.
    dtypes: dict[str, str] = {}
    for c in columns:
        for row in rows:
            v = row.get(c)
            if v is None:
                continue
            if isinstance(v, bool):
                dtypes[c] = 'bool'
            elif isinstance(v, int):
                dtypes[c] = 'int'
            elif isinstance(v, float):
                dtypes[c] = 'float'
            else:
                dtypes[c] = 'string'
            break

    # If dbt succeeded but we couldn't parse any rows, surface the raw output
    # so the user can see what dbt actually printed (helps diagnose version quirks).
    if not rows:
        raw_tail = (r.stdout or r.stderr or '').strip()
        raw_excerpt = '\n'.join(raw_tail.splitlines()[-20:]) if raw_tail else 'dbt show returned no output'
        return DbtModelPreviewResponse(
            success=False,
            error=f"dbt show succeeded but returned no preview rows.\n\nRaw output:\n{raw_excerpt}",
            compiled_sql=compiled_sql,
            duration_ms=duration_ms,
        )

    return DbtModelPreviewResponse(
        success=True,
        columns=columns,
        dtypes=dtypes,
        data=rows,
        row_count=len(rows),
        compiled_sql=compiled_sql,
        duration_ms=duration_ms,
    )


class DbtCostSummary(BaseModel):
    """Cost estimate for one model run — derived from run_results.json's
    `adapter_response`. Different warehouses expose different metrics
    (bytes_processed on BigQuery, rows_processed on Snowflake) so the
    shape is intentionally loose. USD is best-effort; users can drop
    in their negotiated per-warehouse rate."""
    unique_id: str
    name: str
    duration_ms: int | None = None
    bytes_processed: int | None = None
    rows_processed: int | None = None
    slot_ms: int | None = None
    query_id: str | None = None
    warehouse: str | None = None
    usd_estimate: float | None = None
    raw_adapter_response: dict = {}


class DbtCostResponse(BaseModel):
    dbt_project_relative_path: str
    project_name: str | None = None
    total_bytes: int = 0
    total_rows: int = 0
    total_usd: float = 0.0
    per_model: list[DbtCostSummary] = []
    # Pricing constants used for the USD math; frontend surfaces
    # these so users understand the estimate isn't magic.
    pricing_note: str = ''


# Rough per-TiB / per-hour US-East list prices (April 2026-ish).
# Users override in the response if their contract differs.
_BIGQUERY_USD_PER_TB = 6.25
_SNOWFLAKE_USD_PER_CREDIT = 3.0            # ~standard tier
_SNOWFLAKE_CREDITS_PER_SEC = 1 / 3600.0    # 1 credit / hour on the smallest warehouse


def _cost_for_row(name: str, adapter: dict, duration_s: float) -> DbtCostSummary:
    """Best-effort cost extraction across the common warehouses.
    adapter_response keys differ across adapters, so we grab whatever
    fields we recognize and leave the rest under raw_adapter_response
    for the frontend to render on hover."""
    b = adapter.get('bytes_processed') or adapter.get('scanned_bytes')
    rows = adapter.get('rows_affected') or adapter.get('rows_processed') or adapter.get('num_rows')
    slot_ms = adapter.get('slot_ms')
    query_id = adapter.get('query_id')
    warehouse = adapter.get('warehouse') or adapter.get('database_type')

    usd: float | None = None
    if b is not None:
        # BigQuery on-demand pricing — $/TB scanned.
        try:
            usd = (float(b) / (1024 ** 4)) * _BIGQUERY_USD_PER_TB
        except Exception:
            pass
    elif duration_s > 0 and (warehouse or '').lower().startswith('snowflake'):
        try:
            usd = duration_s * _SNOWFLAKE_CREDITS_PER_SEC * _SNOWFLAKE_USD_PER_CREDIT
        except Exception:
            pass

    return DbtCostSummary(
        unique_id='',
        name=name,
        duration_ms=int(duration_s * 1000) if duration_s else None,
        bytes_processed=int(b) if b else None,
        rows_processed=int(rows) if rows else None,
        slot_ms=int(slot_ms) if slot_ms else None,
        query_id=str(query_id) if query_id else None,
        warehouse=str(warehouse) if warehouse else None,
        usd_estimate=usd,
        raw_adapter_response=adapter,
    )


@router.get('/{project_id}/dbt-cost', response_model=DbtCostResponse)
async def dbt_cost(project_id: str, dbt_relative_path: str | None = None):
    """Parse run_results.json's adapter_response per model to estimate
    warehouse cost. Empty when the project has never been built."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_projects = _find_dbt_projects(root)
    if not dbt_projects:
        return DbtCostResponse(dbt_project_relative_path='', total_bytes=0, total_rows=0, total_usd=0.0)
    chosen = dbt_projects[0]
    if dbt_relative_path:
        for p in dbt_projects:
            if p.relative_path == dbt_relative_path:
                chosen = p
                break
    dbt_root = dbt_outside.folder_to_read(root, chosen.relative_path)
    run_results = _load_dbt_artifact(dbt_root / 'target' / 'run_results.json')
    manifest = _load_dbt_artifact(dbt_root / 'target' / 'manifest.json')

    per_model: list[DbtCostSummary] = []
    total_bytes = 0
    total_rows = 0
    total_usd = 0.0
    for r in run_results.get('results', []):
        uid = r.get('unique_id') or ''
        if not uid.startswith('model.'):
            continue
        adapter = r.get('adapter_response') or {}
        exec_time = float(r.get('execution_time') or 0)
        summary = _cost_for_row(
            name=(manifest.get('nodes') or {}).get(uid, {}).get('name') or uid.split('.')[-1],
            adapter=adapter,
            duration_s=exec_time,
        )
        summary.unique_id = uid
        per_model.append(summary)
        total_bytes += summary.bytes_processed or 0
        total_rows += summary.rows_processed or 0
        total_usd += summary.usd_estimate or 0.0

    return DbtCostResponse(
        dbt_project_relative_path=chosen.relative_path,
        project_name=chosen.name,
        total_bytes=total_bytes,
        total_rows=total_rows,
        total_usd=round(total_usd, 4),
        per_model=per_model,
        pricing_note=(
            f'BigQuery on-demand ${_BIGQUERY_USD_PER_TB}/TB scanned; '
            f'Snowflake standard ${_SNOWFLAKE_USD_PER_CREDIT}/credit at 1 credit/hour. '
            f'Rough estimates — override in the API for your negotiated pricing.'
        ),
    )


class RunDbtModelRequest(BaseModel):
    """Run one (or a small set of) dbt models via `dbt build`. Uses the
    project's venv so it inherits every adapter the user installed."""
    dbt_relative_path: str
    select: str = ''               # dbt --select expression (e.g. 'stg_orders' or 'stg_orders+')
    selector: str | None = None    # the name of a saved selector instead
    exclude: str | None = None
    defer: bool = False            # --defer for state-aware dev runs
    state_dir: str | None = None   # --state path (relative to dbt project root)
    full_refresh: bool = False
    target: str | None = None      # dbt --target env override


class RunDbtModelResponse(BaseModel):
    success: bool
    duration_ms: int
    stdout: str
    stderr: str


@router.post('/{project_id}/dbt/run', response_model=RunDbtModelResponse, dependencies=[Depends(local_run_only)])
async def run_dbt_model(project_id: str, request: RunDbtModelRequest):
    """Shell out to `dbt build --select <expr>` inside the project's
    dbt directory. Uses the project's venv so it inherits every adapter
    the user has installed (Snowflake, BigQuery, DuckDB, etc.). Returns
    stdout/stderr so the frontend can render dbt's output inline."""
    import subprocess as _sp
    import time as _time
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    dbt_root = dbt_outside.folder_to_read(root, request.dbt_relative_path)
    if not (dbt_root / 'dbt_project.yml').exists():
        raise HTTPException(status_code=404, detail=f"No dbt_project.yml at {request.dbt_relative_path}")

    # Resolve dbt binary — Windows uses Scripts\dbt.exe, Unix uses bin/dbt.
    import sys as _sys
    from ..core.uv_binary import venv_bin_path as _venv_bin_path
    dbt_bin = _venv_bin_path(root / '.venv', 'dbt')
    if not dbt_bin.exists():
        raise HTTPException(
            status_code=500,
            detail="dbt CLI not found in the project venv — install a dbt adapter first (see the dbt component's Adapters section).",
        )

    cmd: list[str] = [str(dbt_bin), 'build', *(['--selector', request.selector] if request.selector else ['--select', *request.select.split()])]
    cmd += [] if request.target else dbt_outside.dbt_options(root, request.dbt_relative_path)
    if request.exclude:
        cmd.extend(['--exclude', request.exclude])
    if request.defer:
        cmd.append('--defer')
        if request.state_dir:
            cmd.extend(['--state', request.state_dir])
    if request.full_refresh:
        cmd.append('--full-refresh')
    if request.target:
        cmd.extend(['--target', request.target])
    # No color codes in stdout so the UI can render as plain text.
    cmd.append('--no-use-colors')

    from ..services.dbt_edit import dbt_env as _proj_env
    env = await asyncio.to_thread(_proj_env, root, dbt_root)
    started = _time.time()
    try:
        # Not in this loop: nothing else in Designer would answer until dbt is done.
        r = await asyncio.to_thread(_sp.run, cmd, cwd=str(dbt_root), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
    except _sp.TimeoutExpired:
        raise HTTPException(status_code=504, detail="dbt run timed out after 10 minutes")
    duration_ms = int((_time.time() - started) * 1000)

    # Merge this run's results into the accumulated results file so that
    # running a single model doesn't wipe out last-run status for every
    # other model. dbt overwrites run_results.json with only the models
    # that participated in the current run — we maintain a sidecar file
    # (target/accumulated_run_results.json) that merges across runs by
    # unique_id, so the panel always shows the most recent status for
    # every model regardless of which subset was last built.
    try:
        rr_path = dbt_root / 'target' / 'run_results.json'
        acc_path = dbt_root / 'target' / 'accumulated_run_results.json'
        fresh = _load_dbt_artifact(rr_path)
        if fresh.get('results'):
            accumulated = _load_dbt_artifact(acc_path)
            by_uid: dict = {x['unique_id']: x for x in accumulated.get('results', []) if x.get('unique_id')}
            for result in fresh['results']:
                uid = result.get('unique_id')
                if uid:
                    by_uid[uid] = result
            accumulated['results'] = list(by_uid.values())
            accumulated['metadata'] = fresh.get('metadata', accumulated.get('metadata', {}))
            import json as _json
            acc_path.write_text(_json.dumps(accumulated), encoding='utf-8')
    except Exception as e:
        print(f"[dbt] accumulate run_results failed: {e}", flush=True)

    # Snapshot dbt test results into the monitor history log so the
    # Monitors drawer can chart history. Non-fatal — the run response
    # never fails on a snapshot error.
    try:
        from ..services.monitor_history import snapshot_dbt_run_results
        rr = _load_dbt_artifact(dbt_root / 'target' / 'run_results.json')
        snapshot_dbt_run_results(root, rr)
    except Exception as e:
        print(f"[monitors] snapshot after dbt run failed: {e}", flush=True)

    return RunDbtModelResponse(
        success=r.returncode == 0,
        duration_ms=duration_ms,
        stdout=r.stdout,
        stderr=r.stderr,
    )


class GenerateDbtModelSqlRequest(BaseModel):
    dbt_relative_path: str
    model_name: str
    materialization: str = 'view'
    task: str              # natural-language description of what the model should do
    ai_model: str | None = None  # Anthropic/OpenAI model id; None -> genie_service.DEFAULT_MODEL


class GenerateDbtModelSqlResponse(BaseModel):
    sql: str


@router.post('/{project_id}/dbt-model/generate-sql', response_model=GenerateDbtModelSqlResponse)
async def generate_dbt_model_sql_endpoint(project_id: str, request: GenerateDbtModelSqlRequest):
    """AI-draft a dbt model's SQL from a natural-language description --
    the "AI" tab in AddDbtModelDialog, alongside Visual composer / SQL
    editor. Returns SQL for the user to review in the SQL tab before
    saving; never writes anything to disk itself (add_dbt_model below
    does that, same as every other path through this dialog)."""
    from ..services import genie_service
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Reuse the real model listing (same one the dialog's own model
    # picker and AddDbtExposureDialog use) so the AI sees the project's
    # actual model names AND column names instead of guessing at ref()
    # targets and plausible-but-wrong column names.
    available_models: list[str] = []
    model_columns: dict[str, list[str]] = {}
    try:
        listing = await list_dbt_models(project_id, dbt_relative_path=request.dbt_relative_path)
        available_models = [m.name for m in listing.models]
        model_columns = {m.name: list(m.columns.keys()) for m in listing.models if m.columns}
    except Exception:
        pass  # Non-fatal -- the model just won't have existing-model context.

    try:
        sql = await genie_service.generate_dbt_model_sql(
            task=request.task,
            available_models=available_models,
            model_name=request.model_name,
            materialization=request.materialization,
            model=request.ai_model or genie_service.DEFAULT_MODEL,
            model_columns=model_columns,
        )
    except genie_service.GenieError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return GenerateDbtModelSqlResponse(sql=sql)


class AddDbtModelRequest(BaseModel):
    """Write a new .sql model into a dbt project.

    Optional test config appends a matching schema.yml block so the
    model is testable out of the box.
    """
    dbt_project_relative_path: str  # from DbtProjectSummary.relative_path
    model_name: str                 # foo (no .sql extension)
    subfolder: str | None = None    # e.g. 'staging', optional
    materialization: str = 'view'   # view | table | incremental | ephemeral
    sql: str                        # the SELECT statement
    description: str | None = None
    tests: list[dict] | None = None # optional list of test blocks


@router.post('/{project_id}/dbt-model', dependencies=[Depends(local_only)])
async def add_dbt_model(project_id: str, request: AddDbtModelRequest):
    """Create a new dbt model file under `<dbt_project>/models/<subfolder>/<name>.sql`
    and optionally append a schema.yml entry for tests / description.

    Non-destructive: refuses to overwrite an existing model file. Writes
    a proper `{{ config(materialized='...') }}` header so users see the
    materialization decision in the file itself.
    """
    import yaml as _yaml
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)

    _refuse_copy(root, request.dbt_project_relative_path)
    dbt_root = (root / request.dbt_project_relative_path).resolve()
    if not dbt_root.exists() or not (dbt_root / 'dbt_project.yml').exists():
        raise HTTPException(status_code=404, detail=f"No dbt_project.yml at {request.dbt_project_relative_path}")

    # Enforce name shape — dbt models must be valid SQL identifiers so
    # they can be referenced from `ref()` calls.
    name = request.model_name.strip()
    if not name or not name.replace('_', '').isalnum() or name[0].isdigit():
        raise HTTPException(status_code=400, detail="Model name must be snake_case and start with a letter.")

    models_dir = dbt_root / 'models'
    if request.subfolder:
        models_dir = models_dir / request.subfolder
    models_dir.mkdir(parents=True, exist_ok=True)

    sql_path = models_dir / f'{name}.sql'
    if sql_path.exists():
        raise HTTPException(
            status_code=409,
            detail=f"Model already exists at {os.path.relpath(sql_path, root)}",
        )

    # Compose the file. Config header uses dbt's native comment-free
    # form so users can edit the SQL below without stumbling over it.
    materialization = request.materialization.strip() or 'view'
    header = f"{{{{ config(materialized='{materialization}') }}}}\n\n"
    sql_body = request.sql.strip() + '\n'
    sql_path.write_text(header + sql_body)

    # If tests + description supplied, upsert a schema.yml block next
    # to the model. Merge with an existing schema.yml rather than
    # replacing so we don't clobber tests on other models in the folder.
    schema_written = False
    if request.tests or request.description:
        schema_path = models_dir / 'schema.yml'
        existing: dict = {}
        if schema_path.exists():
            try:
                existing = _yaml.safe_load(schema_path.read_text()) or {}
            except Exception:
                existing = {}
        existing.setdefault('version', 2)
        models = existing.setdefault('models', [])
        # Replace any existing entry with the same name.
        models = [m for m in models if m.get('name') != name]
        entry: dict = {'name': name}
        if request.description:
            entry['description'] = request.description
        if request.tests:
            # The one real caller (AddDbtModelDialog's "create test" checkbox,
            # checked by default) sends [{name, description, columns: [...]}]
            # -- a pseudo schema.yml model-entry carrying the column-level
            # test spec, meant to be MERGED into this entry's `columns:`, not
            # wrapped under a model-level `tests:` key. Nesting it under
            # `tests:` as a bare passthrough (the previous behavior) wrote a
            # test definition dict with 2 keys where dbt requires exactly 1
            # ("name"/"description"/"columns" alongside each other) --
            # confirmed live: `dbt parse` rejected it and broke the whole
            # dbt project the first time any model was added with the
            # default "create test" checkbox left on.
            merged_columns: list = []
            leftover_tests: list = []
            for t in request.tests:
                if isinstance(t, dict) and 'columns' in t:
                    merged_columns.extend(c for c in t['columns'] if isinstance(c, dict))
                elif isinstance(t, dict):
                    leftover_tests.append(t)
            if merged_columns:
                entry['columns'] = merged_columns
            if leftover_tests:
                entry['tests'] = leftover_tests
        models.append(entry)
        existing['models'] = models
        schema_path.write_text(_yaml.dump(existing, sort_keys=False))
        schema_written = True

    return {
        'success': True,
        'sql_path': Path(os.path.relpath(sql_path, root)).as_posix(),
        'schema_written': schema_written,
    }


class AddDbtModelRemoteRequest(BaseModel):
    dbt_relative_path: str          # the folder of the step that runs the dbt project
    model_name: str
    subfolder: str | None = None
    materialization: str = 'view'
    sql: str


@router.post('/{project_id}/dbt-model/remote', dependencies=[Depends(local_only)])
async def add_dbt_model_remote(project_id: str, request: AddDbtModelRemoteRequest):
    """Like POST /{project_id}/dbt-model, for a dbt project in a repository of its own: opens a pull request there."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    name = request.model_name.strip()
    if not name or not name.replace('_', '').isalnum() or name[0].isdigit():
        raise HTTPException(status_code=400, detail="Model name must be snake_case and start with a letter.")
    root = project_service._get_project_dir(project)
    subfolder = (request.subfolder or '').strip('/')
    if '..' in subfolder.split('/'):
        raise HTTPException(status_code=400, detail="The subfolder must be inside the models folder.")
    text = f"{{{{ config(materialized='{request.materialization.strip() or 'view'}') }}}}\n\n{request.sql.strip()}\n"
    try:
        sent = await dbt_outside.send_model(root, request.dbt_relative_path, '/'.join(x for x in ('models', subfolder, f'{name}.sql') if x), text, name,
                                            about=f"Adds the dbt model `{name}`, written in Dagster Designer.")
    except dbt_outside.OutsideError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {'success': True, 'pr_url': sent['pull_request'], 'branch': sent['branch'], 'base_branch': sent['base_branch'], 'file': sent['file']}


class GitStatusResponse(BaseModel):
    is_git_repo: bool
    branch: str | None = None
    ahead: int = 0
    behind: int = 0
    modified: list[str] = []
    untracked: list[str] = []
    staged: list[str] = []


@router.get('/{project_id}/git/status', response_model=GitStatusResponse)
async def project_git_status(project_id: str, subpath: str | None = None):
    """Git status for a repo inside the project. `subpath` targets a
    specific dbt project directory when there are multiple; defaults to
    the project root. Returns is_git_repo=false with everything empty
    when there's no repo — the UI can hide the commit surface based on
    that."""
    from git import Repo, InvalidGitRepositoryError
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    target = (root / subpath).resolve() if subpath else root
    try:
        repo = Repo(target, search_parent_directories=True)
    except InvalidGitRepositoryError:
        return GitStatusResponse(is_git_repo=False)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to read git repo: {e}")

    try:
        branch = repo.active_branch.name
    except Exception:
        branch = None

    ahead = behind = 0
    try:
        if branch and repo.remotes:
            counts = repo.git.rev_list('--left-right', '--count', f'HEAD...origin/{branch}')
            a, b = counts.split()
            ahead, behind = int(a), int(b)
    except Exception:
        try:  # GitHub doesn't have this branch yet, so all of it is still to be sent
            ahead = int(repo.git.rev_list('--count', 'HEAD'))
        except Exception:
            pass

    modified = [item.a_path for item in repo.index.diff(None)]
    staged = [item.a_path for item in repo.index.diff('HEAD')] if repo.head.is_valid() else []
    untracked = list(repo.untracked_files)
    return GitStatusResponse(
        is_git_repo=True,
        branch=branch,
        ahead=ahead,
        behind=behind,
        modified=modified,
        untracked=untracked,
        staged=staged,
    )


class GitCommitPushRequest(BaseModel):
    subpath: str | None = None
    files: list[str]
    message: str
    token: str | None = None
    push: bool = True
    # When true: commit on a NEW branch off the current one, push that
    # branch, and open a PR against the branch you started on — instead
    # of pushing straight to whatever's currently checked out. Also
    # plays well with Dagster's own GitHub Actions CI template (which
    # runs on PRs / branch deployments), unlike a direct push to main.
    open_pr: bool = False
    pr_title: str | None = None
    branch_name: str | None = None


class GitCommitPushResponse(BaseModel):
    success: bool
    committed_sha: str | None = None
    pushed: bool = False
    detail: str | None = None
    branch: str | None = None
    pr_url: str | None = None


def _owner_repo_from_remote_url(url: str) -> str | None:
    """Extract `owner/repo` from a git remote URL — handles the plain
    https form, one with an embedded token
    (`https://TOKEN@github.com/owner/repo.git`), and the ssh form
    (`git@github.com:owner/repo.git`)."""
    import re
    m = re.search(r'github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?/?$', url)
    if not m:
        return None
    return f"{m.group(1)}/{m.group(2)}"


@router.post('/{project_id}/git/commit-push', response_model=GitCommitPushResponse)
async def project_git_commit_push(project_id: str, request: GitCommitPushRequest):
    """Stage a chosen file list, commit with a message, optionally push
    to the remote — either straight to the current branch, or (with
    `open_pr`) onto a fresh branch with a PR opened against wherever you
    started. Uses a token if provided, else falls back to the same
    stored PAT promotion/create-remote already use — the token itself
    isn't persisted onto the repo's remote URL. Works for both the
    project root repo and any nested cloned dbt repo (via `subpath`)."""
    from git import Repo, InvalidGitRepositoryError, GitCommandError
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    target = (root / request.subpath).resolve() if request.subpath else root
    try:
        repo = Repo(target, search_parent_directories=True)
    except InvalidGitRepositoryError:
        raise HTTPException(status_code=400, detail=f"{target} is not a git repository")

    token = request.token or promotion_config.get_github_token()

    try:
        # Without files it only sends what was committed before, like the versions Designer keeps of an agent.
        if not request.files and not (request.push and repo.remotes and repo.head.is_valid()):
            raise HTTPException(status_code=400, detail="No files to commit")

        base_branch: str | None = None
        branch_name: str | None = None
        if request.open_pr:
            if not request.push:
                raise HTTPException(status_code=400, detail="open_pr requires push=true")
            if not token:
                raise HTTPException(status_code=400, detail="No GitHub token configured. Add one in settings or paste one here.")
            base_branch = repo.active_branch.name
            import time as _time
            branch_name = request.branch_name or f"designer/update-{_time.strftime('%Y%m%d-%H%M%S')}"
            repo.git.checkout('-b', branch_name)

        # Stage everything the caller asked for. Files are paths
        # relative to the repo root; both existing and untracked land
        # in the index with `add`.
        if request.files:
            repo.index.add(request.files)
            if request.push and target == root and (root / ".github/workflows/dagster-plus-deploy.yml").exists():  # GitHub publishes what is sent
                from ..services import github_publish
                if await asyncio.to_thread(github_publish.pack_again, root):
                    repo.index.add([str(root / "pyproject.toml")])
            commit = repo.index.commit(request.message or 'Update from Dagster Designer')
        else:
            commit = repo.head.commit

        pushed = False
        pr_url: str | None = None
        if request.push and repo.remotes:
            origin = repo.remote(name='origin')
            push_branch = branch_name or repo.active_branch.name
            plain_url = origin.url
            # The token goes in for the push only: left in the address it would sit in .git/config in the clear.
            with_token = token and plain_url.startswith('https://github.com/')
            try:
                if with_token:
                    origin.set_url(plain_url.replace('https://', f'https://{token}@', 1))
                origin.push(refspec=f'{push_branch}:{push_branch}', set_upstream=True).raise_if_error()
            finally:
                if with_token:
                    origin.set_url(plain_url)
            pushed = True

            if request.open_pr:
                owner_repo = _owner_repo_from_remote_url(origin.url)
                if not owner_repo:
                    raise HTTPException(status_code=500, detail=f"Couldn't parse owner/repo from remote URL")
                async with httpx.AsyncClient(timeout=30.0) as client:
                    r = await client.post(
                        f"https://api.github.com/repos/{owner_repo}/pulls",
                        headers={
                            "Authorization": f"Bearer {token}",
                            "Accept": "application/vnd.github+json",
                            "X-GitHub-Api-Version": "2022-11-28",
                        },
                        json={
                            "title": request.pr_title or request.message or "Update from Dagster Designer",
                            "body": f"{request.message}\n\n---\n_Opened from Dagster Designer._",
                            "head": branch_name,
                            "base": base_branch,
                        },
                    )
                if r.status_code >= 300:
                    raise HTTPException(status_code=502, detail=f"GitHub PR create failed ({r.status_code}): {r.text[:400]}")
                pr_url = r.json().get("html_url")

        return GitCommitPushResponse(
            success=True,
            committed_sha=commit.hexsha[:12],
            pushed=pushed,
            branch=branch_name or (repo.active_branch.name if pushed else None),
            pr_url=pr_url,
        )
    except GitCommandError as e:
        detail = str(e).replace(token, "***") if token else str(e)
        raise HTTPException(status_code=500, detail=f"git failed: {detail}")


class GitCreateRemoteRequest(BaseModel):
    subpath: str | None = None
    repo_name: str
    private: bool = True
    token: str | None = None


class GitCreateRemoteResponse(BaseModel):
    success: bool
    repo_url: str
    html_url: str
    created: bool
    detail: str | None = None


async def _empty_repository(client: httpx.AsyncClient, headers: dict, name: str, private: bool) -> dict:
    """The repository somebody made for this project. One with something in it is another project's. Without one, 428 with the
    page that makes it, filled in."""
    try:
        me = await client.get("https://api.github.com/user", headers=headers)
        owner = me.json().get("login", "") if me.status_code == 200 else ""
        there = await client.get(f"https://api.github.com/repos/{owner}/{name}", headers=headers)
        if there.status_code == 200:
            branches = await client.get(f"https://api.github.com/repos/{owner}/{name}/branches", headers=headers)
            if branches.status_code == 200 and branches.json() == []:
                return there.json()
            raise HTTPException(status_code=400 if branches.status_code == 200 else 502, detail=f"There is already a repository called '{name}' on GitHub, with something in it. "
                                "Empty it or delete it there, or give this project another name.")
    except httpx.HTTPError as e:
        raise HTTPException(status_code=502, detail=f"Network error contacting GitHub: {e}")
    page = "https://github.com/new?" + urlencode({"owner": owner, "name": name, "visibility": "private" if private else "public"})
    raise HTTPException(status_code=428, detail=f"This GitHub sign-in may not make a new repository. Make an empty one called '{name}' (no README) and try again: {page}")


@router.post('/{project_id}/git/create-remote', response_model=GitCreateRemoteResponse)
async def project_git_create_remote(project_id: str, request: GitCreateRemoteRequest):
    """Create a GitHub repo (or reuse one of the same name the token
    already owns) and wire it up as `origin`. Inits the local repo
    first if it doesn't have one yet, so this also covers a
    from-scratch project that predates git auto-init, or any project
    that just never had a repo (e.g. imported without one)."""
    from git import Repo, InvalidGitRepositoryError
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    target = (root / request.subpath).resolve() if request.subpath else root
    if not request.repo_name.strip():
        raise HTTPException(status_code=400, detail="repo_name is required")

    try:
        Repo(target, search_parent_directories=True)
    except InvalidGitRepositoryError:
        git_service.init_repo(target)

    token = request.token or promotion_config.get_github_token()
    if not token:
        raise HTTPException(status_code=400, detail="No GitHub token configured. Add one in settings or paste one here.")

    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    async with httpx.AsyncClient(timeout=15) as client:
        try:
            r = await client.post(
                "https://api.github.com/user/repos",
                headers=headers,
                json={"name": request.repo_name, "private": request.private},
            )
        except httpx.HTTPError as e:
            raise HTTPException(status_code=502, detail=f"Network error contacting GitHub: {e}")

        created = True
        if r.status_code == 201:
            data = r.json()
        elif r.status_code == 422:
            # Name collision -- most likely this is a retry against a
            # repo the same token already created. Reuse it as origin
            # instead of failing outright.
            created = False
            user_r = await client.get("https://api.github.com/user", headers=headers)
            if user_r.status_code != 200:
                raise HTTPException(status_code=502, detail=f"'{request.repo_name}' already exists on GitHub and the owner couldn't be resolved to reuse it.")
            owner = user_r.json().get("login")
            existing_r = await client.get(f"https://api.github.com/repos/{owner}/{request.repo_name}", headers=headers)
            if existing_r.status_code != 200:
                raise HTTPException(status_code=422, detail=f"'{request.repo_name}' already exists and isn't accessible with this token.")
            data = existing_r.json()
        elif r.status_code == 401:
            raise HTTPException(status_code=401, detail="GitHub rejected the token.")
        elif r.status_code in (403, 404):
            # Signed in, but not allowed to make repositories: Designer's GitHub app doesn't ask for that, as GitHub only gives it
            # together with deleting them. The person makes an empty one, and it is used here.
            data = await _empty_repository(client, headers, request.repo_name, request.private)
        else:
            raise HTTPException(status_code=502, detail=f"GitHub returned {r.status_code}: {r.text[:200]}")

    remote_url = data["clone_url"]
    try:
        git_service.set_remote(target, remote_url)
    except ValueError as e:
        raise HTTPException(status_code=500, detail=str(e))

    return GitCreateRemoteResponse(
        success=True,
        repo_url=remote_url,
        html_url=data.get("html_url", remote_url),
        created=created,
        detail=None if created else "Repo already existed on GitHub -- reused it as origin.",
    )


class PublishThroughGitHubRequest(BaseModel):
    organization: str
    region: str = "us"
    # Blank = the signed-in Dagster+ account's token, when it's for this organization.
    api_token: str = ""
    deployment: str
    location_name: str
    replace: bool = False
    send_keys: bool = False


@router.get('/{project_id}/publish-github')
async def publish_ways(project_id: str):
    """How this project can go to Dagster+ from here, and whether GitHub deploys it already."""
    from ..services import github_publish
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    return {"directly": github_publish.can_deploy_from_here(), "set_up": (root / github_publish.WORKFLOW).exists()}


@router.get('/{project_id}/ready-for-plus')
async def ready_for_plus(project_id: str):
    """What works here but won't on Dagster+, such as a file outside the project."""
    from ..services import plus_ready
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return {"findings": await asyncio.to_thread(plus_ready.check, project_service._get_project_dir(project))}


class FixForPlusRequest(BaseModel):
    id: str


@router.post('/{project_id}/ready-for-plus/fix')
async def fix_for_plus(project_id: str, request: FixForPlusRequest):
    """Copy a file or folder into the project and point the step to it there."""
    from ..services import plus_ready
    from .templates_registry import UpdateComponentAttributesRequest, update_component_instance_attributes
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    try:
        step, settings, now_at = await asyncio.to_thread(plus_ready.fix, project_service._get_project_dir(project), request.id)
    except LookupError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except OSError as e:
        raise HTTPException(status_code=400, detail=f"It couldn't be copied: {e.strerror or e}")
    await update_component_instance_attributes(step, UpdateComponentAttributesRequest(project_id=project_id, attributes=settings))
    return {"step": step, "now_at": now_at}


class FixAllForPlusRequest(BaseModel):
    steps: list[str] | None = None  # only for these, such as the ones that were just added


@router.post('/{project_id}/ready-for-plus/fix-all')
async def fix_all_for_plus(project_id: str, request: FixAllForPlusRequest | None = None):
    """The same for everything that can be copied, with one check at the end. All of it, or nothing is changed."""
    from ..services import plus_ready
    from ..services.asset_introspection_service import asset_introspection_service
    from .templates_registry import UpdateComponentAttributesRequest, update_component_instance_attributes
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    root = project_service._get_project_dir(project)
    only = request.steps if request else None
    found = [f for f in await asyncio.to_thread(plus_ready.check, root) if f["fix"] and (only is None or f["step"] in only)]
    if not found:
        return {"steps": []}
    before: dict[Path, str] = {}
    now: dict[str, dict] = {}

    def undo() -> None:
        for path, text in before.items():
            path.write_text(text, encoding="utf-8")
        project_service.update_project(project_id, ProjectUpdate(components=project.components))
    try:
        for finding in found:
            step, settings, _ = await asyncio.to_thread(plus_ready.fix, root, finding["id"], finding)
            for path in (*root.glob(f"src/*/defs/{step}/defs.yaml"), *root.glob(f"*/defs/{step}/defs.yaml")):
                before.setdefault(path, path.read_text(encoding="utf-8"))
            now[step] = (await update_component_instance_attributes(step, UpdateComponentAttributesRequest(project_id=project_id, attributes=settings, check=False)))["attributes"]
        project_service.update_project(project_id, ProjectUpdate(components=[c.model_copy(update={"attributes": now[c.id]}) if c.id in now else c for c in project.components]))
        ok, error = await asset_introspection_service.validate_project_defs_async(project)
        if not ok:
            raise HTTPException(status_code=400, detail=f"With the copies, the project didn't load, so its steps are as they were:\n\n{error}")
    except LookupError as e:
        undo()
        raise HTTPException(status_code=409, detail=str(e))
    except OSError as e:
        undo()
        raise HTTPException(status_code=400, detail=f"It couldn't be copied: {e.strerror or e}")
    except HTTPException:
        undo()
        raise
    return {"steps": list(now)}


class KeepOnlineRequest(BaseModel):
    changes: dict[str, dict]  # the settings to change, by step
    items: list[dict] = []  # steps to add, as install-batch takes them
    needs_version: str  # the library whose steps open a storage connection


@router.post('/{project_id}/ready-for-plus/keep-online')
async def keep_online_for_plus(project_id: str, request: KeepOnlineRequest):
    """What the project makes goes to cloud storage: other settings for the steps that make it, and the steps that copy. All of it, or nothing."""
    from ..services.asset_introspection_service import asset_introspection_service
    from ..services.component_dependencies import ensure_package_provides
    from .templates_registry import (BatchInstallItem, BatchInstallRequest, UpdateComponentAttributesRequest, _latest_library_release,
                                     install_components_batch, update_component_instance_attributes)
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if missing := [s for s in request.changes if s not in {c.id for c in project.components}]:
        raise HTTPException(status_code=409, detail=f"{missing[0]} isn't in the project any more. Check again.")
    root = project_service._get_project_dir(project)
    up = await asyncio.to_thread(ensure_package_provides, root, "object_store_copy_asset", at_least=request.needs_version,
                                 latest=await _latest_library_release(request.needs_version))
    if up["blocked"] or up["failed"]:
        raise HTTPException(status_code=409, detail=f"This needs a newer component library. {up['blocked'] or up['failed']}")
    before: dict[Path, str] = {}
    now: dict[str, dict] = {}

    def undo() -> None:
        for path, text in before.items():
            path.write_text(text, encoding="utf-8")
        project_service.update_project(project_id, ProjectUpdate(components=project.components))
    try:
        for step, settings in request.changes.items():
            for path in (*root.glob(f"src/*/defs/{step}/defs.yaml"), *root.glob(f"*/defs/{step}/defs.yaml")):
                before.setdefault(path, path.read_text(encoding="utf-8"))
            now[step] = (await update_component_instance_attributes(step, UpdateComponentAttributesRequest(project_id=project_id, attributes=settings, check=False)))["attributes"]
        project_service.update_project(project_id, ProjectUpdate(components=[c.model_copy(update={"attributes": now[c.id]}) if c.id in now else c for c in project.components]))
        if request.items:
            done = await install_components_batch(BatchInstallRequest(project_id=project_id, items=[BatchInstallItem(**i) for i in request.items]))
            failed = next((r for r in done["results"] if not r["ok"]), None)
            ok, error = not (done["rolled_back"] or failed or not done["ok"]), done["error"] or done["validation_error"] or (failed or {}).get("error")
        else:
            ok, error = await asset_introspection_service.validate_project_defs_async(project)
        if not ok:
            raise HTTPException(status_code=400, detail=f"With cloud storage, the project didn't load, so its steps are as they were:\n\n{error}")
    except Exception:
        undo()
        raise
    return {"steps": list(now), "added": [i["instance_name"] for i in request.items]}


@router.post('/{project_id}/publish-github')
async def publish_through_github(project_id: str, request: PublishThroughGitHubRequest):
    """Save the project to GitHub with a workflow that deploys it to Dagster+ Serverless, now and at every later save."""
    from ..services import github_publish, mcp_tools
    from ..services.dagster_plus_token import account_token_for
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    org = request.organization.strip()
    token = request.api_token.strip() or account_token_for(org)
    if not token:
        raise HTTPException(status_code=400, detail=f"Paste a Dagster+ API token, or sign in to Dagster+ as {org}.")
    try:
        return await github_publish.publish(project, org, "eu" if request.region == "eu" else "us", token, request.deployment.strip(),
                                            request.location_name.strip(), replace=request.replace, send_keys=request.send_keys)
    except github_publish.LocationTaken as e:
        raise HTTPException(status_code=409, detail=str(e))
    except (github_publish.PublishError, mcp_tools.ToolError) as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get('/{project_id}/publish-github/progress')
async def publish_progress(project_id: str, repository: str, commit: str, organization: str = "", region: str = "us", deployment: str = "",
                           code_location: str = ""):
    from ..services import github_publish
    from ..services.dagster_plus_token import account_token_for
    try:
        now = await github_publish.progress(repository, commit)
        token = account_token_for(organization) if now["state"] == "failed" and organization and deployment else None
        if token:
            now.update(await github_publish.on_dagster_plus(organization, "eu" if region == "eu" else "us", token, deployment, code_location, commit))
        return now
    except github_publish.PublishError as e:
        raise HTTPException(status_code=400, detail=str(e))


class PublishLocalServerlessRequest(BaseModel):
    organization: str
    # Blank = the signed-in Dagster+ account's token, when it's for this organization.
    api_token: str = ""
    deployment: str
    location_name: str | None = None


class PublishLocalServerlessResponse(BaseModel):
    location_name: str
    deployment: str
    log_tail: list[str]


@router.post('/{project_id}/publish-serverless', response_model=PublishLocalServerlessResponse)
async def publish_local_project_serverless(project_id: str, request: PublishLocalServerlessRequest):
    """Publish a plain local project straight to a Dagster+ Serverless
    deployment, skipping git entirely — the local-project counterpart
    to designer-loc's sandbox publish (POST
    /projects/{id}/designer-loc/publish-serverless), which only applies
    to Dagster+-connected projects. A local project has no stored
    org/token/deployment, so this takes them as input instead."""
    api_token = request.api_token.strip()
    if not api_token:
        from ..services.dagster_plus_token import account_token_for
        api_token = account_token_for(request.organization) or ""
        if not api_token:
            raise HTTPException(status_code=400, detail=f"Paste a Dagster+ API token, or sign in to Dagster+ as {request.organization.strip()}.")
    try:
        return await project_service.publish_local_project_serverless(
            project_id,
            request.organization.strip(),
            api_token,
            request.deployment.strip(),
            request.location_name.strip() if request.location_name else None,
        )
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))
