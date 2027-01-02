"""REST API for Designer drafts.

A draft is an authored `AppManagedComponent`-shaped record targeting a
specific code location, held safely outside the target location's
runtime state until the user promotes it via PR.
"""

import re

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from ..services import connection_form
from ..services import drafts_service
from ..services import promotion_service
from ..services import plus_change
from ..services import promotion_config
from ..services.dagster_plus_client import DagsterPlusError
from ..services.project_service import project_service
from ..services.dagster_plus_token import project_token as project_dagster_plus_token


router = APIRouter(prefix="/projects/{project_id}/drafts", tags=["drafts"])


class DraftPiece(BaseModel):
    """One of several library components that go together."""
    component_id: str
    name: str
    attributes: dict
    # The oldest component library that knows these settings.
    needs_version: str | None = Field(default=None, pattern=r"^\d+(\.\d+){1,3}$")


class CreateDraftBody(BaseModel):
    location_name: str
    component_type: str
    attributes: str
    deployment_name: str | None = None
    component_id: str | None = None
    title: str | None = None
    pieces: list[DraftPiece] = []


class UpdateDraftBody(BaseModel):
    attributes: str | None = None


def _require_project(project_id: str):
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def _no_secrets(*settings) -> None:
    """A draft ends up on GitHub, where everybody with access to the repository can read it."""
    found = connection_form.typed_secrets(*settings)
    if found:
        raise HTTPException(status_code=400, detail=f"{' and '.join(found)} would be readable by everyone who can see the repository. Save it as a key first (Connections, then Saved keys) and choose that key here.")


@router.get("")
async def list_endpoint(project_id: str):
    _require_project(project_id)
    return {"drafts": [d.model_dump() for d in drafts_service.list_drafts(project_id)]}


@router.post("")
async def create_endpoint(project_id: str, body: CreateDraftBody):
    _require_project(project_id)
    _no_secrets(body.attributes, *(p.attributes for p in body.pieces))
    draft = drafts_service.create_draft(
        project_id=project_id,
        location_name=body.location_name,
        component_type=body.component_type,
        attributes=body.attributes,
        deployment_name=body.deployment_name,
        component_id=body.component_id,
        title=body.title,
        pieces=[p.model_dump(exclude_none=True) for p in body.pieces],
    )
    return draft.model_dump()


@router.patch("/{draft_id}")
async def update_endpoint(project_id: str, draft_id: str, body: UpdateDraftBody):
    _require_project(project_id)
    _no_secrets(body.attributes or "")
    draft = drafts_service.update_draft(
        project_id=project_id,
        draft_id=draft_id,
        attributes=body.attributes,
    )
    if draft is None:
        raise HTTPException(status_code=404, detail="Draft not found")
    return draft.model_dump()


@router.delete("/{draft_id}")
async def delete_endpoint(project_id: str, draft_id: str):
    _require_project(project_id)
    ok = drafts_service.delete_draft(project_id, draft_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Draft not found")
    return {"ok": True}


@router.get("/{draft_id}/promote-info")
async def promote_info(project_id: str, draft_id: str):
    """Preflight — surface where a promotion would land (repo, base
    branch, target file path). Enables the UI to preview + gate the
    Promote button without executing anything."""
    project = _require_project(project_id)
    draft = drafts_service.get_draft(project_id, draft_id)
    if draft is None:
        raise HTTPException(status_code=404, detail="Draft not found")
    org = project.dagster_plus_org or ""
    home, why_not = None, None
    try:
        home = await plus_change.home_of(project, draft.location_name, draft.deployment_name)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        why_not = str(e)
    return {
        "available": home is not None and bool(promotion_config.get_github_token()),
        "mapping": home and {"owner_repo": home.owner_repo, "default_branch": home.default_branch, "defs_subdir": home.defs_subdir},
        "why_not": why_not,
        # For the "where should this pull request go?" prompt when there's no mapping yet.
        "org": org,
        "location_name": draft.location_name,
        "has_token": bool(promotion_config.get_github_token()),
        "suggested_repo": getattr(project, "git_repo", None) or None,
        "status": draft.status,
        "promoted_pr_url": draft.promoted_pr_url,
    }


@router.get("/{draft_id}/progress")
async def progress(project_id: str, draft_id: str):
    """How the draft's pull request is doing, up to its branch deployment on Dagster+."""
    project = _require_project(project_id)
    draft = drafts_service.get_draft(project_id, draft_id)
    pull = re.match(r"https://github\.com/([^/]+/[^/]+)/pull/(\d+)", (draft.promoted_pr_url if draft else None) or "")
    if not pull:
        raise HTTPException(status_code=404, detail="This draft has no pull request.")
    try:
        return await plus_change.progress(project, draft.location_name, pull[1], int(pull[2]))
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{draft_id}/promote")
async def promote_endpoint(project_id: str, draft_id: str):
    """Land the draft as a PR against the customer's repo. Idempotent
    only in the sense that re-running produces a new branch + new PR —
    we don't reuse in-flight ones. Returns the PR URL."""
    project = _require_project(project_id)
    draft = drafts_service.get_draft(project_id, draft_id)
    if draft is None:
        raise HTTPException(status_code=404, detail="Draft not found")
    if not project.is_dagster_plus:
        raise HTTPException(status_code=400, detail="Promotion is only meaningful for Dagster+ drafts.")
    _no_secrets(draft.attributes, *(p.get("attributes") for p in draft.pieces))
    org = project.dagster_plus_org or ""
    token = project_dagster_plus_token(project)
    try:
        result = await promotion_service.promote_draft(project_id, draft, org, token)
    except (RuntimeError, DagsterPlusError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    plus_change.see_through(project, draft.location_name, result["pr_url"])
    return result
