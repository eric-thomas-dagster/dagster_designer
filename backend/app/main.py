"""Main FastAPI application."""

# Force UTF-8 stdout/stderr before anything else can print. Windows'
# console defaults to the system code page (cp1252 observed) rather than
# UTF-8, and this codebase prints plenty of emoji (see: nearly every
# print() in project_service.py) -- the first one crashes the whole
# request with UnicodeEncodeError the moment it's hit. Harmless
# everywhere else (already UTF-8 on macOS/Linux).
import sys as _sys
_sys.stdout.reconfigure(encoding="utf-8")
_sys.stderr.reconfigure(encoding="utf-8")

# Load .env early so API keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.) picked
# up via os.getenv further down get populated. Looks first at DATA_DIR/.env
# (the same persistent location genie.py's /ai/keys endpoint now saves
# to -- see its _ENV_PATH comment for why: a path relative to this file
# resolves inside the packaged app's Resources/backend/, which `tauri
# build` wipes on every rebuild, silently losing a saved API key.
# DATA_DIR is read directly via os.getenv here rather than importing
# app.core.config.settings, since this block intentionally runs before
# that import so the rest of this file's os.getenv() calls see the
# loaded values), then falls back to the old backend-relative and
# repo-root locations for a plain dev checkout with no DATA_DIR set.
# Missing files are OK — environment already-set values take precedence.
import os as _os
from pathlib import Path as _Path

# Have every `uv` we shell out to (project creation, `uv sync`, component
# installs) precompile .pyc files at install time. A project imports ~2,300
# dagster_community_components modules to resolve its component registry; with
# no .pyc on disk the first `dg list defs` compiles all of them (~7s extra,
# measured 18s cold vs 11s warm). setdefault so a user's own setting wins.
_os.environ.setdefault("UV_COMPILE_BYTECODE", "1")
try:
    from dotenv import load_dotenv as _load_dotenv
    _here = _Path(__file__).resolve()
    _candidates = []
    _data_dir_env = _os.getenv("DATA_DIR")
    if _data_dir_env:
        _candidates.append(_Path(_data_dir_env) / ".env")
    else:  # where Settings saves keys and choices in a plain checkout (settings.data_dir)
        _candidates.append(_here.parent.parent / "data" / ".env")
    _candidates += [_here.parent.parent / ".env", _here.parent.parent.parent / ".env"]
    for _p in _candidates:
        if _p.exists():
            _load_dotenv(_p, override=False)
            print(f"[main] Loaded env from {_p}")
except Exception as _e:  # pragma: no cover
    print(f"[main] dotenv not available: {_e}")

# Opened from the Dock, this gets a short PATH without Homebrew. Before anything looks for a program.
from .services.system_tools import add_usual_folders_to_path as _add_usual_folders_to_path
_add_usual_folders_to_path()

# Desktop app: let uv find the bundled Python instead of downloading one, and work out up front whether packages have to
# come from the bundled wheels (no package index reachable) -- see core/offline_bundle.py. No-ops without the bundle.
from .core import offline_bundle as _offline_bundle
_offline_bundle.put_bundled_python_on_path()
if _offline_bundle.bundle_dir():
    import threading as _threading
    _threading.Thread(target=_offline_bundle.refresh_network_mode, daemon=True).start()

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .core.config import settings
from .services.telemetry_service import log_designer_action, telemetry_uploader
from .api import components, projects, git, codegen, dagster, files, templates, primitives, dagster_webserver, dbt_adapters, integrations, env_vars, pipelines, templates_registry, dbt_cloud, assets, dependencies, pipeline_templates, genie, alerts, runs, designer_loc, drafts, authored, promotion, preview, app_settings, about, ai_fix, knowledge_base, extraction, migration_import, monitor_site, share_app, own_templates, dagster_plus_auth, live, emails, results, mcp_server, connections, agents, automations, watch, local_files, claude_tasks, dbt_page, dbt_steps, branding, designer_version
from .services import agent_keeping, project_watcher

# Create FastAPI app
app = FastAPI(
    title=settings.api_title,
    version=settings.api_version,
)

# Configure CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Include routers


