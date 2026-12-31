"""Genie planning API — natural-language → asset graph diff."""

from __future__ import annotations

import asyncio
import json
import os
from typing import Any, Literal

from dotenv import set_key, unset_key
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..core.config import settings
from ..services.genie_service import (
    _SCOPE_COMPONENT_ID_RESOLVERS,
    DEFAULT_MODEL,
    GenieError,
    timezone_note,
    fetch_manifest,
    plan,
)
from ..services import ai_program, claude_code_planner, dagster_ai_service, genie_plan_fixes, ingestion_assistant, llm_endpoints, project_context
from ..services.project_service import project_service
from .assets import get_known_schemas

router = APIRouter(prefix="/ai", tags=["ai"])

# settings.data_dir, NOT a path relative to this file. A path relative to
# this file resolves inside the packaged app's Resources/backend/ (or
# wherever this specific build's source lives) -- fine for a stable dev
# checkout, but `tauri build` regenerates that directory from scratch on
# every rebuild, SILENTLY WIPING any saved API key/workspace ID. Confirmed
# live: a real saved ANTHROPIC_API_KEY + ANTHROPIC_WORKSPACE_ID vanished
# after a routine rebuild+reinstall mid-session, forcing the user to
# re-enter them. data_dir already exists for exactly this reason --
# main.rs's own comment on it: "backend-internal working state... goes
# under Tauri's app-data dir, which survives rebuilds, reinstalls, and app
# updates." Same file main.py loads at startup (see its own comment).
_ENV_PATH = settings.data_dir / ".env"


class AiProvidersStatus(BaseModel):
    openai_available: bool
    anthropic_available: bool
    any_available: bool
    # Whether ANTHROPIC_WORKSPACE_ID is set -- only relevant for Anthropic
    # keys that are org-level rather than scoped to a single workspace (see
    # the anthropic-workspace-id header logic in genie_service.py /
    # dagster_ai_service.py). Most keys don't need this, so it's surfaced
    # as informational status, never required for anthropic_available.
    anthropic_workspace_id_configured: bool = False
    # Claude Code (the CLI), used as a planner without any API key. Installed = the `claude` binary was found;
    # enabled = the person turned it on in Settings.
    claude_code_installed: bool = False
    claude_code_version: str | None = None
    claude_code_enabled: bool = False
    # From `claude auth status`: False = installed but not signed in, so planning with it would fail. None = unknown.
    claude_code_signed_in: bool | None = None
    # A local / self-hosted OpenAI-compatible server (Ollama, LM Studio, vLLM, ...). `local_base_url` and `local_model` are
    # echoed back (not secret) so Settings can show what's configured; the optional key never is.
    local_available: bool = False
    local_base_url: str = ""
    local_model: str = ""
    local_api_key_configured: bool = False
    local_prefer: bool = False
    # The other programs that can take Claude Code's place (ai_program.OTHERS). At most one of them all is on.
    other_programs: list[dict[str, Any]] = []


def _providers_status(refresh: bool = False) -> AiProvidersStatus:
    openai = bool(os.getenv("OPENAI_API_KEY"))
    anthropic = bool(os.getenv("ANTHROPIC_API_KEY"))
    local = llm_endpoints.local_available()
    cc = claude_code_planner.status(refresh)
    return AiProvidersStatus(
        openai_available=openai,
        anthropic_available=anthropic,
        any_available=openai or anthropic or local or (cc["installed"] and cc["enabled"] and cc["signed_in"] is not False)
        or (not cc["enabled"] and ai_program.preferred()),
        claude_code_installed=cc["installed"],
        claude_code_version=cc["version"],
        claude_code_enabled=cc["enabled"],
        claude_code_signed_in=cc["signed_in"],
        anthropic_workspace_id_configured=bool(os.getenv("ANTHROPIC_WORKSPACE_ID")),
        local_available=local,
        local_base_url=os.getenv("LOCAL_LLM_BASE_URL", "").strip(),
        local_model=llm_endpoints.local_default_model(),
        local_api_key_configured=bool(os.getenv("LOCAL_LLM_API_KEY", "").strip()),
        local_prefer=llm_endpoints.prefers_local(),
        other_programs=ai_program.status(refresh),
    )