class _DesignerWritesMiddleware:
    """Marks a project busy while a request that names it (its id in the URL) runs, plus a short tail, so the live-refresh
    watcher can tell Designer's own file writes from outside edits (see services/project_watcher.py). GETs don't write."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or scope.get("method") in ("GET", "HEAD", "OPTIONS"):
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        ids = project_watcher.project_ids_in(path)
        project_watcher.mark_busy(ids)
        keeps = agent_keeping.can_change(path)
        if keeps:
            agent_keeping.begin(ids)
        in_body = not ids and "/templates/" in path

        async def receive_and_note():
            message = await receive()
            if in_body and message.get("type") == "http.request":
                found = project_watcher.project_ids_in_body(message.get("body") or b"") - ids
                project_watcher.mark_busy(found)
                if keeps:
                    agent_keeping.begin(found)
                ids.update(found)
            return message

        try:
            await self.app(scope, receive_and_note, send)
        finally:
            project_watcher.mark_done(ids)
            if keeps:
                agent_keeping.finish(ids)


app.add_middleware(_DesignerWritesMiddleware)

app.include_router(live.router, prefix=settings.api_prefix)  # Live refresh (file watching) + opening a folder from the OS
app.include_router(components.router, prefix=settings.api_prefix)
app.include_router(designer_version.router, prefix=settings.api_prefix)
app.include_router(projects.router, prefix=settings.api_prefix)
app.include_router(dbt_page.router, prefix=settings.api_prefix)
app.include_router(dbt_steps.router, prefix=settings.api_prefix)  # dbt models made with steps
app.include_router(git.router, prefix=settings.api_prefix)
app.include_router(codegen.router, prefix=settings.api_prefix)
app.include_router(dagster.router, prefix=settings.api_prefix)  # New: Dagster CLI integration
app.include_router(files.router, prefix=settings.api_prefix)  # New: File operations
app.include_router(templates.router, prefix=settings.api_prefix)  # New: Template generation
app.include_router(primitives.router, prefix=settings.api_prefix)  # New: Primitives management
app.include_router(dagster_webserver.router, prefix=settings.api_prefix)  # New: Dagster UI management
app.include_router(dbt_adapters.router, prefix=settings.api_prefix)  # New: DBT adapter management
app.include_router(integrations.router, prefix=settings.api_prefix)  # New: Integration management
app.include_router(env_vars.router, prefix=settings.api_prefix)  # New: Environment variable management
app.include_router(pipelines.router, prefix=settings.api_prefix)  # New: Pipeline builder
app.include_router(templates_registry.router, prefix=settings.api_prefix)  # New: Community component templates
app.include_router(dbt_cloud.router, prefix=settings.api_prefix)  # New: dbt Cloud integration
app.include_router(assets.router, prefix=settings.api_prefix)  # New: Asset operations
app.include_router(dependencies.router, prefix=settings.api_prefix)  # New: Dependency management
app.include_router(pipeline_templates.router, prefix=settings.api_prefix)  # New: Pipeline templates
app.include_router(connections.router, prefix=settings.api_prefix)
app.include_router(watch.router, prefix=settings.api_prefix)  # Watch a database: its tables as external assets, with checks
app.include_router(claude_tasks.router, prefix=settings.api_prefix)  # Scheduled tasks from Claude that can become agents
app.include_router(mcp_server.router, prefix=settings.api_prefix)  # An AI app on this computer building in Designer
app.include_router(genie.router, prefix=settings.api_prefix)  # New: Genie NL planner
app.include_router(knowledge_base.router, prefix=settings.api_prefix)  # New: knowledge-base health from the receipt store
app.include_router(extraction.router, prefix=settings.api_prefix)  # New: try a document extraction on samples
app.include_router(alerts.router, prefix=settings.api_prefix)  # New: Alert policies (Dagster+)
app.include_router(runs.router, prefix=settings.api_prefix)  # New: Runs history (local dagster dev + Dagster+)
app.include_router(designer_loc.router, prefix=settings.api_prefix)  # New: Designer-managed code location subprocess
app.include_router(drafts.router, prefix=settings.api_prefix)  # New: Draft components (pending PR promotion)
app.include_router(authored.router, prefix=settings.api_prefix)  # New: Locations + component types for authoring
app.include_router(promotion.router, prefix=settings.api_prefix)  # New: Promotion config (GitHub token + repo mappings)
app.include_router(app_settings.router, prefix=settings.api_prefix)
app.include_router(about.router, prefix=settings.api_prefix)
app.include_router(ai_fix.router, prefix=settings.api_prefix)
app.include_router(dagster_plus_auth.router, prefix=settings.api_prefix)  # Sign in to Dagster+ through the browser
app.include_router(migration_import.router, prefix=settings.api_prefix)  # File > Import from... (migration skills via Claude Code)
app.include_router(preview.router, prefix=settings.api_prefix)  # New: Preview (git-backed sandbox worktree for M6)
app.include_router(local_files.router, prefix=settings.api_prefix)  # Browse… when Designer runs in a browser
app.include_router(automations.router, prefix=settings.api_prefix)  # Schedules and sensors: on or off, and when
app.include_router(agents.router, prefix=settings.api_prefix)  # Agents: component settings inside one, approvals
app.include_router(monitor_site.router, prefix=settings.api_prefix)  # Publish monitor site dialog
app.include_router(share_app.router, prefix=settings.api_prefix)  # Share a table as an app
app.include_router(branding.router, prefix=settings.api_prefix)  # One look for what a project sends and shows
app.include_router(own_templates.router, prefix=settings.api_prefix)  # Templates people make from their own steps
app.include_router(results.router, prefix=settings.api_prefix)  # "See the result": output files + rows after a run
app.include_router(emails.router, prefix=settings.api_prefix)  # Emails: how one looks, and a test


@app.on_event("startup")
async def _ignore_stray_console_events():
    # Windows: a Ctrl+Break/Ctrl+C sent inside a project's process tree once reached this
    # backend through the shared console and shut uvicorn down. Runs after uvicorn installed
    # its own handlers, so it replaces them; the desktop app stops the backend by killing it,
    # not with a console event. No-op elsewhere. See core/console_isolation.py.
    from .core.console_isolation import ignore_stray_console_events
    ignored = ignore_stray_console_events()
    if ignored:
        print(f"[startup] ignoring stray console events: {', '.join(ignored)}", flush=True)


@app.on_event("startup")
async def _warm_catalog():
    # The Add data catalog is a 3 MB GitHub download (~9s cold); start it now, not on the first click.
    import asyncio
    from .api.templates_registry import warm_manifest_cache
    asyncio.create_task(warm_manifest_cache())


@app.on_event("startup")
async def _keep_an_environment_ready():
    import asyncio
    from .services import spare_env
    app.state.spare_env = asyncio.create_task(spare_env.keep_fresh(settings.projects_dir))


@app.on_event("startup")
async def _stop_dagsters_nobody_needs():
    import asyncio
    from .services import dagster_idle
    app.state.dagster_idle = asyncio.create_task(dagster_idle.keep_looking())


@app.on_event("startup")
async def _startup_telemetry():
    # Starts the same upload thread dagster-daemon uses, so queued
    # telemetry (ours + any dg dev subprocess's, sharing ~/.dagster/logs/)
    # actually ships instead of just accumulating on disk.
    telemetry_uploader.start()
    log_designer_action("designer_app_launched", {"api_version": settings.api_version})

    # Reap any dev servers left behind by a previous session that didn't
    # exit cleanly (force-quit, crash, `kill -9`ing the backend directly).
    # The normal quit path asks this same process to stop its own dev
    # servers before it dies (see Tauri's kill_backend), but that can't run
    # if there was no graceful quit to begin with -- this is what actually
    # catches those orphans, since every fresh backend process passes
    # through here exactly once.
    try:
        # Off the event loop -- kill_all_designer_dev_servers() walks
        # psutil.process_iter() over EVERY process on the machine, which
        # can be genuinely slow (especially on Windows, which this app
        # also targets). FastAPI's startup event has to finish before
        # uvicorn starts accepting connections at all, so running this
        # synchronously here blocked the very first request (including
        # the frontend's own initial project-list fetch) behind a full
        # system process scan on every app launch.
        import asyncio
        killed = await asyncio.to_thread(dagster_webserver.kill_all_designer_dev_servers)
        if killed:
            print(f"[startup] reaped {len(killed)} orphaned dev server(s) from a previous session: {killed}", flush=True)
    except Exception as e:
        print(f"[startup] dev server reconciliation failed (non-fatal): {e}", flush=True)


@app.on_event("shutdown")
async def _shutdown_telemetry():
    telemetry_uploader.stop()


@app.on_event("shutdown")
async def _stop_run_query_workers():
    from .services import local_runs_worker
    local_runs_worker.stop_all()
    from .services import knowledge_reader
    knowledge_reader.stop_all()
    from .services import warm_defs
    warm_defs.stop()


@app.get("/")
async def root():
    """Root endpoint."""
    return {
        "name": settings.api_title,
        "version": settings.api_version,
        "status": "running",
    }


@app.get("/health")
async def health_check():
    """Health check endpoint."""
    return {"status": "healthy"}