@router.get("/providers", response_model=AiProvidersStatus)
async def ai_providers_status(refresh: bool = False) -> AiProvidersStatus:
    """Report which LLM providers have their API keys configured. The
    frontend uses this to hide models the user can't reach and to show
    setup instructions when nothing's configured. `refresh` re-checks the Claude Code sign-in instead of using the
    last minute's answer (the AI bar's "Check again" after someone signs in)."""
    import asyncio

    return await asyncio.to_thread(_providers_status, refresh)  # runs the Claude Code CLI: seconds when cold


class SetAiKeysRequest(BaseModel):
    # Omit a field to leave that key untouched; pass an empty string to
    # clear it. Distinguishing "omitted" from "empty" is why these are
    # plain optional strings rather than defaulting to "".
    openai_api_key: str | None = None
    anthropic_api_key: str | None = None
    # Only needed for an Anthropic key that isn't scoped to a single
    # workspace -- such a key 400s on every request with "This API key is
    # not scoped to a workspace... must include the anthropic-workspace-id
    # header". Find the workspace ID in the Anthropic console under
    # Settings > Workspaces.
    anthropic_workspace_id: str | None = None
    # Local server: a URL (empty clears it), default model, optional key, and "prefer for Dagster AI chat" ("1"/"0").
    local_base_url: str | None = None
    local_model: str | None = None
    local_api_key: str | None = None
    local_prefer: bool | None = None
    # False = apply to the running backend only, without writing the .env file. The desktop app uses it for keys it has just put
    # in the OS keychain, so they are never saved in plain text (it passes them to the backend at launch instead).
    persist: bool = True


@router.post("/keys", response_model=AiProvidersStatus)
async def set_ai_keys(request: SetAiKeysRequest) -> AiProvidersStatus:
    """Save API key(s) to backend/.env AND apply them to the running
    process immediately via os.environ, so — unlike the old "edit backend/
    .env and restart the backend" instructions — no restart is needed.
    Every place that reads these keys does so lazily via os.getenv() at
    call time, so this takes effect on the very next AI request."""
    _ENV_PATH.parent.mkdir(parents=True, exist_ok=True)
    _ENV_PATH.touch(exist_ok=True)

    for env_var, value in (
        ("OPENAI_API_KEY", request.openai_api_key),
        ("ANTHROPIC_API_KEY", request.anthropic_api_key),
        ("ANTHROPIC_WORKSPACE_ID", request.anthropic_workspace_id),
        ("LOCAL_LLM_BASE_URL", request.local_base_url),
        ("LOCAL_LLM_MODEL", request.local_model),
        ("LOCAL_LLM_API_KEY", request.local_api_key),
        ("LOCAL_LLM_PREFER", None if request.local_prefer is None else ("1" if request.local_prefer else "")),
    ):
        if value is None:
            continue
        value = value.strip()
        if value:
            if request.persist:
                set_key(str(_ENV_PATH), env_var, value)
            os.environ[env_var] = value
        else:
            if request.persist:
                unset_key(str(_ENV_PATH), env_var)
            os.environ.pop(env_var, None)

    return await ai_providers_status()


class ClaudeCodeSettingRequest(BaseModel):
    enabled: bool


@router.post("/claude-code", response_model=AiProvidersStatus)
async def set_claude_code(request: ClaudeCodeSettingRequest) -> AiProvidersStatus:
    """Turn "plan with my Claude Code install" on or off (saved with the API keys, applied immediately)."""
    return await _choose_program("claude" if request.enabled else None)


async def _choose_program(program: str | None) -> AiProvidersStatus:
    _ENV_PATH.parent.mkdir(parents=True, exist_ok=True)
    _ENV_PATH.touch(exist_ok=True)
    for key, value in ai_program.settings_for(program).items():
        set_key(str(_ENV_PATH), key, value)
        os.environ[key] = value
    return await ai_providers_status()


class AiProgramRequest(BaseModel):
    program: Literal["claude", "codex", "vibe", "opencode", "agy", "pi"] | None = None


@router.post("/program", response_model=AiProvidersStatus)
async def set_ai_program(request: AiProgramRequest) -> AiProvidersStatus:
    """Which AI program Designer's own AI uses: Claude Code, one of the others, or none. Saved, and used right away."""
    return await _choose_program(request.program)


@router.post("/program/{program}/sign-in", response_model=AiProvidersStatus)
async def sign_in_to_ai_program(program: Literal["codex", "vibe", "opencode", "agy", "pi"], http: Request) -> AiProvidersStatus:
    """Open the program's own sign-in page in this computer's browser and choose it. The page asks /providers?refresh=true until it is signed in."""
    from .mcp_server import require_local

    require_local(http)
    try:
        await asyncio.to_thread(ai_program.start_sign_in, program)
    except GenieError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return await _choose_program(program)


@router.post("/claude-code/sign-in", response_model=AiProvidersStatus)
async def sign_in_to_claude_code(http: Request) -> AiProvidersStatus:
    """Open Claude's sign-in page in this computer's browser, and turn Claude Code on. The page asks /providers?refresh=true until it is signed in."""
    from .mcp_server import require_local

    require_local(http)
    try:
        await asyncio.to_thread(claude_code_planner.start_sign_in)
    except GenieError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return await set_claude_code(ClaudeCodeSettingRequest(enabled=True))


class LocalModelsResponse(BaseModel):
    models: list[str] = []
    error: str | None = None


@router.get("/local/models", response_model=LocalModelsResponse)
async def local_models(base_url: str | None = None) -> LocalModelsResponse:
    """Models the local server reports (OpenAI-compatible `GET /v1/models`; Ollama and LM Studio both serve it), so Settings
    can offer a list instead of making someone type `llama3.1:70b` from memory. `base_url` lets Settings test a URL before saving."""
    import httpx

    base = llm_endpoints.normalize_base_url(base_url) if base_url else llm_endpoints.local_base_url()
    if not base:
        return LocalModelsResponse(error="Enter your local server's URL first.")
    headers = {}
    # The saved key belongs to the saved address: never send it to another one that is only being tried.
    same = httpx.URL(base).host == httpx.URL(llm_endpoints.local_base_url() or base).host
    key = os.getenv("LOCAL_LLM_API_KEY", "").strip() if same else ""
    if key:
        headers["Authorization"] = f"Bearer {key}"
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            r = await client.get(f"{base}/models", headers=headers)
    except httpx.HTTPError as e:
        return LocalModelsResponse(error=f"Couldn't reach {base} ({type(e).__name__}). Is the server running?")
    # Google says 400 to a wrong key, and "not found" when there is none.
    no_key = r.status_code == 404 and not key and "generativelanguage.googleapis.com" in base
    if no_key or r.status_code in (401, 403) or (r.status_code == 400 and "api key" in r.text.lower()):
        return LocalModelsResponse(error="This one needs an API key. Fill it in below, save, then look again.")
    if r.status_code != 200:
        return LocalModelsResponse(error=f"{base}/models answered {r.status_code}.")
    try:
        ids = sorted({m["id"].removeprefix("models/") for m in (r.json().get("data") or []) if isinstance(m, dict) and m.get("id")})
    except ValueError:
        return LocalModelsResponse(error="The server's model list wasn't valid JSON.")
    return LocalModelsResponse(models=ids)


class DetectedLocalServer(BaseModel):
    name: str
    base_url: str
    models: list[str] = []


class DetectLocalResponse(BaseModel):
    servers: list[DetectedLocalServer] = []


@router.get("/local/detect", response_model=DetectLocalResponse)
async def detect_local() -> DetectLocalResponse:
    """Local model servers already running on this machine (Ollama, LM Studio, ...), so first-run setup can offer them in one click."""
    return DetectLocalResponse(servers=[DetectedLocalServer(**s) for s in await llm_endpoints.detect_local_servers()])


class GeniePlanRequest(BaseModel):
    task: str
    existing_assets: list[dict[str, Any]] | None = None
    model: str | None = None
    previous_plan: list[dict[str, Any]] | None = None
    refinement: str | None = None
    # Optional: when set, the backend fills each existing_asset's `columns`
    # and `dtypes` from the known-schemas cache before planning. Cheaper
    # than the frontend having to fetch schemas per-asset.
    project_id: str | None = None
    # Optional: restricts planning to a fixed, small component-id pool
    # instead of catalog-wide prefiltering -- see plan()'s `scope` param.
    # Currently just "agents_pipelines" (the AI/ML page's scoped "describe
    # your agent" flow).
    scope: str | None = None
    # The browser's IANA time zone, so a named time ("every morning at 7") is scheduled in local time, not UTC.
    timezone: str | None = None
    # Real multi-turn conversation: [{role: "user"|"assistant", content},
    # ...], ending in the newest user message. When sent, REPLACES
    # previous_plan/refinement -- see plan()'s `history` param docstring.
    # Optional/backward compatible: a caller that doesn't send this keeps
    # getting the previous_plan/refinement reconstruction unchanged.
    history: list[dict[str, str]] | None = None


class GeniePickResponse(BaseModel):
    component_type: str
    asset_name: str
    upstream_asset_names: list[str]
    config: dict[str, Any]
    reason: str
    action: str = "add"
    # The component's human name ("CSV File Reader"); "" from an older planner.
    display_name: str = ""


class GenieClarifyingQuestionResponse(BaseModel):
    question: str
    options: list[str] | None = None


class RequiredResourceResponse(BaseModel):
    component_id: str
    resource_key: str
    reason: str = ""
    needed_by: str = ""
    installed: bool | None = None


class GeniePlanResponse(BaseModel):
    picks: list[GeniePickResponse]
    task: str
    model_used: str
    tokens_prompt: int
    tokens_completion: int
    notes: list[str]
    # Prompt tokens read from the prompt cache (Claude Code), not counted in tokens_prompt.
    tokens_cached: int = 0
    # None means the plan is complete and ready to apply.
    clarifying_question: GenieClarifyingQuestionResponse | None = None
    # Resources the plan refers to (e.g. the context receipt store); each is installed from the Resources tab.
    # `installed` is only filled when the request carried a project_id.
    requires_resources: list[RequiredResourceResponse] = []
    # One or two plain sentences about the whole plan, for the top of the plan card. "" when there are no picks.
    summary: str = ""


@router.post("/plan", response_model=GeniePlanResponse)
async def genie_plan(req: GeniePlanRequest) -> GeniePlanResponse:
    """Plan a set of asset picks from a natural-language task."""
    # Enrich existing_assets with cached column schemas so the LLM knows
    # what columns are actually available for each already-materialized
    # asset. Only fills in columns/dtypes we've seen from a real preview —
    # nothing invented.
    existing = list(req.existing_assets or [])
    if req.project_id:
        known = get_known_schemas(req.project_id)
        for a in existing:
            name = a.get("name")
            if name and name in known:
                a.setdefault("columns", known[name].get("columns"))
                a.setdefault("dtypes", known[name].get("dtypes"))
        try:
            genie_plan_fixes.fill_columns_from_files(req.project_id, existing)
        except Exception as e:  # best effort: planning works without it
            print(f"[genie] couldn't read source columns: {e}")

    try:
        if claude_code_planner.is_program_model(req.model):
            project = project_service.get_project(req.project_id) if req.project_id else None
            project_dir = None
            if project:
                project_dir = settings.projects_dir / (project.directory_name or project.id)
            result = await claude_code_planner.plan(
                req.task, existing, project_dir, history=req.history, model=req.model, project_id=req.project_id, scope=req.scope,
                timezone=req.timezone,
            )
        else:
            project_dir = None
            if req.project_id and (proj := project_service.get_project(req.project_id)):
                project_dir = settings.projects_dir / (proj.directory_name or proj.id)
            result = await plan(
                task=req.task,
                project_context=timezone_note(req.timezone) + await project_context.gather_context(req.task, project_dir, req.project_id, existing, req.scope),
                existing_assets=existing,
                model=req.model or DEFAULT_MODEL,
                previous_plan=req.previous_plan,
                refinement=req.refinement,
                scope=req.scope,
                history=req.history,
            )
    except GenieError as e:
        raise HTTPException(status_code=400, detail=str(e))

    await genie_plan_fixes.fix_picks(result, existing, req.project_id)
    return _plan_response(result, req.project_id)


def _plan_response(result, project_id: str | None = None) -> GeniePlanResponse:
    return GeniePlanResponse(
        picks=[
            GeniePickResponse(
                component_type=p.component_type,
                asset_name=p.asset_name,
                upstream_asset_names=p.upstream_asset_names,
                config=p.config,
                reason=p.reason,
                action=p.action,
                display_name=p.display_name,
            )
            for p in result.picks
        ],
        task=result.task,
        model_used=result.model_used,
        tokens_prompt=result.tokens_prompt,
        tokens_completion=result.tokens_completion,
        tokens_cached=result.tokens_cached,
        notes=result.notes,
        clarifying_question=(
            GenieClarifyingQuestionResponse(
                question=result.clarifying_question.question,
                options=result.clarifying_question.options,
            )
            if result.clarifying_question
            else None
        ),
        requires_resources=[
            RequiredResourceResponse(**r, installed=_resource_installed(project_id, r["resource_key"]))
            for r in result.requires_resources
        ],
        summary=result.summary,
    )


class ProjectNotesResponse(BaseModel):
    notes: list[dict[str, Any]]


class AddProjectNoteRequest(BaseModel):
    text: str


def _project_dir_or_404(project_id: str):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return settings.projects_dir / (project.directory_name or project.id)


@router.get("/project-notes/{project_id}", response_model=ProjectNotesResponse)
async def get_project_notes(project_id: str) -> ProjectNotesResponse:
    """Facts the person confirmed about this project ("cancelled means status = returned"). Given to every AI plan."""
    return ProjectNotesResponse(notes=project_context.load_notes(_project_dir_or_404(project_id)))


@router.post("/project-notes/{project_id}", response_model=ProjectNotesResponse)
async def add_project_note(project_id: str, req: AddProjectNoteRequest) -> ProjectNotesResponse:
    return ProjectNotesResponse(notes=project_context.add_note(_project_dir_or_404(project_id), req.text))


@router.put("/project-notes/{project_id}/{note_id}", response_model=ProjectNotesResponse)
async def edit_project_note(project_id: str, note_id: str, req: AddProjectNoteRequest) -> ProjectNotesResponse:
    return ProjectNotesResponse(notes=project_context.edit_note(_project_dir_or_404(project_id), note_id, req.text))


@router.delete("/project-notes/{project_id}/{note_id}", response_model=ProjectNotesResponse)
async def delete_project_note(project_id: str, note_id: str) -> ProjectNotesResponse:
    return ProjectNotesResponse(notes=project_context.delete_note(_project_dir_or_404(project_id), note_id))


@router.post("/plan-stream")
async def genie_plan_stream(req: GeniePlanRequest):
    """Planning by an AI program on this computer, with live progress. Newline-delimited JSON: {"type":"status","text"} lines while it works,
    then {"type":"plan","plan":{...}} (or {"type":"error","detail"}). Only for the AI programs."""
    if not claude_code_planner.is_program_model(req.model):
        raise HTTPException(status_code=400, detail="Streaming progress is only available for AI programs such as Claude Code.")
    existing = list(req.existing_assets or [])
    project_dir = None
    if req.project_id:
        known = get_known_schemas(req.project_id)
        for a in existing:
            name = a.get("name")
            if name and name in known:
                a.setdefault("columns", known[name].get("columns"))
                a.setdefault("dtypes", known[name].get("dtypes"))
        try:
            genie_plan_fixes.fill_columns_from_files(req.project_id, existing)
        except Exception as e:  # best effort: planning works without it
            print(f"[genie] couldn't read source columns: {e}")
        project = project_service.get_project(req.project_id)
        if project:
            project_dir = settings.projects_dir / (project.directory_name or project.id)

    async def events():
        try:
            async for ev in claude_code_planner.plan_stream(req.task, existing, project_dir, history=req.history, model=req.model, project_id=req.project_id, scope=req.scope, timezone=req.timezone):
                if ev["type"] == "plan":
                    if ev["plan"].picks:
                        yield json.dumps({"type": "status", "text": "Trying the plan out…"}) + "\n"
                    await genie_plan_fixes.fix_picks(ev["plan"], existing, req.project_id)
                    yield json.dumps({"type": "plan", "plan": _plan_response(ev["plan"], req.project_id).model_dump()}) + "\n"
                else:
                    yield json.dumps(ev) + "\n"
        except GenieError as e:
            yield json.dumps({"type": "error", "detail": str(e)}) + "\n"
        except Exception as e:  # noqa: BLE001
            yield json.dumps({"type": "error", "detail": f"{type(e).__name__}: {str(e)[:200]}"}) + "\n"

    return StreamingResponse(events(), media_type="application/x-ndjson")


def _resource_installed(project_id: str | None, resource_key: str) -> bool | None:
    """True/False when we can tell whether the project already has a resource instance with this key, else None."""
    if not project_id:
        return None
    try:
        from app.services.project_service import project_service

        project = project_service.get_project(project_id)
        if project is None:
            return None
        for c in project.components:
            attrs = c.attributes or {}
            if attrs.get("resource_key") == resource_key and "receipt" in (c.component_type or "").lower():
                return True
        return False
    except Exception:
        return None


class BuilderInfo(BaseModel):
    id: str
    count: int


@router.get("/builders", response_model=list[BuilderInfo])
async def genie_builders() -> list[BuilderInfo]:
    """How many manifest components each scoped builder can plan with, so the hub's card counts track the catalog
    instead of a hard-coded number. Empty when the manifest can't be fetched (the UI keeps its static counts)."""
    try:
        manifest = await fetch_manifest()
    except GenieError:
        return []
    components = manifest.get("components") or []
    return [
        BuilderInfo(id=builder, count=len(resolver(components)))
        for builder, resolver in sorted(_SCOPE_COMPONENT_ID_RESOLVERS.items())
    ]


# --- "Ask Dagster AI" panel ---------------------------------------------
#
# Separate from the /plan endpoint above (Genie): that one needs a
# strictly-parseable JSON response to programmatically build the canvas,
# so it stays on its own narrow, tuned prompt. This is free-form Q&A —
# a much more natural fit for routing through the real dagster-expert
# Claude Code skill when it's available, with a direct-API fallback
# otherwise. See dagster_ai_service.py's module docstring for the tiers.

class DagsterAiStatusResponse(BaseModel):
    cli_available: bool
    # Codex, Vibe or OpenCode, when the person chose it and it answers.
    other_program: str | None = None
    dagster_expert_installed: bool
    community_skill_installed: bool = False
    openai_available: bool
    anthropic_available: bool
    reference_docs_available: bool
    local_available: bool = False


@router.get("/dagster-expert/status", response_model=DagsterAiStatusResponse)
async def dagster_expert_status() -> DagsterAiStatusResponse:
    return DagsterAiStatusResponse(**await dagster_ai_service.status())


@router.post("/dagster-expert/install")
async def dagster_expert_install():
    """Best-effort auto-install of the dagster-expert skill into the
    user's own Claude Code setup. Only called when cli_available is
    already true (checked by the frontend from /status first) — this
    doesn't install Claude Code CLI itself, only adds a plugin to an
    already-installed one."""
    try:
        return await dagster_ai_service.ensure_dagster_expert_installed()
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/community-skill/install")
async def community_skill_install():
    """Copy the dagster-community-components skill into the user's Claude Code skills folder (the frontend asks first)."""
    from ..services import community_skill_service
    try:
        return await community_skill_service.install()
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))


class DagsterExpertChatRequest(BaseModel):
    question: str
    history: list[dict[str, str]] | None = None


@router.post("/dagster-expert/chat-stream")
async def dagster_expert_chat_stream(req: DagsterExpertChatRequest):
    """Tier 1: streams raw stream-json lines from a headless `claude -p
    "/dagster-expert <question>"` invocation. Newline-delimited JSON,
    not SSE — the frontend reads this with a plain fetch() stream
    reader, not EventSource (which can't send a POST body)."""
    if not req.question.strip():
        raise HTTPException(status_code=400, detail="Empty question")

    async def _gen():
        try:
            async for line in dagster_ai_service.stream_cli_chat(req.question, req.history):
                yield line + "\n"
        except RuntimeError as e:
            yield json.dumps({"type": "designer_error", "detail": str(e)}) + "\n"

    return StreamingResponse(_gen(), media_type="application/x-ndjson")


class DagsterExpertFallbackResponse(BaseModel):
    answer: str


@router.post("/dagster-expert/chat-fallback", response_model=DagsterExpertFallbackResponse)
async def dagster_expert_chat_fallback(req: DagsterExpertChatRequest) -> DagsterExpertFallbackResponse:
    """Tier 2: direct API call, no Claude Code involved."""
    if not req.question.strip():
        raise HTTPException(status_code=400, detail="Empty question")
    try:
        answer = await dagster_ai_service.fallback_chat(req.question, req.history)
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return DagsterExpertFallbackResponse(answer=answer)


# --- Describe-to-fill for the ingestion wizard ---------------------------

class IngestionFillRequest(BaseModel):
    description: str
    model: str | None = None


class IngestionFillResponse(BaseModel):
    component_id: str
    asset_name: str
    attributes: dict[str, Any]
    summary: str
    assumptions: list[str]
    needs_from_user: list[str]
    dropped: list[str]


@router.post("/ingestion-fill", response_model=IngestionFillResponse)
async def ingestion_fill(req: IngestionFillRequest) -> IngestionFillResponse:
    """Pick an ingestion component from a sentence and pre-fill its non-secret fields (credentials are never filled)."""
    try:
        result = await ingestion_assistant.fill(req.description, model=req.model)
    except GenieError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return IngestionFillResponse(**result)
