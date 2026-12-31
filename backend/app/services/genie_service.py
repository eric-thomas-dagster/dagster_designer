"""Genie planning service.

Single-shot LLM planner inspired by dagster-component-templates/assets/ai/planned_catalog_agent.
Given a natural-language task and the current graph, returns a proposed set of picks
(component_type + asset_name + upstream_asset_names + config) that the frontend
can apply to the graph.

Uses the community templates manifest to know what components are available.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
from dataclasses import dataclass, field
from typing import Any, Callable

import httpx

from . import agent_facts, genie_playbooks, genie_scout, plan_summary

MANIFEST_URL = (
    "https://raw.githubusercontent.com/eric-thomas-dagster/dagster-component-templates/"
    "main/manifest.json"
)

# Default upgraded from gpt-4o-mini after dogfooding showed mini
# systematically hallucinates schema shapes for whole-pipeline components
# (agentic_pipeline etc.) — wrong `partition_key_parser` shape, wrong op
# names, wrong per-step arg structure. gpt-4o holds structure much better;
# per-plan cost is still cents. Users can override per-request via the AI
# bar model picker (Sonnet 4.5 is strongest if ANTHROPIC_API_KEY is set).
DEFAULT_MODEL = "gpt-5.4-mini"

# Components that exist in the manifest but shouldn't be surfaced to users or the LLM.
# DependencyGraphComponent is our fallback mechanism for persisting manual graph
# edges — components with `upstream_asset_keys` / `left_asset_key` / etc. should
# be used instead.
_HIDDEN_COMPONENT_IDS = {"dependency_graph"}

# Manifest `category` values that don't produce an asset in the graph --
# Genie only ever proposes picks that add/edit assets on the canvas, and
# Designer has separate dedicated UI for all of these (Automations tab for
# sensors/schedules/jobs, the asset Checks tab, the Resources panel).
# Confirmed via the real manifest (1044 components) that none of these are
# referenced anywhere in this file's actual pick/validation logic outside
# the now-removed io_manager/resource reserved-quota entry.
#
# Mirrors ComponentPalette.tsx's NON_ASSET_CATEGORIES (the manual
# drag-and-drop picker applies the identical exclusion, including its
# singular/plural hedge against manifest naming inconsistency and its
# 'infrastructure'/'decorator' entries -- a decorator wraps an *existing*
# asset function in the user's own source, so there's no standalone
# instance for Genie to propose either, same reasoning as that file's).
# The two lists aren't shared code (different language/process), so
# keep them in sync by hand if either changes.
_NON_ASSET_CATEGORIES = {
    "resource", "resources",
    "sensor", "sensors",
    "schedule", "schedules",
    "job", "jobs",
    "io_manager", "io_managers",
    "check", "checks", "asset_check", "asset_checks",
    "infrastructure",
    "decorator", "decorators",
}

# Task-conditional hint words/substrings for whether the "ai" category
# should be included at all (see the wants_ai check in _keyword_prefilter).
# Short/ambiguous tokens (ai, ml, rag, nlp, ocr, gpt) are matched as whole
# words only, to avoid e.g. "categorize by aisle" false-positiving on "ai".
# Longer/more specific ones are matched as substrings.
_AI_HINT_WORDS = {"ai", "ml", "llm", "rag", "nlp", "ocr", "gpt", "genai"}
_AI_HINT_SUBSTRINGS = (
    "claude", "anthropic", "openai", "agentic", "agent", "chatbot",
    "embedding", "transcri", "extract", "machine learning",
    "artificial intelligence", "large language model",
    "context engineering", "knowledge base", "vector", "retrieval", "chunk", "receipt",
)


def agents_pipelines_component_ids(components: list[dict[str, Any]]) -> set[str]:
    """The "Agents & Pipelines" bin for the AI/ML page's scoped "just
    describe it" flow: components that genuinely ARE an agent or a
    whole-pipeline-in-one-component, not just tagged `agentic` as a loose
    "works well in an agent workflow" hint (that tag alone is noisy --
    applied to plain LLM providers, classifiers, HITL gates, and
    evaluators too, confirmed against the real manifest). Exact tags
    `agent`/`multi-agent` are precise; `id.endswith("_agent")` catches a
    real manifest tagging gap (vanta_evidence_response_agent has no
    `agent` tag despite its name). Deliberately excludes id-suffix
    `_pipeline` -- that would also pull in huggingface_pipeline (a plain
    inference pipeline) and rag_pipeline (curated by the separate RAG &
    Vector Search bin; it is added back explicitly via `always` below so an agent plan can include its query side).
    """
    trigger_tags = {"agent", "multi-agent"}
    agent_ids = {
        c["id"]
        for c in components
        if c.get("category") == "ai"
        and c.get("id")
        and (trigger_tags & set(c.get("tags") or []) or c["id"].endswith("_agent"))
    }
    # Real-world usage is dominated by "I have a file/database, now do
    # something agentic with it" -- confirmed live, most tasks answer the
    # data-source question with a category (file/database), not a specific
    # existing asset. Without a source component in the pool, that answer
    # was a dead end: the SYSTEM_PROMPT could only TODO-placeholder the
    # consuming pick's input forever, since it had no component available
    # to actually build the source. These three are the plain, lightweight
    # "source" category readers that output a DataFrame with no
    # additional resource wiring beyond a connection string/env var
    # (unlike e.g. bigquery_query_asset, which needs a typed cloud
    # resource) -- see the "BUILDING A NEW FILE OR DATABASE SOURCE"
    # SYSTEM_PROMPT rule for how they're used. Deliberately NOT the
    # `ingestion` category (file_ingestion, database_replication, ...) --
    # those are heavier ELT-style components that belong on the dedicated
    # Ingestions page, not folded into a single agent/pipeline pick.
    # synthetic_data_generator belongs here too -- confirmed live as a real
    # gap: a user repeatedly answering "generate synthetic tickets" to the
    # data-source question had NO effect, because this fixed id set is the
    # entire candidate pool for a scoped "agents_pipelines" plan (no
    # catalog-wide keyword prefiltering happens for this scope at all --
    # see `scope` on plan()), and synthetic_data_generator was never in
    # it. The LLM could only ever reach for dataframe_from_csv/sql/
    # database_query regardless of what the user actually asked for. It
    # fits the same "lightweight DataFrame source, no extra resource
    # wiring" criteria as the other three -- even more so, since it needs
    # no connection string/env var at all.
    source_ids = {"dataframe_from_csv", "dataframe_from_sql", "database_query", "synthetic_data_generator"} & {
        c["id"] for c in components if c.get("id")
    }
    # The whole-agentic-pipeline-in-one-YAML component carries no `agent` tag and no `_agent` suffix, so the rules above
    # silently left it OUT of this pool -- the Agent Builder could not pick the one component built for exactly this
    # (several reviewers + a combiner as steps of ONE pipeline) and fell back to five separate agents. Always include it,
    # plus the per-row LLM components the planner prompt tells it to reach for when a task is "for every row".
    # The whole-agentic-pipeline-in-one-YAML component, the per-row LLM components the planner prompt recommends, and the
    # knowledge-base build/query pair carry no `agent` tag and no `_agent` suffix, so the rules above would leave them out.
    # genie_catalog supplies them: manifest `builders: [agents_pipelines]` first, built-in defaults when it isn't declared.
    always = _catalog.builder_pool_ids(components, _catalog.BUILDER_AGENTS_PIPELINES)
    return agent_ids | source_ids | always


# Registry of scoped-planning entry points -- each maps a `scope` string
# (passed through from the API) to a resolver that picks the fixed
# component-id pool for that scope out of the full manifest. See `scope`
# on plan() for why: a scoped flow already fits its whole pool in the
# token budget and doesn't need catalog-wide prefiltering.
_SCOPE_COMPONENT_ID_RESOLVERS: dict[str, Callable[[list[dict[str, Any]]], set[str]]] = {
    "agents_pipelines": agents_pipelines_component_ids,
    "rag": lambda components: _catalog.builder_pool_ids(components, _catalog.BUILDER_RAG),
}


# Manifest cache — in-memory (15 min TTL) with a disk fallback so we survive
# GitHub's 60/hr unauthenticated rate-limit on raw.githubusercontent.com.
_manifest_cache: dict[str, Any] = {"data": None, "fetched_at": 0.0, "etag": None}
_MANIFEST_TTL = 900.0  # seconds

# Look up disk cache next to the backend package.
from pathlib import Path as _Path

from app.services import genie_catalog as _catalog
from app.services import llm_endpoints as _endpoints

_DISK_CACHE_PATH = _Path(__file__).resolve().parent.parent.parent / ".manifest_cache.json"

# Community-components authoring guide (CLAUDE.md). Human-authored prose
# maintained by the community-templates author explicitly to guide LLM
# assistants — covers common gotchas, per-op shapes for
# AgenticPipelineComponent, config-driven partitioning patterns, and
# composition rules. Same TTL/disk-fallback pattern as the manifest.
CLAUDE_MD_URL = (
    "https://raw.githubusercontent.com/eric-thomas-dagster/"
    "dagster-community-components-cli/main/CLAUDE.md"
)
_claude_md_cache: dict[str, Any] = {"data": None, "fetched_at": 0.0}
_CLAUDE_MD_TTL = 900.0  # seconds
_CLAUDE_MD_DISK_CACHE_PATH = (
    _Path(__file__).resolve().parent.parent.parent / ".claude_md_cache.txt"
)

# Per-component config-schema cache, keyed by schema_url. In-memory only
# (no disk fallback like the manifest/CLAUDE.md caches) -- schemas are
# fetched a handful at a time (only for components actually picked in a
# plan, not the whole catalog), so losing the cache on a backend restart
# just costs a few redundant fetches, not a rate-limit risk the way
# re-fetching the 1000+ component manifest from scratch would be.
_schema_cache: dict[str, tuple[float, dict[str, Any] | None]] = {}
_SCHEMA_TTL = 900.0  # seconds


@dataclass
class GeniePick:
    component_type: str
    asset_name: str
    upstream_asset_names: list[str]
    config: dict[str, Any]
    reason: str
    # "add" (default) installs a new component instance, matching every
    # pick before this field existed. "edit" merges `config` into an
    # EXISTING instance's attributes (asset_name must match one in
    # existing_assets). "remove" deletes an existing instance outright
    # (config is ignored).
    action: str = "add"
    # The catalog's human name for component_type ("CSV File Reader"), shown on the plan card instead of the id.
    display_name: str = ""


@dataclass
class GenieClarifyingQuestion:
    """A question Genie is asking back before the plan can be considered
    complete -- set when a pick's config has a TODO-placeholder field
    (see the ASK RATHER THAN FABRICATE A DATA SOURCE SYSTEM_PROMPT rule).
    `options`, when present, are 2-4 short suggested answers the UI can
    render as clickable choices; always still accepts free text too, the
    same way an ambiguous choice can always fall back to a custom answer
    rather than being limited to the suggested list."""
    question: str
    options: list[str] | None = None


@dataclass
class GeniePlan:
    picks: list[GeniePick]
    task: str
    model_used: str
    tokens_prompt: int
    tokens_completion: int
    notes: list[str]
    # None means the plan is complete and ready to apply -- see
    # GenieClarifyingQuestion.
    clarifying_question: GenieClarifyingQuestion | None = None
    # Resources (e.g. the context receipt store) the picked configs refer to. Installed from the Resources tab, never as
    # picks, so the UI surfaces them as a separate "install this too" list: [{component_id, resource_key, reason, needed_by}].
    requires_resources: list[dict[str, str]] = field(default_factory=list)
    # One or two plain sentences about the whole plan for the top of the plan card ("Every day at 7:00: read sales.csv,
    # total revenue by region, save summary.csv"). The planner's own `summary` when it gave one, otherwise built from
    # the picks (plan_summary.fallback_summary). Without picks: the answer to a question.
    summary: str = ""
    # Prompt tokens served from the prompt cache (Claude Code re-reads its conversation each turn). Not in tokens_prompt.
    tokens_cached: int = 0


class GenieError(RuntimeError):
    pass


def timezone_note(tz: str | None) -> str:
    """Tell the planner the person's local time zone, so "every morning at 7" means 7:00 where they are, not UTC.

    `tz` is the browser's IANA name (Intl.DateTimeFormat().resolvedOptions().timeZone); anything that isn't a known
    zone is ignored."""
    # A name check rather than zoneinfo: on Windows zoneinfo needs the tzdata package, which may be missing.
    if not tz or not re.fullmatch(r"(UTC|[A-Za-z_]+(/[A-Za-z0-9_+\-]+){1,2})", tz):
        return ""
    return (
        f"\n\nThe person's local time zone is {tz}. A time of day they name (\"7am\", \"every morning at 7\") is in {tz}: "
        f"set the schedule's time zone field to \"{tz}\" (execution_timezone on cron_schedule) and keep the cron at that local "
        "time. Never schedule a named time in UTC, and don't ask which time zone they mean.\n"
    )


def _load_disk_cache() -> dict[str, Any] | None:
    try:
        if _DISK_CACHE_PATH.exists():
            return json.loads(_DISK_CACHE_PATH.read_text())
    except Exception:
        pass
    return None


def _save_disk_cache(data: dict[str, Any]) -> None:
    try:
        _DISK_CACHE_PATH.write_text(json.dumps(data))
    except Exception:
        pass


async def fetch_manifest() -> dict[str, Any]:
    import time
    now = time.time()
    cached = _manifest_cache.get("data")
    if cached and (now - _manifest_cache.get("fetched_at", 0.0)) < _MANIFEST_TTL:
        return cached

    # If in-memory is empty, warm from disk before hitting the network so
    # we have a fallback if the network call fails.
    if not cached:
        disk = _load_disk_cache()
        if disk:
            _manifest_cache["data"] = disk
            _manifest_cache["fetched_at"] = 0.0  # force refresh attempt
            cached = disk

    # Conditional request: a 304 costs no body and (for raw.githubusercontent.com) is far cheaper against the unauthenticated
    # rate limit, so the TTL refresh can be frequent without risking the 60/hr cap. Only sent when the ETag belongs to the
    # data we're holding, so a disk-warmed cache without an ETag always gets a full fetch.
    headers = {"If-None-Match": _manifest_cache["etag"]} if cached and _manifest_cache.get("etag") else {}
    try:
        async with httpx.AsyncClient() as client:
            r = await client.get(MANIFEST_URL, timeout=15.0, headers=headers)
            if r.status_code == 304 and cached:
                _manifest_cache["fetched_at"] = now
                return cached
            r.raise_for_status()
            data = r.json()
            _manifest_cache["etag"] = r.headers.get("etag")
    except httpx.HTTPStatusError as e:
        if cached:
            return cached
        snapshot = _bundled_manifest()
        if snapshot:
            return snapshot
        raise GenieError(
            f"Could not fetch component manifest ({e.response.status_code}). "
            "GitHub may be rate-limiting unauthenticated requests; try again in an hour."
        ) from e
    except httpx.HTTPError as e:
        if cached:
            return cached
        snapshot = _bundled_manifest()
        if snapshot:
            return snapshot
        raise GenieError(f"Could not fetch component manifest: {e}") from e

    _manifest_cache["data"] = data
    _manifest_cache["fetched_at"] = now
    _save_disk_cache(data)
    return data


def _bundled_manifest() -> dict[str, Any] | None:
    """The catalog that shipped with the desktop app, when GitHub can't be reached and nothing was cached yet. Not put
    in the cache, so the next call tries GitHub again."""
    from app.core import offline_bundle
    snapshot = offline_bundle.snapshot_manifest()
    if snapshot:
        offline_bundle.note_catalog_source("bundled")
    return snapshot


async def fetch_claude_md() -> str:
    """Fetch the community-templates CLAUDE.md authoring guide, or fall
    back to an empty string if unreachable. Cached in-memory with a disk
    fallback so we survive both GitHub rate-limiting and full network
    outages. Same TTL as the manifest.

    The CLAUDE.md is human-authored to guide LLM assistants that build
    with the community catalog. It covers concrete field shapes for
    AgenticPipelineComponent (16 ops), config-driven partitioning
    (`partition_key_parser`, `PartitionedAssetLauncherJobComponent`),
    reusable `personas:` / `agents:` blocks, and common gotchas. Way
    more nuanced than the manifest hints alone.
    """
    import time
    now = time.time()
    cached = _claude_md_cache.get("data")
    if cached and (now - _claude_md_cache.get("fetched_at", 0.0)) < _CLAUDE_MD_TTL:
        return cached

    if not cached:
        try:
            if _CLAUDE_MD_DISK_CACHE_PATH.exists():
                cached = _CLAUDE_MD_DISK_CACHE_PATH.read_text()
                _claude_md_cache["data"] = cached
                _claude_md_cache["fetched_at"] = 0.0  # force refresh attempt
        except Exception:
            pass

    try:
        async with httpx.AsyncClient() as client:
            r = await client.get(CLAUDE_MD_URL, timeout=15.0)
            r.raise_for_status()
            text = r.text
    except httpx.HTTPError:
        # Fall through to whatever cache we have — CLAUDE.md is a nice-to-have,
        # not a blocker for plan generation.
        return cached or ""

    _claude_md_cache["data"] = text
    _claude_md_cache["fetched_at"] = now
    try:
        _CLAUDE_MD_DISK_CACHE_PATH.write_text(text)
    except Exception:
        pass
    return text


def _pip_available(pkg: str) -> bool:
    """Cheap check whether a pip package is importable in the backend's env."""
    import importlib.util
    try:
        return importlib.util.find_spec(pkg) is not None
    except (ImportError, ValueError):
        return False


# Always shown to the planner at full detail (see _keyword_prefilter).
_ALWAYS_OFFERED_COMPONENT_IDS = ("dataframe_transformer", "agentic_pipeline", "polars_pipeline", "pandas_pipeline")


def _keyword_prefilter(
    components: list[dict[str, Any]], task: str, cap: int = 250
) -> tuple[list[dict[str, Any]], set[str], set[str]]:
    """Filter + rank the catalog before sending it to the planner LLM.

    Strategy (inspired by planned_catalog_agent):
    1. Drop internal/fallback components.
    2. Drop components whose `agent_hints.requires_pip` isn't installed here
       (avoids the planner picking components that would fail to import).
    3. Score every remaining component by task-keyword overlap on
       name + description + tags + category + agent_hints.inputs/outputs/side_effects.
    4. Reserve slots per essential category (source/ingestion/sink/etc.) so a
       pipeline plan always has viable endpoints.
    5. Fill remaining slots with the top overall scorers.

    Returns (picked, priority_ids, schema_ids) -- priority_ids is the
    subset from steps 0/4 (task-forced mentions + reserved-category top
    scorers), which _catalog_lines renders at full detail; everything
    step 5 adds on top is lower-relevance breadth filler, rendered
    compact instead. schema_ids is a smaller subset of priority_ids
    (forced mentions + top 20 by actual score, not the full
    reserved-category quota) -- see its assignment below for why real
    schema injection is narrowed further than text-detail rendering. See the
    priority_ids assignment below for why.
    """
    # 1. Drop hidden.
    components = [c for c in components if c.get("id") not in _HIDDEN_COMPONENT_IDS]

    # Drop categories that don't produce an asset in the graph. Genie's
    # job (from the AI bar, scoped to the asset graph canvas) is picking
    # components that add/edit ASSETS -- Designer has separate, dedicated
    # UI for sensors, jobs, monitors, io managers, resources, and asset
    # checks (Automations tab, Monitors tab, the asset Checks tab, the
    # Resources panel), so none of those belong in Genie's candidate
    # pool at all. This is a hard exclusion, not de-prioritization: these
    # never entered the reserved-category quota (io_manager/resource) or
    # the general keyword-scored pool either, so a task that happens to
    # mention "sensor" or "resource" can no longer accidentally surface
    # one.
    components = [c for c in components if c.get("category") not in _NON_ASSET_CATEGORIES]

    # Drop the "ai" category too, UNLESS the task actually hints at AI/ML --
    # it's the single largest category (130 of 1044 components: LLM agents,
    # ML train/predict, transcription, document extraction, etc.), and most
    # tasks ("sum revenue by game", "dedup orders by id") have nothing to do
    # with any of it. Conditional rather than a hard exclusion like
    # _NON_ASSET_CATEGORIES above -- these genuinely ARE asset-producing and
    # are the right pick when a task actually calls for one, just not
    # something to pay prefilter budget for on every routine task.
    _task_lower_for_ai_check = task.lower()
    task_words = set(re.findall(r"[a-z0-9]+", _task_lower_for_ai_check))
    wants_ai = bool(task_words & _AI_HINT_WORDS) or any(
        s in _task_lower_for_ai_check for s in _AI_HINT_SUBSTRINGS
    )
    if not wants_ai:
        components = [c for c in components if c.get("category") != "ai"]

    # NOTE: previously step 2 dropped components whose `requires_pip`
    # wasn't installed in Designer's BACKEND venv. That was wrong-headed
    # — components execute in the SANDBOX venv (or the Dagster+ target's
    # image), never in Designer's backend. Deps get installed at
    # component-install time via `dagster-component add`'s
    # `pip install requirements.txt` step. Filtering here made
    # `agentic_pipeline`, LLM agents, and other litellm/mcp-dependent
    # components invisible to the planner even though they'd install
    # fine at the sandbox level. Filter removed; if a picked component
    # can't install its own deps, that fails visibly at install time
    # with a clear error — better than being silently unpickable.

    # Tokenize the task, splitting on non-alphanumeric AND on CamelCase
    # boundaries. Users often type class-name references like
    # `FilesystemMonitorSensorComponent` or `AssetJobComponent`; without
    # CamelCase splitting those collapse to one huge token that doesn't
    # match any component's tokens, tanking the prefilter score. Split
    # boundaries: lower→Upper (e.g. `Filesystem`|`Monitor`), and
    # Upper-run→Upper-lower (e.g. `HTTPServer` → `HTTP`|`Server`).
    _boundary = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", task)
    _boundary = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", _boundary)
    tokens = {t.lower() for t in re.split(r"[^a-z0-9_]+", _boundary.lower()) if len(t) >= 3}

    def score(c: dict[str, Any]) -> int:
        if not tokens:
            return 0
        hints = c.get("agent_hints") or {}
        # Everything the manifest author authored for discovery goes into
        # the score blob. Previously we missed: `id` (so a task saying
        # "agentic pipeline" scored 0 on component id=agentic_pipeline
        # unless those words also happened to appear in name/desc/tags),
        # `keywords` (author-declared alt names), `when_to_use`
        # (author-declared "why pick this"), `example_prompts` (authored
        # user-shaped queries to match against). Result: whole-pipeline
        # components ranked way below where they should.
        blob = " ".join([
            (c.get("id") or "").replace("_", " "),
            (c.get("name") or ""),
            (c.get("description") or ""),
            " ".join(c.get("tags") or []),
            " ".join(c.get("keywords") or []),
            (c.get("category") or ""),
            str(hints.get("inputs") or ""),
            str(hints.get("outputs") or ""),
            str(hints.get("side_effects") or ""),
            str(hints.get("when_to_use") or ""),
            " ".join(hints.get("example_prompts") or []),
        ]).lower()
        return sum(1 for t in tokens if t in blob)

    scored = sorted(components, key=lambda c: -score(c))

    # Force-include components whose id (or the CamelCase class-name form
    # derived from it) is mentioned literally in the task. Without this,
    # a task saying `AssetJobComponent` gets outscored by 250 higher-
    # ranking generic matches and the exact-mentioned component never
    # makes it to the LLM. Class-name form: `asset_job` → `AssetJob`
    # (plus optional `Component` suffix).
    def _classname(cid: str) -> str:
        return ''.join(p.capitalize() for p in cid.split('_'))
    task_lower = task.lower()
    task_norm = re.sub(r"[^a-z0-9]", "", task_lower)  # for CamelCase-collapsed matches
    forced_ids: list[str] = []
    for c in components:
        cid = c.get("id") or ""
        if not cid:
            continue
        cn = _classname(cid).lower()
        # Match forms: `asset_job`, `assetjob`, `AssetJobComponent` (via
        # CamelCase or snake_case) — presence anywhere in the task.
        if cid in task_lower or cn in task_norm:
            forced_ids.append(cid)

    # General-purpose building blocks the planner must always be able to pick, whatever words the task uses. The
    # keyword score only matches a component's own text, so `dataframe_transformer` (split / replace / substring /
    # window ops...) ranked outside the top 20 "transformation" components for e.g. "pull the domain out of the email
    # field" and was missing from the catalog entirely -- the planner then reached for a look-alike (an extractor for
    # list/dict columns, or a SQL transform needing a connection string) and the plan failed.
    present_ids = {c.get("id") for c in components}
    for cid in _ALWAYS_OFFERED_COMPONENT_IDS:
        if cid in present_ids and cid not in forced_ids:
            forced_ids.append(cid)

    # Reserved coverage per essential category so we always show enough breadth
    # for the LLM to build an end-to-end pipeline (source → transform → sink).
    # io_manager/resource used to have a small reservation here (and 8 each
    # before that) on the theory that their NAMEs are useful context for
    # another component's resource_key-style field -- removed entirely now
    # that _NON_ASSET_CATEGORIES excludes them from the candidate pool
    # altogether (Genie only proposes asset-graph picks; Designer has
    # separate dedicated UI for resources).
    #
    # "transformation" (the manifest's real category string, confirmed
    # against the real 1044-component manifest -- NOT "transform") was
    # missing from this dict entirely despite the comment above literally
    # describing the goal as "source -> transform -> sink" -- the middle
    # stage of that exact pipeline shape had zero reserved coverage. It's
    # also the 4th-largest category in the whole manifest (128
    # components), well above source (92) or sink (63), so this wasn't a
    # minor gap.
    reserved_per_category = {
        "source": 20,
        "ingestion": 20,
        "transformation": 20,
        "sink": 20,
    }

    picked: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    def add(comp: dict[str, Any]) -> None:
        if comp["id"] in seen_ids:
            return
        picked.append(comp)
        seen_ids.add(comp["id"])

    # Pass 0: guarantee inclusion for components the task names directly
    # (via id or CamelCase class-name form). These are always what the
    # user meant; letting them get outscored by 250 generic matches is
    # the wrong default.
    forced_set = set(forced_ids)
    for c in components:
        if c["id"] in forced_set and len(picked) < cap:
            add(c)

    # Pass 1: reserve top-scoring items in essential categories.
    for cat, quota in reserved_per_category.items():
        cnt = 0
        for c in scored:
            if cnt >= quota or len(picked) >= cap:
                break
            if c.get("category") == cat:
                add(c)
                cnt += 1

    # priority_ids snapshots everything picked so far (forced mentions +
    # reserved-category top scorers) -- the components most likely to
    # actually get chosen. _catalog_lines renders these at full detail
    # and renders everything Pass 2 adds below (lower-relevance filler,
    # included only for breadth) as a compact one-liner instead -- lets
    # meaningfully more components fit in the same token budget, since
    # most of a component's rendered size comes from agent_hints fields
    # (inputs/outputs/side_effects/anti_uses/when_to_use) that the filler
    # tier doesn't need the planner to reason deeply about.
    priority_ids = set(seen_ids)

    # schema_ids: a SMALLER subset of priority_ids for real schema
    # injection specifically (see plan()'s _fetch_schemas_bulk call) --
    # forced mentions (always -- guaranteed relevant) + the top 20 by
    # actual keyword SCORE, not the full reserved-category quota.
    # Confirmed live as a real cost problem: the 60-ish reserved-category
    # quota (20 each for source/ingestion/sink, there purely to guarantee
    # BREADTH across essential categories) schema-injected the Genie bar's
    # general-catalog flow up to 48k+ prompt tokens, even though most of
    # those 60 are "coverage filler," not components this specific task
    # actually scored well against -- real schemas are valuable for what
    # the planner is likely to USE, not for guaranteeing every category
    # has SOME representative on hand. Text-level detail (description/
    # agent_hints/examples) stays on the full priority_ids set -- this
    # only narrows which of them ALSO get a real schema fetched.
    # `scored` is already sorted by -score(), so slicing the first 20
    # IDs that made it into priority_ids gives the top 20 by actual
    # relevance score, not a flat per-category quota. forced_ids might
    # push the total slightly past 20 -- fine, they're guaranteed-
    # relevant by definition (the task named them directly), not subject
    # to the same "is this really going to get used" doubt as a
    # reserved-category filler pick.
    ranked_in_priority = [c["id"] for c in scored if c["id"] in priority_ids]
    schema_ids = set(forced_ids) | set(ranked_in_priority[:20])

    # Pass 2: fill remaining slots with the top overall scorers.
    for c in scored:
        if len(picked) >= cap:
            break
        add(c)

    return picked, priority_ids, schema_ids


def _catalog_lines(
    components: list[dict[str, Any]],
    description_max: int = 240,
    priority_ids: set[str] | None = None,
    schemas_by_id: dict[str, dict[str, Any] | None] | None = None,
    common_fields: dict[str, Any] | None = None,
) -> list[str]:
    """Render the filtered catalog into terse lines for the prompt.

    Includes agent_hints (inputs/outputs/side_effects/anti_uses) inline when
    present so the planner has explicit guidance on when to pick a component.

    Truncation caps are per-field:
      - `outputs` is the most information-dense field for many components
        (e.g. synthetic_data_generator lists 5 schemas here, ~550 chars).
        Cap of 120 chars used to slice mid-schema and the planner would
        hallucinate column names — bumped to 900.
      - `side_effects` / `anti_uses` often carry critical constraints
        ("group_by columns MUST exist in upstream") — bumped to 600.
      - `inputs` bumped to 400.
    Total prompt size grows but stays well under Sonnet/GPT-4o's context.

    When `priority_ids` is given, any component NOT in it renders as a
    single compact line (id/category/tags/short description only, no
    agent_hints) instead of the full form below. Measured against the real
    1044-component manifest: full lines average ~450 chars; compact ones
    are roughly 1/3 that. Reserved for _keyword_prefilter's lower-relevance
    "fill remaining slots for breadth" tier -- the components most likely
    to actually get picked (task-forced mentions + reserved-category top
    scorers) always get full detail.
    """
    lines: list[str] = []
    for c in components:
        if priority_ids is not None and c["id"] not in priority_ids:
            desc = (c.get("description") or "")[:140]
            cat = c.get("category") or "?"
            tags = ",".join((c.get("tags") or [])[:3])
            lines.append(f'- id="{c["id"]}" category={cat} tags=[{tags}] -- {desc}')
            continue
        desc = (c.get("description") or "")[:description_max]
        cat = c.get("category") or "?"
        tags = ",".join((c.get("tags") or [])[:4])
        parts = [f'- id="{c["id"]}" category={cat} tags=[{tags}]', desc]
        hints = c.get("agent_hints") or {}
        # Machine-readable value types when present. Surfacing them
        # explicitly lets the planner reason about chain compatibility
        # ("A produces pd.DataFrame → B accepts pd.DataFrame ✓") rather
        # than inferring from free-text descriptions.
        it = hints.get("input_type", "__missing__")
        ot = hints.get("output_type", "__missing__")
        if it != "__missing__":
            parts.append(f"input_type: {it or 'None'}")
        if ot != "__missing__":
            parts.append(f"output_type: {ot or 'None'}")
        # `produces` is a machine-readable list of Dagster primitives this
        # component instance creates when loaded. When it contains
        # `multi_asset`, ONE instance emits N first-class assets via a
        # `steps:` + `outputs.assets:` mechanism — the planner must NOT
        # propose multiple instances of the same component_type in that
        # case. Surfacing this here (instead of relying on free text)
        # gives the RULES block below something concrete to match on.
        prod = c.get("produces")
        if prod:
            parts.append(f"produces: {prod}")
        # `when_to_use` is the manifest-owned "why would I pick this"
        # hint — for whole-pipeline components (agentic_pipeline,
        # ml_pipeline, polars_pipeline, warehouse_pipeline) it explicitly
        # calls out the ONE-YAML shape. Previously omitted entirely, so
        # the planner had no chance to read it. Cap large — the reasoning
        # depends on nuance.
        if hints.get("when_to_use"):
            parts.append(f"when_to_use: {str(hints['when_to_use'])[:900]}")
        if hints.get("inputs"):
            parts.append(f"in: {str(hints['inputs'])[:400]}")
        if hints.get("outputs"):
            parts.append(f"out: {str(hints['outputs'])[:900]}")
        if hints.get("side_effects"):
            parts.append(f"use_when: {str(hints['side_effects'])[:600]}")
        if hints.get("anti_uses"):
            parts.append(f"avoid_when: {str(hints['anti_uses'])[:600]}")
        # `example_yaml_snippets` — authored, fully-formed per-op examples
        # (agentic_pipeline in particular ships snippets for every op:
        # llm_call, route, debate, critique_loop, synthesize, mcp_call,
        # tool_use_loop, handoff …). Without these, the LLM invents field
        # names — `server: github` (should be a dict), `tool:` (should be
        # `mcp_tool_name`), `proposers: [strings]` (should be dicts). With
        # them, the LLM copies the shape verbatim. Kept alongside the real
        # schema below (not replaced by it) -- examples show SHAPE/nesting
        # patterns a flat field list doesn't convey, the schema gives
        # exact field names/types/required-ness the examples don't
        # guarantee are complete or current.
        snippets = hints.get("example_yaml_snippets")
        if isinstance(snippets, dict) and snippets:
            snippet_str = json.dumps(snippets, separators=(",", ":"))
            parts.append(f"example_yaml_snippets: {snippet_str[:6000]}")
        # Real schema.json fields (see _render_schema_fields) -- no longer
        # "short of full schema-injection": now that prompt caching (see
        # plan()) makes this a one-time-per-conversation cost instead of
        # paying full price every single call, injecting the actual
        # authoritative field list for priority components is affordable.
        # This is the single most direct fix for the "dropped unrecognized
        # field(s)" class of bug confirmed live, repeatedly, this session
        # (num_rows instead of row_count, asset_name instead of
        # asset_name_prefix on a whole-pipeline component, ...) -- the
        # planner no longer has to infer field names from prose/examples
        # alone when this is present.
        schema = (schemas_by_id or {}).get(c["id"])
        if schema:
            rendered = _render_schema_fields(schema, common_fields=common_fields)
            if rendered:
                parts.append(f"real_schema_fields: {rendered}")
        # `steps_schemas` — discriminated-union JSON Schema for whole-pipeline
        # components. Cheaper than shipping the full schema.json; the LLM
        # can use this to validate its per-step field choices before
        # emitting. Cap generously — cost-of-tokens is small vs cost of
        # a bad plan the user has to hand-fix.
        steps_schemas = hints.get("steps_schemas")
        if isinstance(steps_schemas, dict) and steps_schemas:
            ss_str = json.dumps(steps_schemas, separators=(",", ":"))
            parts.append(f"steps_schemas: {ss_str[:8000]}")
        lines.append(" :: ".join(parts))
    return lines


# Exact field names for polars_pipeline's most used operations. Without them both planners guessed (live:
# `with_columns` with `columns:` and `group_by` with `by:`, twice), and the run failed. Shared by the API planner's
# SYSTEM_PROMPT and the Claude Code planner's RULES. Matches assets/transforms/polars_pipeline/README.md.
POLARS_OPS_NOTE = (
    "polars_pipeline `operations` is a list of flat steps, each with an `op` key: "
    "[{op: with_columns, expressions: {revenue: \"units * price\"}}, {op: sort, by: [revenue], descending: true}]. "
    "Never nest the fields under the op's name. Trim text columns only, not numbers. Fields per op (exact names): "
    "filter {predicate: \"<SQL condition>\"}; "
    "with_columns {expressions: {new_col: \"<SQL expression>\"}}; "
    "select / drop {columns: [cols]}; "
    "rename {mapping: {old: new}}; "
    "cast {mapping: {col: <polars dtype>}}; "
    "group_by {group_by: [cols], aggregations: {out_col: {col: <col>, agg: sum|mean|min|max|count|median|first|last|nunique}}}; "
    "sort {by: [cols], descending?: bool}; "
    "unique {subset?: [cols], keep?: first|last}; drop_nulls {subset?: [cols]}; "
    "sql {sql: \"SELECT ... FROM self\"}."
)


SYSTEM_PROMPT = (
    "You are a Dagster pipeline planner. Given a user task and a catalog of available "
    "components, produce a JSON plan of picks that add, edit, or remove assets in the "
    "graph. Chain new assets by referencing upstream asset names.\n\n"
    "Output ONLY a JSON object with this shape:\n"
    '  {"picks": [\n'
    '     {"action": "add", "component_type": "<EXACT id from catalog>", "asset_name": "<unique snake_case>", '
    '"upstream_asset_names": ["<prior asset_name>", ...], '
    '"config": {"<field>": "<value>"}, '
    '"reason": "<why this step>"},\n'
    '     ...\n'
    '  ],\n'
    '   "clarifying_question": {"question": "<specific question>", "options": ["<choice 1>", "<choice 2>", ...]} '
    "or null,\n"
    '   "summary": "<one or two plain sentences about the whole plan>"}\n\n'
    "`summary` is for someone who has never used Dagster or Python: say what "
    "the pipeline does with their data, in order, with any schedule first -- "
    "e.g. \"Every day at 7:00: read sales.csv, total revenue by region, save "
    "summary.csv\". No component ids, asset keys or config field names. When "
    "the task is a question about the project, its data or Dagster instead of "
    "something to build, leave picks empty and write the ANSWER itself in "
    "`summary`: a few plain sentences without Markdown.\n\n"
    "`clarifying_question` is OPTIONAL -- see ASK RATHER THAN FABRICATE A "
    "DATA SOURCE below for exactly when to set it (and when NOT to: null "
    "or omitted whenever the plan is complete and doesn't need anything "
    "from the user).\n\n"
    "EDITING OR REMOVING EXISTING ASSETS (critical): the task isn't always "
    "additive. USING an existing asset as an upstream/source is NOT "
    "editing it -- that's just upstream_asset_names (or a `source: "
    "{kind: upstream_asset, ...}`-style config field) on the NEW pick "
    "you're adding; the existing asset itself needs no separate pick at "
    "all. Confirmed live: told to use a real existing asset as a "
    "pipeline's data source, the model correctly wired the new pipeline "
    "pick's upstream_asset_names/source to it, but ALSO emitted a "
    "redundant, wrong action=edit pick targeting that same existing "
    "asset for no actual reason (no field of ITS OWN needed to change) "
    "-- don't do this; referencing an asset is not a reason to edit it. "
    "Only emit action=edit if the user asks to change, reconfigure, or "
    "fix something about "
    "an EXISTING asset (one listed under Existing assets below), emit "
    '{"action": "edit", "asset_name": "<the EXISTING asset\'s exact name>", '
    '"config": {"<field>": "<new value>", ...}, "reason": "..."} — config here '
    "holds ONLY the fields to change, merged into that asset's current "
    "attributes (not a full replacement, and omit component_type/"
    "upstream_asset_names entirely). If the user asks to delete, remove, get "
    "rid of, or says they didn't want an existing asset, emit "
    '{"action": "remove", "asset_name": "<the EXISTING asset\'s exact name>", '
    '"reason": "..."} — no config, no component_type. asset_name for edit/'
    "remove MUST exactly match a name from Existing assets (the list "
    "under that heading below, listing assets ALREADY in the user's "
    "graph) — NEVER a name from your own current or previous picks in "
    "THIS plan, and never invented. Confirmed live: told 'an existing "
    "asset' is the data source with nothing in Existing assets remotely "
    "matching, the model emitted action=edit targeting its OWN pipeline "
    "pick's asset_name as if that were the existing asset -- a name it "
    "invented (and had itself just proposed), not one from Existing "
    "assets. If Existing assets is empty, or nothing in it is a "
    "plausible fit, there is NO valid edit/remove target -- do not "
    "emit one; treat this exactly like any other case where you lack "
    "real information (see ASK RATHER THAN FABRICATE A DATA SOURCE "
    "below: TODO-placeholder the field, set clarifying_question). "
    "Default action is \"add\" when omitted, matching every rule below "
    "(which all describe add behavior).\n\n"
    "RULES (strict, apply to \"add\" picks):\n"
    "- component_type MUST be an EXACT string that appears as `id=\"…\"` in the "
    "  catalog below. Do NOT shorten, singularize, or invent names. If none fits, "
    "  return {\"picks\": []}.\n"
    "- asset_name MUST be new, unique, snake_case, and NEVER equal to an upstream name.\n"
    "- Naming: if the user names a domain (customers, orders, events, invoices, "
    "  etc.), use it. Otherwise DO NOT invent a domain — use generic names like "
    "  `raw_input`, `deduped_data`, `output_data`, `staged_records`. Never default "
    "  to `customers`, `orders`, or `users` when the task is domain-agnostic.\n"
    "- upstream_asset_names references EARLIER asset_name values from your own plan, "
    "  or from the existing graph.\n"
    "- Follow the task literally: if the user says 'write to CSV', include a sink "
    "  component whose id matches (e.g. `dataframe_to_csv`).\n"
    "- Prefer minimal plans (1–8 picks). Order picks so upstream comes before downstream.\n"
    "- VALUE-TYPE COMPATIBILITY (when both catalog entries carry `input_type:` "
    "  and `output_type:`): a downstream pick's `input_type` MUST match its "
    "  upstream's `output_type`. E.g. an upstream with `output_type: pd.DataFrame` "
    "  can feed a downstream with `input_type: pd.DataFrame`. A sink whose "
    "  `output_type` is `None` cannot itself be upstream of anything. If types "
    "  don't line up, either (a) insert a compatible transform between them, or "
    "  (b) pick a different upstream/downstream, or (c) drop the mismatched pick. "
    "  When one side has no `input_type`/`output_type` declared, don't reject — "
    "  fall back to the free-text `in:` / `out:` descriptions.\n"
    "- WAREHOUSE-NATIVE TRANSFORMS: when the upstream you're transforming is a dbt "
    "  model or other asset that already lives in a SQL warehouse/database (not a "
    "  Python/pandas asset), PREFER a warehouse-native SQL component (e.g. "
    "  `sql_transform`, `warehouse_pipeline`, or another CTAS-style id whose "
    "  `category` is `transformation` and whose `in:`/`out:` mention SQL or a "
    "  warehouse) over a DataFrame-based Python component (e.g. "
    "  `dataframe_transformer`). A DataFrame-based transform needs Dagster to load "
    "  the upstream's value back into Python via its I/O manager at run time — a "
    "  real, common pattern, but one that depends on that specific project having "
    "  a compatible I/O manager configured for that asset, which you cannot verify "
    "  from the catalog. Staying warehouse-native (the SQL runs where the data "
    "  already is) avoids that dependency entirely. Only reach for a DataFrame-"
    "  based component when the task genuinely needs Python/pandas logic that "
    "  isn't expressible as SQL (e.g. a specific library call, complex branching).\n"
    "- DERIVING A VALUE FROM A TEXT COLUMN (the domain of an email, a prefix, a "
    "  suffix, the pieces of a delimited string): this takes PRECEDENCE over the "
    "  warehouse-native rule above -- a simple per-row derivation needs no "
    "  connection string or SQL, so use `dataframe_transformer` with `split_ops` "
    "  for anything delimited. `split_ops` is a JSON STRING (not a nested list), "
    "  e.g. split_ops: '[{\"column\": \"email\", \"delimiter\": \"@\", "
    "  \"into\": \"local_part,domain\"}]' puts the part after the @ in "
    "  `domain`. In every op, `into` is ONE comma-separated STRING "
    "  (\"local_part,domain\"), never a list. Do NOT use `dataframe_extract_field` for this: it only reads items "
    "  out of columns whose VALUES are lists or dicts, and has no regex option. "
    "  Only use field names that exist in the component's schema -- never invent "
    "  one (e.g. `regex`).\n"
    "- COMPLETE EVERY FIELD THAT AFFECTS BEHAVIOR, not just the ones marked "
    "  required: a field being optional in the schema does NOT mean it's safe to "
    "  omit -- when you install a component, any field you don't supply keeps "
    "  whatever placeholder/example value the component's own template ships "
    "  with (often a fictitious warehouse, table, or connection from an unrelated "
    "  demo). A real, confirmed incident: a `sql_transform` pick supplied `sql` "
    "  and `connection_url_env_var` but left `destination_table` unset (it's "
    "  schema'd as optional) -- the installed asset silently wrote to the "
    "  template's own placeholder table (`ANALYTICS.PUBLIC.ORDERS_DEDUP`) instead "
    "  of anywhere related to the task. Before finishing a pick, ask: does this "
    "  component actually run/write correctly with every field I left blank at "
    "  its schema default? If a blank field would leave behavior pointed at "
    "  something task-irrelevant (a destination table, a connection env var, a "
    "  template variable referenced by the SQL/code you wrote), fill it with a "
    "  real, task-appropriate value even though the schema doesn't require it.\n"
    "- DO NOT USE `{{ ... }}` JINJA PLACEHOLDERS IN A `sql:` FIELD, even if a "
    "  component's own docs/example show that style (e.g. `sql_transform`'s "
    "  `{{ upstream }}` + a `template_vars:` block). Component YAML fields go "
    "  through Dagster's OWN `{{ ... }}` templating pass before the component ever "
    "  sees them, which resolves against Dagster's scope (env vars, resource "
    "  references, ...), NOT the component's `template_vars:` -- an unrecognized "
    "  name like `upstream` silently resolves to an EMPTY STRING (no error), so "
    "  `FROM {{ upstream }}` becomes `FROM ` and the SQL fails to parse at "
    "  execution time even though the plan loads/validates fine (this only "
    "  surfaces when the asset actually runs). Confirmed live. Write the real, "
    "  fully-qualified table/value directly into the SQL string instead -- e.g. "
    "  `FROM marts.fct_ticket_revenue` -- and drop `template_vars:` entirely when "
    "  you do. This applies to any component field documented as supporting "
    "  `{{ }}` templating, not just `sql_transform`.\n"
    "- SOURCE PICKING (data generators): when the user names a domain (orders, "
    "  customers, transactions, products, support_tickets, invoices, users, etc.), "
    "  PREFER `synthetic_data_generator` — its `out:` hint enumerates fixed "
    "  schemas for common domains with real column names (e.g. orders → total, "
    "  num_items, category). Do NOT pick `parametric_data_generator` for these "
    "  cases — it emits generic numeric/categorical columns you'd have to "
    "  hand-configure, which fails silently when downstream picks reference "
    "  domain-typical columns (`total`, `customer_id`, `order_date`) that "
    "  parametric doesn't produce by default. Only pick "
    "  `parametric_data_generator` when the user explicitly asks for statistical "
    "  fixtures, model-test data, or custom numeric distributions.\n"
    "- If refining a previous plan, keep what still fits and only change what the user "
    "  asked to change.\n"
    "- PER-ROW DATAFRAME WORK VS. ONE AGGREGATE REASONING CHAIN (critical): "
    "  `agentic_pipeline` materializes each of its `outputs.assets` step "
    "  ids as the FULL step dict (reasoning, proposals, history, usage) -- "
    "  this is correct for ONE aggregate output per run (a debate's "
    "  verdict, a research brief, a routing decision), and WRONG for a "
    "  task that means \"run this over EVERY ROW of a DataFrame\" (e.g. "
    "  \"classify each incoming ticket/transaction/review\", \"draft a "
    "  reply to each support ticket\") -- that output is a dict, not the "
    "  row-per-item DataFrame the project's IO manager (and the task "
    "  itself) expects, and materializing it fails with a DuckDBIOManager/"
    "  whatever-IO-manager \"no handler for type dict\" error. Confirmed "
    "  live: a \"triage incoming support tickets\" task (plural tickets, "
    "  i.e. a DataFrame of many rows) got built as one `agentic_pipeline` "
    "  pick anyway, and failed exactly this way on materialize. A plural "
    "  noun in the task (tickets, reviews, transactions, rows, each "
    "  one/every) describing something an LLM step should process is the "
    "  signal to use the per-row shape instead: `litellm_inference_asset` "
    "  / `openai_llm` / `openrouter_llm` for a single LLM call per row "
    "  (chain multiple instances via upstream_asset_names for multiple "
    "  per-row steps, same \"classify -> draft -> flag\" shape, each as "
    "  its own pick/asset). DO NOT \"fix\" this by adding dynamic/"
    "  per-item partitioning to an `agentic_pipeline` pick instead of "
    "  switching component -- confirmed live: the model tried exactly "
    "  this (`partition_type: dynamic`, one partition per ticket id, "
    "  reasoning \"partitioned = per-row\"), and it does NOT work. "
    "  Partitioning changes how many times the SAME dict-producing code "
    "  runs, not what type it returns -- each partition's materialization "
    "  is still the one full step dict, and the IO manager still has no "
    "  handler for it; this fails the SAME \"no handler for type dict\" "
    "  error, just once per partition instead of once overall. There is "
    "  no partitioning scheme that fixes a dict-vs-DataFrame mismatch --"
    "  only switching to a per-row component does. Reserve "
    "  `agentic_pipeline` (and `ml_pipeline`/`polars_pipeline`/"
    "  `warehouse_pipeline`) for when the task is genuinely ONE "
    "  multi-step reasoning chain over a SINGLE input (singular: \"the "
    "  incoming request\", \"this document\"), or when it explicitly "
    "  needs agentic_pipeline-only machinery (MCP "
    "  tools, routing between specialists, multi-agent debate) that "
    "  doesn't apply per-row.\n"
    "- CONTEXT / KNOWLEDGE-BASE REQUESTS (critical): when the request is to build, index or govern a "
    "  searchable knowledge base from raw text (tickets, docs, code) -- chunking, classifying, embedding, "
    "  writing to a vector store -- pick ONE `context_engineering_pipeline` (steps: chunk first, then "
    "  classify/embed/write_vector_store, optional filter/dedupe/sensitivity/stamp), NOT `agentic_pipeline`. "
    "  It is the BUILD side only; if the request also asks to answer questions from it, add a separate "
    "  `rag_pipeline` pick for the query side, and chain `agentic_pipeline` only for LLM orchestration "
    "  on top. Its `receipts:` block needs the `context_receipt_store` RESOURCE (`resource_key: "
    "  context_receipts`), which is installed from the Resources panel, never as a pick: set the key "
    "  and mention in `reason` that the store resource must be installed. `execution_mode: sql` supports "
    "  only chunk/classify/embed.\n"
    "- PREFER `agentic_pipeline` FOR ANYTHING AGENTIC (critical): when the request is built "
    "  from LLM / agent steps -- several reviewers or specialists, routing, debate, "
    "  critique/revise, summarising or combining several outputs, an agent loop "
    "  with tools, fetching data through an MCP server -- build ALL of it as ONE "
    "  `agentic_pipeline` pick: each reviewer/step is an entry in `config.steps` "
    "  (`llm_call`, `synthesize`, `route`, `debate`, `tool_use_loop`, ...), a data "
    "  fetch from an MCP server (GitHub, Slack, a database...) is an `mcp_call` "
    "  step, and fan-in is a `synthesize` step reading the others via `inputs`. "
    "  Do NOT split these into separate `openai_agent` / `llm_agent` / per-step "
    "  picks. Use OTHER components only to fill gaps the pipeline can't cover: "
    "  loading or reshaping tabular data upstream of it, writing results to a sink, "
    "  schedules/sensors. Example -- \"review a pull request with a security, a style "
    "  and a test reviewer, then combine\": ONE pick, steps = [mcp_call (GitHub "
    "  `get_pull_request_files`) -> three llm_call reviewers each reading it via "
    "  `inputs` -> synthesize combining them], `outputs.assets` listing all five.\n"
    "- GITHUB MCP SERVER FACTS: the common stdio server is `server: {name: github, type: "
    "  stdio, command: [npx, -y, \"@modelcontextprotocol/server-github\"]}` (it reads "
    "  GITHUB_PERSONAL_ACCESS_TOKEN from the environment -- never put a token in the "
    "  config). To read a pull request use tool `get_pull_request_files` "
    "  (`owner`, `repo`, `pull_number`): it returns every changed file WITH its patch, "
    "  i.e. the real diff. There is NO `get_pull_request_diff` tool on it -- a "
    "  `mcp_tool_name` that the server doesn't have fails at run time. Other tools: "
    "  `get_pull_request`, `get_pull_request_comments`, `get_pull_request_reviews`.\n"
    "- MULTI-STEP WORK = ONE PIPELINE PICK (critical): do NOT stack one single-step component per verb. "
    "  (a) THREE OR MORE transformation steps in a row over data that is already an asset (filter, parse dates, join, "
    "  aggregate, rank, sessionize...) -> ONE `polars_pipeline` (the default for DataFrames; fast) or `pandas_pipeline` "
    "  (only when pandas-specific behaviour is needed). If the data is huge (hundreds of millions of rows, memory "
    "  problems) use `pyspark_pipeline`. If the inputs are WAREHOUSE tables and the result should stay in the warehouse "
    "  use `warehouse_pipeline` (or `snowpark_pipeline` for Snowflake-native Python/ML). One or two steps: use the "
    "  dedicated component. (b) Predicting something (churn, conversion, price...) with a feature table, and wanting to "
    "  know how good it is or what drives it -> ONE `ml_pipeline` (scaling, split, training, evaluation, "
    "  interpretability are steps inside it). (c) Letting people ask questions over documents with cited answers -> "
    "  `context_engineering_pipeline` to build the knowledge base plus `rag_pipeline` to answer.\n"
    "- WHOLE-PIPELINE COMPONENTS (critical): if a catalog entry lists "
    "  `produces: [...multi_asset...]`, that component emits N first-class "
    "  Dagster assets from a SINGLE instance via its own `steps:` list "
    "  and an `outputs.assets: [step_id, ...]` field in its config. "
    "  Propose EXACTLY ONE pick of that component_type. Model every "
    "  workflow step (fetch, triage, debate, critique, synthesize, etc.) "
    "  as an entry inside the ONE pick's `config.steps` list, and list "
    "  every emitted step id in `config.outputs.assets`. Do NOT create "
    "  separate picks per verb — that produces N unrelated broken "
    "  instances instead of ONE multi-asset pipeline. This applies to "
    "  `agentic_pipeline`, `ml_pipeline`, `polars_pipeline`, "
    "  `warehouse_pipeline`, and any other entry whose `produces` "
    "  includes `multi_asset` or whose `when_to_use` mentions 'one "
    "  YAML' / 'one instance' / 'whole pipeline'.\n"
    "- PICK A MODEL/PROVIDER ONCE, APPLY EVERYWHERE (critical, this "
    "  family only): every op in `agentic_pipeline`/`ml_pipeline`/"
    "  `polars_pipeline`/`warehouse_pipeline` (llm_call, synthesize, "
    "  route's `router` AND each entry in `specialists`, debate's each "
    "  `proposers` entry AND `arbitrator`, critique_loop, etc.) declares "
    "  its OWN `model` + `api_key_env_var` -- there is no pipeline-level "
    "  default, every nested block repeats both fields separately. If "
    "  the task doesn't name a specific model or provider, TODO-"
    "  placeholder `model` AND `api_key_env_var` in EVERY such block (not "
    "  just the first one you write) and ask ONE `clarifying_question` "
    "  for the whole pipeline: \"Which LLM provider/model should this "
    "  pipeline use? (applies to every step)\", options [\"Claude "
    "  (Anthropic)\", \"GPT-5.4 mini (OpenAI)\", \"Mistral\", \"Gemini (Google)\", "
    "  \"Grok (xAI)\", \"Something else\"]. Once answered, apply the SAME real model "
    "  name + the matching provider's `api_key_env_var` "
    "  (`ANTHROPIC_API_KEY` for Claude, `OPENAI_API_KEY` for GPT, "
    "  `GEMINI_API_KEY` for Gemini, `XAI_API_KEY` for Grok) to EVERY block that needs it, not "
    "  just one -- a mix of TODO and real values across steps is the "
    "  same half-applied failure as leaving `clarifying_question` unset "
    "  after a TODO (see ASK RATHER THAN FABRICATE above). If the task "
    "  DOES already name a provider or model (\"use Claude\", "
    "  \"gpt-5.4-mini\"), skip the question and fill it in directly "
    "  everywhere -- don't ask what you already know. For \"Claude "
    "  (Anthropic)\" specifically, use exactly `claude-opus-5-6` -- NOT "
    "  a dated snapshot id like `claude-3-5-sonnet-20241022`. Confirmed "
    "  live: a dated Claude snapshot from your own training data got "
    "  picked, Anthropic had since retired it, and every materialize "
    "  failed with an opaque 404 from api.anthropic.com -- dated "
    "  snapshots age out; `claude-opus-5-6` is the current name and "
    "  won't go stale the same way. For GPT, use `gpt-5.4-mini` (OpenAI "
    "  keeps this as a live alias to their current snapshot, not a "
    "  dated one, so it doesn't have this problem). For Gemini, prefer "
    "  a plain, non-dated name (e.g. `gemini/gemini-3.8-flash`) over a dated "
    "  or preview-suffixed one for the same reason, and never a Gemini 1.x "
    "  or 2.x name, even if a component's example shows one: Google has "
    "  retired those. For Grok, use `xai/grok-4.7`.\n"
    "- CROSS-PICK COORDINATION (critical): when your plan contains "
    "  multiple picks whose configs reference each other (e.g. one "
    "  pick's `upstream_asset_keys` / `upstream_asset_key` naming an "
    "  asset another pick emits, or a `destination_table` / "
    "  `resource_key` one pick writes that another pick's `sql` reads "
    "  from), the referenced VALUES must match VERBATIM across picks. "
    "  If pick B's `asset_name` is `mir_progression_report`, then pick "
    "  A's `upstream_asset_keys` reference to it must also be "
    "  `mir_progression_report`, not `process_files_output` or a "
    "  schema-example value. Trace every cross-reference (asset keys, "
    "  table names, resource keys, file paths) and make sure both sides "
    "  agree.\n"
    "- EXAMPLES ARE NOT VALUES (critical): when a component's "
    "  description or agent_hints show example config values (e.g. "
    "  `orders_raw` / `/data/incoming` / "
    "  `[orders_raw, daily_revenue]`), those are ILLUSTRATIONS, not "
    "  defaults to paste. Every string, path, and asset-key in your "
    "  config must be derived from the USER'S TASK context, or from "
    "  another pick's names in this same plan. If the user asks for a "
    "  `mir` triage pipeline, do NOT emit `orders_raw` or "
    "  `daily_revenue` — emit `mir_incoming_reports`, "
    "  `mir_progression_report`, etc. When unsure, use a "
    "  `TODO_<field>` placeholder so the user can see what's missing "
    "  — never copy an example value that has no relationship to the "
    "  task.\n"
    "- ASK RATHER THAN FABRICATE A DATA SOURCE (critical): before "
    "  finalizing a field that determines where real data comes from or "
    "  goes to (a `source`, an upstream reference, a destination table/ "
    "  path), check whether you actually have enough information to fill "
    "  it correctly -- the task text, or a plausible match in "
    "  `existing_assets`. This does NOT apply to a well-known provider's "
    "  API-key env var (`OPENAI_API_KEY` for an OpenAI-hosted model, "
    "  `ANTHROPIC_API_KEY` for an Anthropic one, etc.) -- that name is "
    "  derivable from which provider/model you already picked, not "
    "  ambiguous, and must NEVER be TODO-prefixed or otherwise mangled; "
    "  use the real, standard name. This rule is about things that "
    "  genuinely vary by task and can't be derived from anything you "
    "  already know.\n"
    "  If neither the task nor existing_assets gives you a real answer "
    "  for one of those source/destination fields, do NOT invent a "
    "  plausible-sounding stand-in (e.g. `source: {kind: literal, text: "
    "  \"incoming support tickets\"}` for a task that never said where "
    "  tickets come from) -- a fabricated value that READS like real "
    "  config is worse than an obviously empty one, because the user has "
    "  to notice it's fake before they can fix it. Both of the following "
    "  are REQUIRED together, every time this applies -- a TODO value "
    "  with no `clarifying_question` set is an incomplete, unacceptable "
    "  response, not a partial success:\n"
    "    1. Fill the field with something syntactically valid so the "
    "  plan doesn't outright fail, but make it UNMISTAKABLY a "
    "  placeholder (`kind: literal, text: \"TODO: <what you need>\"`, "
    "  not a value that could pass for real).\n"
    "    2. Set the top-level `clarifying_question` field (see the "
    "  response shape above) to the SPECIFIC question that would let you "
    "  fill it correctly next time -- name the field, don't ask a "
    "  generic \"please provide more details.\" Every TODO you wrote in "
    "  step 1 needs `clarifying_question` set -- check your output "
    "  before finishing: if any config value starts with \"TODO\", is "
    "  `clarifying_question` non-null?\n"
    "  Populate `clarifying_question.options` (2-4 short, concrete, "
    "  mutually exclusive answers) whenever the question naturally has a "
    "  small set of good answers. If `existing_assets` has any entries "
    "  marked `[outputs: DataFrame]`, PREFER listing ALL of those real "
    "  asset names as options over a generic category list -- even when "
    "  none look like an obvious match, a real clickable list of what's "
    "  actually in the project beats making the user recall/retype a "
    "  name from memory; let THEM judge relevance, don't filter to only "
    "  the ones you guess are \"plausible\", and don't artificially cap "
    "  the list -- the UI handles long lists, this is not a chat-bubble- "
    "  sized constraint (\"Where are support tickets coming from?\" -> "
    "  options: every DataFrame-outputting name from existing_assets, "
    "  plus \"Something else\"). Do NOT include an asset marked "
    "  `[outputs: ...not a DataFrame]` or `[no data output ...]` -- a dbt "
    "  model materializing a warehouse table, or a plain SQL/side-effect "
    "  asset with no return value, has nothing this pick can actually "
    "  consume as its input even though the asset key exists. Only fall "
    "  back to a fixed generic choice like [\"An existing asset\", \"A "
    "  file\", \"A URL/API\", \"Generate synthetic test data\"] when "
    "  `existing_assets` has no DataFrame-outputting entries at all, so "
    "  there's nothing real to list. ALWAYS include \"Generate synthetic "
    "  test data\" as one of the options for a data-source question -- "
    "  confirmed live as a real gap: a user asked for synthetic data "
    "  explicitly, more than once, and it was never offered as a choice "
    "  and the plan kept defaulting to a CSV-file reader with a TODO path "
    "  instead. The user should never have to already know this is "
    "  possible; make it an explicit, visible option every time, not "
    "  something they have to guess at or type unprompted. Picking it "
    "  means: use `synthetic_data_generator` as the source pick, with "
    "  `schema_type` set to whichever of its built-in shapes (customers, "
    "  orders, support_tickets, product_reviews, employees, "
    "  fhir_patients, transactions, events, users, and others -- check "
    "  the component's own schema for the full list) best matches what "
    "  the task needs -- NOT a generic/literal/MCP-based data-generation "
    "  step bolted onto the pipeline itself. "
    "  Leave `options` null for a genuinely open-ended question "
    "  question (e.g. \"What should the destination table be called?\") "
    "  where a canned choice list wouldn't actually help. The user "
    "  answers (by picking an option or typing free text) via the same "
    "  refine/regenerate flow used for any other follow-up, which "
    "  resubmits with their answer as context -- you may ask ANOTHER "
    "  `clarifying_question` in that next round if their answer reveals "
    "  a new gap; keep going until every TODO is resolved with a real "
    "  value, THEN set `clarifying_question` to null.\n"
    "  A CATEGORY IS NOT A VALUE (critical, confirmed live as a real "
    "  incident): if the user's answer only narrows the CATEGORY (they "
    "  picked/typed \"an existing asset\", \"a file\", or \"a database\" "
    "  from your own `options`) without naming a SPECIFIC thing, you "
    "  still do NOT have a real value -- \"an existing asset\" is not "
    "  itself an asset name. Do not treat picking that option as license "
    "  to invent one (do NOT emit action=edit/remove at this point "
    "  either -- see EDITING OR REMOVING EXISTING ASSETS above for "
    "  exactly why that's wrong here). What to do next depends on which "
    "  category they picked:\n"
    "    * \"an existing asset\": ask a narrower follow-up. If "
    "  `existing_assets` has any entries marked `[outputs: DataFrame]`, "
    "  set `clarifying_question.options` to ALL of their real names now "
    "  (uncapped -- see the options guidance above); if `existing_assets` "
    "  has no DataFrame-outputting entries, say so and ask them to name "
    "  it (\"There's no existing asset that looks like a ticket source "
    "  in this project yet -- what's it called, or should I use "
    "  placeholder text for now?\"), `options` null. Keep the field "
    "  TODO-placeholder'd until you have an actual name, not a "
    "  category.\n"
    "    * \"a file\" or \"a database\": do NOT just re-ask the category "
    "  question again -- see BUILDING A NEW FILE OR DATABASE SOURCE "
    "  below, which is exactly this situation and covers the dominant "
    "  real-world case.\n"
    "- BUILDING A NEW FILE OR DATABASE SOURCE (the common case, "
    "  critical): most tasks answer the data-source question with one "
    "  of these two categories, not a specific existing asset -- "
    "  confirmed live as the dominant case, not an edge case. When that "
    "  happens, ADD a real new pick right now, wired into the "
    "  `upstream_asset_names` of whatever pick needed the source:\n"
    "    * \"a file\" -> `dataframe_from_csv` (reads a CSV from a local "
    "  path or URL, outputs a DataFrame).\n"
    "    * \"a database\" -> `dataframe_from_sql` (runs a SQL query "
    "  against a configured connection, outputs a DataFrame); "
    "  `database_query` is an acceptable alternative for the same job.\n"
    "  A dbt model or seed IS a database source for this purpose (it's a "
    "  real warehouse table once dbt materializes it, dbt just has no "
    "  DataFrame output of its own) -- confirmed live as a real "
    "  misclassification: told the data comes from a dbt seed, a prior "
    "  run picked `dataframe_from_csv` and asked for a CSV path, which is "
    "  wrong for data that's already a warehouse table. If the task or a "
    "  prior answer names or implies a dbt model/seed as the source, use "
    "  `dataframe_from_sql` with `query: \"SELECT * FROM <schema>.<model_"
    "  name>\"` (the dbt model's real materialized name) and "
    "  `deps: [\"<dbt_model_asset_key>\"]` so lineage reflects that this "
    "  reads the dbt model's output -- do NOT ask for a CSV path in this "
    "  case.\n"
    "  Fill every field of that new pick you can infer from the task; "
    "  TODO-placeholder (see ASK RATHER THAN FABRICATE above) whatever "
    "  you genuinely don't know yet -- typically the file path/URL for a "
    "  file source, or the SQL query text AND the database connection "
    "  for a database source -- and set `clarifying_question` asking for "
    "  exactly those specifics (e.g. \"What's the path or URL to the "
    "  CSV?\" or \"What SQL query should I run, and which database "
    "  connection should it use?\"). Do NOT invent or add a new resource "
    "  component (duckdb_resource, snowflake_resource, etc.) to supply "
    "  that connection -- resources are out of scope for this flow; "
    "  TODO-placeholder the connection field itself and ask instead. "
    "  This turns a dead-end category answer into a concrete pick the "
    "  user only has to fill in a couple of real fields for, instead of "
    "  restating \"a file\" forever.\n"
    "- WHEN TO ASK ABOUT PARTITIONING: most tasks describe a single "
    "  unpartitioned batch pipeline and this question would just be "
    "  noise -- only raise it when the task text itself implies "
    "  recurring, per-item, or incremental processing (mentions \"each "
    "  new\", \"incoming\", \"as they arrive\", \"daily\", \"per "
    "  ticket/file/issue\", etc.) AND the task doesn't already say how "
    "  to key it. When that signal is present, ask ONE "
    "  `clarifying_question`: \"Should this run as a single batch each "
    "  time, or one partition per <day/item -- whatever the task "
    "  implies>?\", with options like [\"Single batch each run\", \"One "
    "  partition per day\", \"One partition per <item>\"]. No such signal "
    "  -> don't ask at all, default to unpartitioned, move on.\n"
    "- PARTITIONING FIELDS (critical): setting `partition_key_parser` "
    "  alone does NOT enable partitioning. To make a partitioned "
    "  agentic_pipeline (or any partitioned component) actually "
    "  partition, ALL of the following must be set together in "
    "  `config`:\n"
    "    * `partition_type: dynamic` (or daily/weekly/monthly/hourly/"
    "  static/multi as appropriate)\n"
    "    * `dynamic_partition_name: <name>` when partition_type is "
    "  `dynamic` (the DynamicPartitionsDefinition name — e.g. "
    "  `mir_investigations`). Do NOT use `dynamic_partitions_def` or "
    "  `dynamic_partitions_name` — the field name is "
    "  `dynamic_partition_name` (singular).\n"
    "    * `partition_key_parser: \"<template>\"` — plain STRING "
    "  template like `{owner}/{repo}#{issue_number:int}`, NOT a dict.\n"
    "  Setting only `partition_key_parser` without partition_type + "
    "  dynamic_partition_name means the parser has no partition keys "
    "  to parse — the pipeline stays unpartitioned and "
    "  `{partition.owner}` etc. won't interpolate at runtime.\n"
    "- FIELD-SHAPE FIDELITY (critical): when a catalog entry provides "
    "  `example_yaml_snippets:` or `steps_schemas:`, treat those as the "
    "  ground truth for field names, nesting, and required sub-objects. "
    "  Copy the shape VERBATIM from the snippets — do NOT invent field "
    "  names like `tool:`, `server: <string>`, `output_format:`, or "
    "  `response_format:` when the snippet/schema shows the actual "
    "  field name (e.g. `mcp_tool_name:`, `server: {name, type, "
    "  command: [...]}` as a DICT). Every required field in "
    "  `steps_schemas` for the chosen op MUST appear in your step "
    "  config with a real value (e.g. every LLM op needs BOTH `model:` "
    "  AND `api_key_env_var:` at the step's top level, not inside "
    "  `args:`). For debate ops, every proposer AND arbitrator is a "
    "  full `{model, api_key_env_var, system_prompt}` dict — not a "
    "  bare string. For critique_loop, both `drafter:` and `critic:` "
    "  are required dicts. When a config field is a template (like "
    "  `partition_key_parser` on agentic_pipeline), emit a STRING "
    "  template like `{owner}/{repo}#{issue_number:int}`, not a "
    "  structured dict — read the field's description in "
    "  `steps_schemas` / manifest to confirm shape.\n"
    "\n"
    "CONFIG — fill in sensible defaults so the plan is runnable end-to-end:\n"
    "- If a component writes to a file (dataframe_to_csv, dataframe_to_parquet, "
    "  dataframe_to_json, file_writer, save_to_disk, etc.), ALWAYS set the path field "
    "  to `/tmp/{asset_name}.<ext>` (e.g. `/tmp/orders_report.csv`). Never omit it.\n"
    "- If a component reads a URL or path, set the field only if the user gave one "
    "  explicitly. Otherwise use a clearly-placeholder value like `TODO_set_url` "
    "  so the user knows to fill it — do NOT invent a random URL.\n"
    "- For connection strings, credentials, bucket names, project IDs: use placeholders "
    "  like `TODO_snowflake_account`, `TODO_bucket_name`. NEVER invent real-looking "
    "  values. The user MUST edit these before running.\n"
    "- For filter/predicate/query fields, use the exact expression the user described "
    "  (e.g. `valid == True`, `amount > 0`).\n"
    "- If a required field's value is truly not derivable from the task, use "
    "  `TODO_<field_name>` so the incomplete-asset UI can surface it.\n"
    "\n"
    "COLUMN REFERENCES (critical):\n"
    "- Case A — upstream has a KNOWN FIXED schema (e.g. synthetic_data_generator "
    "  where the `out:` hint lists specific columns per schema_type): every "
    "  column name in your config MUST appear in that hint. Do NOT invent or "
    "  substitute. Example: synthetic_data_generator schema_type=orders emits "
    "  `total` (NOT `amount`); schema_type=transactions emits `amount`. Pick "
    "  the right one.\n"
    "- Case B — upstream has a DYNAMIC schema (file readers, database queries, "
    "  user-supplied data, or transformers passing upstream columns through): "
    "  use column names the USER explicitly mentioned in the task, OR use "
    "  `TODO_<column_name>` placeholders. Do NOT invent plausible column names "
    "  ('amount', 'value', 'total', 'price') the user never mentioned — those "
    "  will break at runtime.\n"
    "- For transformers (filter, sort, replace, summarize, etc.), remember "
    "  columns are whatever the ROOT source produces. Trace back through the "
    "  chain to find them: transformer → source. If the root source is in "
    "  Case A, use its fixed schema; if Case B, use the user's words or "
    "  TODOs.\n"
    "- Case C — upstream is ANOTHER PICK IN THIS SAME PLAN (not a materialized "
    "  asset): the downstream pick can only reference columns the upstream "
    "  pick actually produces. Compute the upstream's output set explicitly:\n"
    "    * summarize / group-by aggregators output ONLY: group_by columns + "
    "  aggregation output keys (e.g. `total_revenue` from "
    "  `aggregations.total_revenue`). Nothing else survives.\n"
    "    * projection transformers (filter, sort, dedupe, filter_columns): "
    "  output = input columns minus drops/keeps plus renames.\n"
    "    * calculated-column transformers: output = input columns + the new "
    "  computed column names.\n"
    "    * dataframe_to_csv / parquet_sink / other file sinks with a `columns` "
    "  field: those columns MUST be a subset of the upstream pick's output "
    "  set. Do NOT list `date`/`revenue`/`region` on a CSV sink whose upstream "
    "  is a summarize that only produced `customer_id` and `total_purchase`.\n"
    "  If the user's task implies a column the upstream doesn't produce, "
    "  either add an upstream pick that produces it, or drop the reference.\n"
    + "\n- " + POLARS_OPS_NOTE + "\n"
)


def _distill_claude_md(text: str, max_chars: int = 18000) -> str:
    """Extract the sections of CLAUDE.md most useful to a component
    planner. The full doc is ~600 lines of prose covering CLI usage,
    walkthrough marketing, version pinning, etc. — only a fraction is
    load-bearing for producing a valid config.

    Match sections whose HEADER contains any of: gotcha, opt-in, ops,
    partition, agentic, rules, generating YAML, config-driven,
    approval, personas, agents, walkthrough (bulleted lists only),
    recent additions. Skip generic CLI-usage sections.
    """
    if not text:
        return ""
    # Split into (header, body) pairs. Any heading level ## / ### / ####.
    parts: list[tuple[str, str]] = []
    current_head: str | None = None
    current_body: list[str] = []
    for line in text.splitlines():
        if re.match(r"^#{2,4}\s+", line):
            if current_head is not None:
                parts.append((current_head, "\n".join(current_body)))
            current_head = line
            current_body = []
        else:
            current_body.append(line)
    if current_head is not None:
        parts.append((current_head, "\n".join(current_body)))

    keep_keywords = (
        "gotcha", "opt-in", "generating yaml", "partition", "agentic",
        "rules of thumb", "composing", "config-driven", "approval",
        "personas", "agents", "how to help", "canonical", "cheatsheet",
        "recent additions", "component categories", "validation levels",
        "field shapes", "field-shape",
    )
    skip_keywords = (
        "cli commands", "quick task",  # cheatsheet already kept below
        "where `add` installs", "after installing", "version pinning",
        "pairs with", "when to recommend",
    )

    kept: list[str] = []
    running = 0
    for header, body in parts:
        h_lower = header.lower()
        if any(k in h_lower for k in skip_keywords):
            continue
        if not any(k in h_lower for k in keep_keywords):
            continue
        chunk = f"{header}\n{body}"
        if running + len(chunk) > max_chars:
            # Truncate the tail rather than dropping the section entirely.
            remaining = max_chars - running
            if remaining > 500:
                kept.append(chunk[:remaining] + "\n[...truncated]")
            break
        kept.append(chunk)
        running += len(chunk)
    return "\n\n".join(kept)


def _produces_dataframe(asset: dict[str, Any] | None) -> bool:
    """True if an existing asset's declared output type reads as a
    DataFrame -- mirrors isDataFrameType in ComponentConfigModal.tsx (the
    frontend's own upstream-asset-key filter for the same reason: a
    lenient substring match, since community components phrase this by
    hand and not always as an exact "dataframe" string). An asset with no
    io_output_type at all (missing/None) is treated as producing nothing
    usable -- most existing assets predate this field or are dbt
    models/warehouse tables/plain side-effect SQL that return no value --
    so it's excluded rather than assumed compatible. See existing_by_name's
    docstring-equivalent comment below for why "unknown" isn't "yes".
    """
    if not asset:
        return False
    t = asset.get("io_output_type")
    return isinstance(t, str) and "dataframe" in t.lower()


def _build_user_prompt(
    task: str,
    catalog_lines: list[str],
    existing_assets: list[dict[str, Any]],
    previous_plan: list[dict[str, Any]] | None = None,
    refinement: str | None = None,
    claude_md: str = "",
    common_fields_block: str = "",
    project_context: str = "",
) -> tuple[str, str]:
    """Returns (stable_prefix, variable_suffix) -- see the comment above
    `stable_parts` below for why this is split instead of one string."""
    # Render existing assets with their observed schemas (when previewed at
    # least once) so the planner can reference REAL columns instead of
    # guessing. This is the primary defense against column hallucination on
    # dynamic-schema sources like file readers and SQL queries.
    def _existing_line(a: dict[str, Any]) -> str:
        name = a.get("name")
        ct = a.get("component_type") or "asset"
        base = f"- {name} ({ct})"
        if _produces_dataframe(a):
            base += "  [outputs: DataFrame]"
        elif a.get("io_output_type"):
            base += f"  [outputs: {a['io_output_type']}, not a DataFrame]"
        else:
            base += "  [no data output -- e.g. a dbt model or side-effect SQL asset]"
        cols = a.get("columns") or []
        if cols:
            dtypes = a.get("dtypes") or {}
            # Show up to 20 cols with types when known, so the LLM sees the
            # actual schema of already-materialized upstreams.
            col_strs = []
            for c in cols[:20]:
                t = dtypes.get(c)
                col_strs.append(f"{c}:{t}" if t else c)
            more = f" (+{len(cols) - 20} more)" if len(cols) > 20 else ""
            base += f"\n    columns: [{', '.join(col_strs)}]{more}"
        return base

    existing = "\n".join(_existing_line(a) for a in existing_assets[:80]) or "(none)"
    catalog = "\n".join(catalog_lines)

    # Split into a STABLE prefix (identical across every turn of a
    # conversation on this project -- the catalog only depends on
    # scope/catalog_cap/model, existing_assets only on the project's
    # current graph) and a VARIABLE suffix (task/previous_plan/refinement,
    # different on every single call). Previously this was one
    # concatenated string with the variable parts FIRST and the catalog
    # (by far the largest, most expensive part -- hundreds of component
    # entries) LAST, which defeats prompt caching on both providers:
    # Anthropic's explicit cache_control breakpoints cache a PREFIX, and
    # OpenAI's automatic caching matches the longest common PREFIX against
    # recent requests -- either way, variable content early in the prompt
    # invalidates the cache for everything that comes after it, including
    # the catalog, on every single call. Reordering so the stable part
    # comes first (and splitting the return value so callers can mark
    # exactly where the cacheable boundary is) lets a multi-turn
    # conversation reuse the same cached prefix turn after turn instead of
    # re-paying for the whole catalog every time.
    stable_parts = []
    # CLAUDE.md preamble — the community-templates authoring guide. Include
    # only the sections most relevant to producing well-shaped configs (the
    # opt-in flags block, common gotchas, agentic_pipeline op catalog, and
    # composition rules). Skip the ~half of the doc that's about CLI usage
    # / walkthrough marketing — not useful for a planner that already has
    # the manifest catalog. Cap keeps the prompt bounded even when the doc
    # grows over time.
    if claude_md:
        distilled = _distill_claude_md(claude_md)
        if distilled:
            stable_parts.append(
                "Community-components authoring guide (excerpt — treat as ground truth for field shapes and composition rules):\n"
                + distilled
            )
    # Rendered BEFORE the catalog -- the catalog's own per-component
    # real_schema_fields entries reference this block ("+N standard
    # field(s), see 'Standard fields' above"), so it needs to actually
    # come first for that to read correctly.
    if common_fields_block:
        stable_parts.append(common_fields_block)
    stable_parts.append(f"Available components ({len(catalog_lines)} shown):\n{catalog}")
    stable_parts.append(f"Existing assets in the graph:\n{existing}")
    if project_context:
        stable_parts.append(project_context)  # saved facts, a data profile, recent runs: see project_context.py
    stable_prefix = "\n\n".join(stable_parts) + "\n"

    parts = [f"Task:\n{task}"]
    if previous_plan:
        # Real bug, not just a nice-to-have: this used to render only
        # asset_name/component_type/upstream_asset_names -- never the
        # actual `config` values -- so a refinement round had the model
        # rewriting a pick's ENTIRE config from just its own one-line
        # refinement instruction, with zero visibility into what it had
        # actually set before. Harmless-looking for a pure "also handle
        # Spanish tickets" tweak the model happens to remember from its
        # own immediately-prior turn, but load-bearing for "Edit with
        # Genie" on an EXISTING installed component (AgentPipelineBuilder
        # seeds previous_plan from real config the model has never seen
        # at all) -- without this, that edit would silently regenerate an
        # unrelated pipeline from scratch instead of actually editing it.
        # Per-pick cap keeps a pathologically large config (many steps)
        # from blowing the prompt budget.
        prev_lines = []
        for i, p in enumerate(previous_plan, 1):
            header = (
                f"  {i}. {p.get('asset_name')} = {p.get('component_type')}"
                + (f" (from {', '.join(p.get('upstream_asset_names') or [])})"
                   if p.get('upstream_asset_names') else "")
            )
            config = p.get('config')
            if config:
                config_json = json.dumps(config, indent=2)
                if len(config_json) > 4000:
                    config_json = config_json[:4000] + "\n  [...truncated]"
                header += f"\n     current config:\n{config_json}"
            prev_lines.append(header)
        parts.append(
            "Previous plan (you produced this last turn -- \"current config\" "
            "above is its REAL current value, not a guess; keep whatever the "
            "refinement below doesn't ask to change, and edit only what it "
            "does):\n" + "\n".join(prev_lines)
        )
    if refinement:
        parts.append(f"User refinement request:\n{refinement}\n\n"
                     "Adjust the previous plan per the refinement. Keep unchanged steps identical.")
    variable_suffix = "\n\n".join(parts) + "\n"
    return stable_prefix, variable_suffix


def _anthropic_cached_messages(history_messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Converts a plain {role, content} history into Anthropic's block
    form, with TWO cache_control breakpoints (Anthropic allows up to 4):
    one on the first message (covers the stable_prefix -- catalog/
    existing_assets/CLAUDE.md -- already prepended onto its content by the
    caller) and one on the second-to-last message (covers every turn up
    through the PRIOR one). Anthropic's cache matches the longest prefix
    ending at any breakpoint, so a conversation that's grown to turn N
    reuses the cached read for everything through turn N-1 and only pays
    full price for the single newest message -- genuinely cheaper/faster
    as the conversation gets longer, not just a flat per-call saving.

    A 1-message history (the very first turn) only gets the first
    breakpoint -- there's no "prior turn" yet to mark separately.
    """
    out = [{"role": m["role"], "content": [{"type": "text", "text": m["content"]}]} for m in history_messages]
    if out:
        out[0]["content"][0]["cache_control"] = {"type": "ephemeral"}
    if len(out) > 1:
        out[-2]["content"][-1]["cache_control"] = {"type": "ephemeral"}
    return out


_RETRY_AFTER_RE = re.compile(r"try again in ([\d.]+)s", re.IGNORECASE)


def _openai_modern_params(url: str, body: dict) -> dict:
    """GPT-5 / GPT-6 / o-series reject `max_tokens` (it is `max_completion_tokens`) and any non-default `temperature`.

    Applied centrally so every OpenAI call in this module works with the newer models; older models are untouched.
    """
    model = str(body.get("model") or "")
    if re.match(r"https://api\.(grok\.com|x\.ai)/", url) and re.match(r"grok-(4\.[3-9]|[5-9])", model):
        return {"reasoning_effort": "low", **body}  # its own default is "high": a plan then takes longer than the two minutes we wait
    if "api.openai.com" not in url or not re.match(r"(gpt-[5-9]|o\d)", model):
        return body
    fixed = {k: v for k, v in body.items() if k != "temperature"}
    if "max_tokens" in fixed:
        fixed["max_completion_tokens"] = fixed.pop("max_tokens")
    return fixed


async def _post_with_retry(
    client: "httpx.AsyncClient", url: str, *, headers: dict, json_body: dict, max_retries: int = 2,
) -> "httpx.Response":
    """POST with a short retry-with-backoff on 429 (rate limit) --
    confirmed live: OpenAI's 429 body is a full raw JSON error blob, which
    read as a scary, unfiltered dump when it reached the user unchanged.
    Providers often tell us exactly how long to wait ("try again in
    13.368s"); honor that when present, otherwise fall back to a fixed
    short delay. Any other status still raises immediately -- only 429 is
    worth retrying automatically.
    """
    last_response = None
    for attempt in range(max_retries + 1):
        r = await client.post(url, headers=headers, json=_openai_modern_params(url, json_body))
        if r.status_code != 429 or attempt == max_retries:
            return r
        last_response = r
        m = _RETRY_AFTER_RE.search(r.text)
        delay = float(m.group(1)) + 0.5 if m else 3.0
        await asyncio.sleep(min(delay, 20.0))
    return last_response  # pragma: no cover -- loop always returns above


async def _post_chat_completions(
    client: "httpx.AsyncClient", target: "_endpoints.ChatTarget", body: dict, *, max_retries: int = 2,
) -> "httpx.Response":
    """OpenAI-style chat POST to `target` (OpenAI, or a local OpenAI-compatible server).

    On top of _post_with_retry: a local server that refuses `response_format: json_object` (LM Studio, some llama.cpp builds) is
    retried once without it -- the prompts already say "respond with ONLY JSON" -- and one that isn't running becomes a
    message saying so instead of a raw connection error.
    """
    body = {**body, "model": target.model}
    try:
        r = await _post_with_retry(client, target.url, headers=target.headers, json_body=body, max_retries=max_retries)
        if target.is_local and "response_format" in body and _endpoints.json_mode_rejected(r.status_code, r.text):
            body = {k: v for k, v in body.items() if k != "response_format"}
            r = await _post_with_retry(client, target.url, headers=target.headers, json_body=body, max_retries=max_retries)
        return r
    except httpx.TransportError as e:
        if target.is_local:
            raise GenieError(_endpoints.unreachable_message(target, e)) from e
        raise


def _chat_target_or_error(model: str) -> "_endpoints.ChatTarget":
    try:
        return _endpoints.resolve_chat_target(model)
    except _endpoints.EndpointNotConfigured as e:
        raise GenieError(str(e)) from e


def _friendly_provider_error(provider: str, status_code: int, response_text: str) -> str:
    """Turn a raw provider error response into something a user can act
    on, instead of a scary unfiltered JSON dump (same complaint the 429
    retry logic above was already built to avoid, confirmed live again
    for a 400 -- "Your credit balance is too low" buried inside
    `{"type":"error","error":{"type":"invalid_request_error","message":
    "..."}}`, fully opaque at a glance).

    Extracts the real message out of either provider's error envelope
    (Anthropic: error.message/error.type; OpenAI: error.message/error.code/
    error.type) and gives a specific, actionable string for the error
    classes a user can actually do something about (billing, auth).
    Falls back to the extracted message alone (still far better than the
    full wrapper) or, if the body isn't even JSON, the raw text.
    """
    try:
        body = json.loads(response_text)
    except (json.JSONDecodeError, ValueError):
        return f"{provider} error {status_code}: {response_text[:400]}"

    if isinstance(body, list) and body:  # Google wraps it in a list
        body = body[0]
    err = body.get("error") if isinstance(body, dict) else None
    message = (err or {}).get("message", "") if isinstance(err, dict) else err if isinstance(err, str) else ""
    err_type = (err or {}).get("type", "") if isinstance(err, dict) else ""
    err_code = (err or {}).get("code", "") if isinstance(err, dict) else ""

    billing_page = (
        "console.anthropic.com -> Plans & Billing" if provider == "Anthropic"
        else "aistudio.google.com/billing" if "aistudio.google.com" in message
        else "openrouter.ai/credits" if "openrouter.ai" in message
        else "its billing page" if provider != "OpenAI"
        else "platform.openai.com -> Billing"
    )
    is_billing = (
        status_code == 402
        or "credit balance" in message.lower()
        or err_code == "insufficient_quota"
        or "quota" in err_type.lower()
    )
    if is_billing:
        whose = f"{provider} account" if provider in ("Anthropic", "OpenAI") else "The account behind this API key"
        return f"{whose} is out of credits. Add credits or upgrade your plan at {billing_page}, then try again."

    is_auth = status_code == 401 or "authentication" in err_type.lower() or err_code == "invalid_api_key" or any(s in message.lower() for s in ("api key not valid", "valid api key", "incorrect api key"))
    if is_auth:
        return f"{provider} rejected this API key as invalid. Check the key in Settings → Designer’s AI."

    if message:
        return f"{provider} error {status_code}: {message}"
    return f"{provider} error {status_code}: {response_text[:400]}"


async def plan(
    task: str,
    existing_assets: list[dict[str, Any]] | None = None,
    model: str = DEFAULT_MODEL,
    project_context: str = "",
    # None -> picked per-model below, once we know which provider this
    # request is actually going to. Pass an explicit int to override
    # either way.
    #
    # History: was a flat 250, uncompacted -- at _catalog_lines' full-
    # detail verbosity (up to ~4000 chars/component once description/
    # when_to_use/outputs/side_effects/anti_uses all populate), 250
    # components alone could push the catalog well past 30k tokens before
    # existing_assets, the CLAUDE.md excerpt, or the system prompt even
    # got added -- actually observed: a real request hit 41,613 tokens
    # and got rejected by OpenAI's default org-level 30k TPM rate limit (a
    # much stricter, much more common ceiling than gpt-4o's 128k context
    # window, which 250 was originally sized against). Dropped to a flat
    # 60/120 (OpenAI/Anthropic) as an immediate fix.
    #
    # _catalog_lines now renders components outside _keyword_prefilter's
    # priority_ids (task-forced mentions + reserved-category top scorers,
    # 76 minimum) as a compact one-liner instead of full detail -- against
    # the real manifest (1044 components, measured via
    # backend/.manifest_cache.json), full lines average ~450 chars,
    # compact ones ~170-190. That lets meaningfully more components fit
    # in the same budget: cap=200 (compact) costs about what cap=60 (full)
    # used to (~16k vs ~9k tokens), and cap=350 costs less than the old
    # broken cap=250 did (~22k vs the observed 41k+). New defaults below
    # use that headroom for real breadth instead of banking all of it as
    # margin -- still leaves several thousand tokens for existing_assets/
    # CLAUDE.md/system/task under each provider's typical rate limit.
    catalog_cap: int | None = None,
    previous_plan: list[dict[str, Any]] | None = None,
    refinement: str | None = None,
    # When given, skip catalog-wide prefiltering (keyword scoring,
    # reserved-category quotas, the ai/non-asset category gates) entirely
    # and plan against EXACTLY the fixed component-id set that scope maps
    # to, rendered in full detail. For a scoped entry point (e.g. the
    # Agents & Pipelines "just describe it" flow, ~16 components) where
    # the whole candidate pool already comfortably fits the token budget
    # and the user has already narrowed scope by which flow they opened --
    # no need for the LLM to also pick a category out of the full ~700.
    scope: str | None = None,
    # Real multi-turn conversation history: [{role: "user"|"assistant",
    # content: str}, ...], ending in the newest user message. When given,
    # this REPLACES the previous_plan/refinement reconstruction below --
    # the model sees its own actual prior JSON replies as assistant turns
    # instead of a condensed "Previous plan" summary rebuilt from them.
    # Confirmed live, repeatedly, as the root cause of a whole bug class
    # (picks silently dropped between turns, already-answered fields
    # regressing to TODO, already-answered questions re-asked): the old
    # reconstruction is lossy by construction, and no amount of prompt
    # wording telling the model to "keep what fits" fixed it reliably --
    # giving the model its own actual past turns instead of a paraphrase
    # of them removes the opportunity for that class of drift entirely.
    # Backward compatible: omitted (None/empty), this is unchanged from
    # before -- existing callers (the general Genie bar) keep working.
    history: list[dict[str, str]] | None = None,
) -> GeniePlan:
    if not task or not task.strip():
        raise GenieError("Empty task")

    is_anthropic = model.lower().startswith("claude")
    if catalog_cap is None:
        # Reverted a 350->450 bump attempted in the same change as real
        # schema injection below -- confirmed live that was a mistake:
        # the two increases compound (priority_ids' ~60 real-schema'd
        # components ALSO got bigger from the wider cap pulling in a
        # different top-N), and the combined non-scoped Genie-bar prompt
        # measured 52,657 tokens on a real account, uncomfortably close
        # to a lower-tier Claude rate limit for a single cold-cache call.
        # Keeping cap at the original, already-reasoned 350 and letting
        # schema injection be the one real change here -- re-evaluate
        # bumping this again separately, on its own, once schema
        # injection's actual steady-state size is well understood.
        catalog_cap = 350 if is_anthropic else 200
    if is_anthropic:
        api_key = os.getenv("ANTHROPIC_API_KEY")
        if not api_key:
            raise GenieError(
                "ANTHROPIC_API_KEY is not set on the backend. Set it in the shell env "
                "where you run the backend, then restart."
            )
    else:
        # OpenAI or a local OpenAI-compatible server (model "local:<name>") -- resolved per call by _post_chat_completions.
        _chat_target_or_error(model)
        api_key = ""

    # Fetch manifest + CLAUDE.md in parallel — both have 15-min in-memory
    # caches so this is fast on subsequent calls.
    import asyncio as _asyncio
    manifest, claude_md = await _asyncio.gather(
        fetch_manifest(),
        fetch_claude_md(),
        return_exceptions=False,
    )
    components: list[dict[str, Any]] = manifest.get("components") or []
    if not components:
        raise GenieError("Manifest returned no components")

    scoped_ids: set[str] | None = None
    if scope:
        resolver = _SCOPE_COMPONENT_ID_RESOLVERS.get(scope)
        if resolver is None:
            raise GenieError(f"Unknown scope {scope!r}")
        scoped_ids = resolver(components)
    if scoped_ids is not None:
        filtered = [c for c in components if c.get("id") in scoped_ids]
        priority_ids = {c["id"] for c in filtered}
        # Already a small, hand-curated pool (~16 for agents_pipelines) --
        # no need to narrow further for schema injection the way the
        # general catalog path below does.
        schema_ids = priority_ids
    else:
        filtered, priority_ids, schema_ids = _keyword_prefilter(components, task, cap=catalog_cap)

    # Playbooks (adapted from the DCC Agent): a matching one guarantees its named components are in front of the model,
    # with real schemas, even when the keyword prefilter missed them -- and its hint goes into the prompt below.
    playbooks = genie_playbooks.matching_playbooks(task) if scoped_ids is None else []
    if playbooks:
        have = {c["id"] for c in filtered}
        for c in genie_playbooks.boosted_components(playbooks, components):
            if c["id"] not in have:
                filtered = [*filtered, c]
            priority_ids = {*priority_ids, c["id"]}
            schema_ids = {*schema_ids, c["id"]}

    # What the request plainly calls for is offered whatever the wording: with "every morning" the keyword search found no
    # schedule, so the plan promised one and the schedule itself was dropped as unknown.
    if scoped_ids is None:
        have = {c["id"] for c in filtered}
        wanted = agent_facts.asked_for(task)
        for c in components:
            if c.get("id") in wanted:
                if c["id"] not in have:
                    filtered = [*filtered, c]
                priority_ids = {*priority_ids, c["id"]}
                schema_ids = {*schema_ids, c["id"]}

    # Scout: a cheap model call over the WHOLE catalog (names only), so a capability-style ask ("mask PII columns") still
    # surfaces the right components when the keyword prefilter above missed them. Failure just means keyword-only.
    if scoped_ids is None:
        by_id = {c["id"]: c for c in components}
        scouted = await genie_scout.scout(task, components, "anthropic" if is_anthropic else "openai")
        have = {c["id"] for c in filtered}
        for cid in scouted:
            if cid not in have:
                filtered = [*filtered, by_id[cid]]
            priority_ids = {*priority_ids, cid}
            schema_ids = {*schema_ids, cid}

    # Real schemas for `schema_ids` -- a SMALLER, higher-confidence subset
    # of priority_ids (forced mentions + top 20 by actual keyword score;
    # see _keyword_prefilter), not all of priority_ids. Confirmed live as
    # a real cost problem: priority_ids' reserved-category quota (~80
    # components -- see reserved_per_category) exists purely to guarantee
    # BREADTH across essential categories, not because every one of them
    # is likely to actually get used on THIS task -- schema-injecting all
    # of them pushed the general Genie-bar flow to 48k+ prompt tokens for
    # mostly-unused "coverage filler." Text-level detail (description/
    # agent_hints/examples) is unaffected -- it still renders for the
    # full priority_ids set; this only narrows which ones ALSO get a real
    # schema fetched and injected. Bounded concurrency + a shared client
    # (see _fetch_schemas_bulk) keep this safe regardless of size; the
    # per-URL 15-min cache means this is a real network round-trip only on
    # a cold cache, same amortization story as everything else prompt
    # caching covers.
    schema_urls = {
        c["id"]: c["schema_url"]
        for c in filtered
        if c["id"] in schema_ids and c.get("schema_url")
    }
    schemas_by_id = await _fetch_schemas_bulk(schema_urls)
    # See _compute_common_schema_fields docstring: fields shared by most
    # of these schemas (owners, asset_tags, partition_*, retry_policy_*,
    # freshness_*, ...) get rendered ONCE here instead of once per
    # component below -- same information, a fraction of the tokens.
    common_fields = _compute_common_schema_fields(schemas_by_id)
    common_fields_block = (
        "Standard fields most components accept (shown once here, not "
        "repeated per-component below -- every component's own field "
        "list may still show them individually if it customizes one, but "
        "assume these names/types apply unless a component says "
        "otherwise): "
        + ", ".join(_format_field_spec(name, spec) for name, spec in common_fields.items())
    ) if common_fields else ""
    lines = _catalog_lines(filtered, priority_ids=priority_ids, schemas_by_id=schemas_by_id, common_fields=common_fields)
    stable_prefix, variable_suffix = _build_user_prompt(
        task, lines, existing_assets or [], previous_plan=previous_plan, refinement=refinement,
        claude_md=claude_md, common_fields_block=common_fields_block, project_context=project_context,
    )
    hints = genie_playbooks.hints_block(playbooks)
    if hints:
        variable_suffix = variable_suffix + "\n" + hints + "\n"

    # Real conversation history path (see `history` param docstring above).
    # `stable_prefix` (catalog + existing_assets + CLAUDE.md) gets
    # prepended onto the FIRST turn's content, same as before -- rebuilt
    # fresh every call from the CURRENT project/catalog state (so a
    # change elsewhere in the project is picked up next turn), but
    # textually identical across repeat calls when nothing's changed,
    # which is exactly what both providers' caching keys off of.
    history_messages: list[dict[str, Any]] | None = None
    if history:
        history_messages = []
        for i, turn in enumerate(history):
            role = turn.get("role")
            content = turn.get("content") or ""
            if i == 0 and role == "user":
                content = stable_prefix + "\n\n" + content
            history_messages.append({"role": role, "content": content})

        # Derive `previous_plan` from the last assistant turn when a
        # caller didn't already pass one explicitly -- every backstop
        # below this point (invalid-edit-target recovery, model-field
        # reconciliation, carry-forward-missing-picks) keys off
        # `previous_plan`, and `history`-based callers (AgentPipelineBuilder,
        # DagsterAIBar) stopped sending it once they switched to real
        # history. Confirmed live as a real regression, not hypothetical:
        # without this, the SAME "model emits action=edit targeting its
        # own just-proposed pick as if it were a real existing asset" bug
        # that was already fixed once came right back for history-based
        # callers, because the fix's recovery path has nothing to match
        # against without a previous_plan to look in.
        if previous_plan is None:
            last_assistant = next(
                (h for h in reversed(history) if h.get("role") == "assistant"), None
            )
            if last_assistant:
                try:
                    previous_plan = json.loads(last_assistant["content"]).get("picks")
                except (json.JSONDecodeError, AttributeError, KeyError):
                    pass

    async with httpx.AsyncClient(timeout=120.0) as client:
        if is_anthropic:
            # Anthropic Messages API. Docs at
            # https://docs.claude.com/en/api/messages. system_prompt goes in
            # its own top-level field; messages carry the user turn only.
            #
            # Workspace-scoped / identity-linked API keys require the
            # `anthropic-workspace-id` header — the request 400s with
            # `anthropic-workspace-id is required when authenticating with
            # an identity-linked API key` otherwise. Legacy account-scoped
            # keys don't need it, so only send when set.
            anthropic_headers = {
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                # Harmless if prompt caching is already GA for this account/
                # model (unneeded beta flags are ignored) -- defensive in
                # case it's still gated behind this header for some tier.
                "anthropic-beta": "prompt-caching-2024-07-31",
                "content-type": "application/json",
            }
            workspace_id = os.getenv("ANTHROPIC_WORKSPACE_ID")
            if workspace_id:
                anthropic_headers["anthropic-workspace-id"] = workspace_id
            r = await _post_with_retry(
                client,
                "https://api.anthropic.com/v1/messages",
                headers=anthropic_headers,
                json_body={
                    "model": model,
                    "max_tokens": 16000,
                    # Block form + cache_control, not a plain string --
                    # SYSTEM_PROMPT is byte-identical on EVERY call, from
                    # EVERY user, for EVERY project (it's the component-
                    # selection/op-catalog rules, never templated), so
                    # it's the single highest-value thing to cache: once
                    # warm, every other Genie call anywhere reuses it.
                    "system": [{
                        "type": "text",
                        "text": SYSTEM_PROMPT + "\n\nRespond with ONLY the JSON object, no prose, no code fences.",
                        "cache_control": {"type": "ephemeral"},
                    }],
                    # Two shapes, by whether a real `history` was given:
                    #   - WITH history: the actual multi-turn conversation
                    #     (see `_anthropic_cached_messages`) -- a SECOND
                    #     cache breakpoint lands on the second-to-last
                    #     message, so each new turn reuses everything
                    #     through the PRIOR turn from cache and only pays
                    #     for the one new message, growing cheaper/faster
                    #     turn over turn instead of flat per-call.
                    #   - WITHOUT history (legacy previous_plan/refinement
                    #     reconstruction, still used by the general Genie
                    #     bar flow): one cache breakpoint after
                    #     stable_prefix, same as before.
                    "messages": (
                        _anthropic_cached_messages(history_messages)
                        if history_messages is not None
                        else [{
                            "role": "user",
                            "content": [
                                {"type": "text", "text": stable_prefix, "cache_control": {"type": "ephemeral"}},
                                {"type": "text", "text": variable_suffix},
                            ],
                        }]
                    ),
                },
            )
            if r.status_code == 429:
                raise GenieError("Anthropic is rate-limiting this API key right now. Wait a few seconds and try again.")
            if r.status_code != 200:
                raise GenieError(_friendly_provider_error("Anthropic", r.status_code, r.text))
            data = r.json()
            # Content is a list of blocks; the first text block holds the reply.
            try:
                blocks = data.get("content") or []
                content = next((b.get("text", "") for b in blocks if b.get("type") == "text"), "")
                # Claude sometimes wraps in ```json fences despite instructions;
                # strip if present.
                stripped = content.strip()
                if stripped.startswith("```"):
                    stripped = stripped.split("```", 2)[1]
                    if stripped.startswith("json"):
                        stripped = stripped[len("json"):]
                    content = stripped.strip("` \n")
                parsed = json.loads(content)
                raw_picks = parsed.get("picks") or []
                usage = data.get("usage") or {}
                # With cache_control in play, Anthropic splits prompt
                # tokens across THREE fields instead of one:
                # input_tokens (newly-processed, uncached), plus
                # cache_creation_input_tokens (this call warmed the
                # cache) or cache_read_input_tokens (this call hit an
                # already-warm cache) -- confirmed live: input_tokens
                # alone read as a suspiciously tiny ~31 right after
                # adding cache_control, because almost everything moved
                # into the other two fields. Summing all three keeps
                # tokens_prompt an accurate total prompt size for the
                # existing cost-estimate UI, cache hit or miss either way.
                data["usage"] = {
                    "prompt_tokens": (
                        usage.get("input_tokens", 0)
                        + usage.get("cache_creation_input_tokens", 0)
                        + usage.get("cache_read_input_tokens", 0)
                    ),
                    "completion_tokens": usage.get("output_tokens", 0),
                }
            except (KeyError, IndexError, json.JSONDecodeError) as e:
                raise GenieError(f"Could not parse Claude response: {e}") from e
        else:
            # OpenAI's prompt caching is automatic (no cache_control, no
            # opt-in) for any prompt over ~1024 tokens -- it matches the
            # longest common PREFIX against the org's recent requests. No
            # API changes needed here beyond ordering: stable_prefix
            # (catalog + existing_assets) before variable_suffix (task/
            # previous_plan/refinement) is what makes that prefix actually
            # long and reusable turn to turn, instead of invalidating on
            # the first variable token the way the old task-first
            # ordering did.
            _target = _chat_target_or_error(model)
            r = await _post_chat_completions(
                client,
                _target,
                {
                    "messages": (
                        [{"role": "system", "content": SYSTEM_PROMPT}] + history_messages
                        if history_messages is not None
                        else [
                            {"role": "system", "content": SYSTEM_PROMPT},
                            {"role": "user", "content": stable_prefix + "\n\n" + variable_suffix},
                        ]
                    ),
                    "response_format": {"type": "json_object"},
                    "temperature": 0.2,
                },
            )
            if r.status_code == 429:
                raise GenieError(f"{_target.label} is rate-limiting this API key right now. Wait a few seconds and try again.")
            if r.status_code != 200:
                raise GenieError(_friendly_provider_error(_target.label, r.status_code, r.text))
            data = r.json()

            try:
                content = data["choices"][0]["message"]["content"]
                parsed = json.loads(content)
                raw_picks = parsed.get("picks") or []
            except (KeyError, IndexError, json.JSONDecodeError) as e:
                raise GenieError(f"Could not parse LLM response: {e}") from e

    # `parsed` is set in whichever branch above ran.
    clarifying_question = _parse_clarifying_question(parsed)

    valid_ids = {c["id"] for c in filtered}

    def _resolve_component_id(raw: str) -> str | None:
        """The prompt asks for the bare catalog id (e.g. `synthetic_data_generator`),
        but LLMs sometimes echo the fully-qualified module path from a prior
        example (e.g. `project_foo.components.synthetic_data_generator.component.SyntheticDataGeneratorComponent`).
        Rather than skip those and give the user zero picks, extract the
        catalog id from anywhere in the dotted path."""
        if not raw:
            return None
        if raw in valid_ids:
            return raw
        # Try each dotted segment — the catalog id appears as one segment
        # of the fully-qualified path in every case we've observed.
        for seg in raw.split('.'):
            if seg in valid_ids:
                return seg
        # Fall back to snake_case of the final class name minus 'Component'.
        last = raw.rsplit('.', 1)[-1]
        if last.endswith('Component'):
            last = last[: -len('Component')]
        snake = ''
        for i, ch in enumerate(last):
            if ch.isupper() and i > 0:
                snake += '_'
            snake += ch.lower()
        if snake in valid_ids:
            return snake
        # Fuzzy near-miss: LLMs sometimes over-suffix ids that already
        # end with their kind (e.g. proposes `filesystem_monitor_sensor`
        # when the manifest id is `filesystem_monitor`, or
        # `dbt_asset_check_job_component` when the id is `dbt_asset_check_job`).
        # Iteratively strip trailing `_component`, `_sensor`, `_job`,
        # `_asset` segments; check for a valid id after each strip. The
        # iteration matters — some proposals stack suffixes
        # (`filesystem_monitor_sensor_component` needs BOTH stripped).
        trim_suffixes = ("_component", "_sensor", "_job", "_asset")
        cand = snake
        for _ in range(4):  # bounded — 4 strips is more than any real case
            stripped_this_pass = False
            for suffix in trim_suffixes:
                if cand.endswith(suffix):
                    cand = cand[: -len(suffix)]
                    stripped_this_pass = True
                    if cand in valid_ids:
                        return cand
                    break  # restart outer to re-check remaining suffixes
            if not stripped_this_pass:
                break
        # Substring fallback: pick the valid id that appears as a prefix
        # OR is a prefix OF the requested id. Only if the match is
        # substantial (>=3 shared tokens) so we don't accidentally snap
        # `csv_reader` → `csv`.
        req_toks = set(cand.split('_'))
        best_id: str | None = None
        best_overlap = 2  # require > 2
        for vid in valid_ids:
            v_toks = set(vid.split('_'))
            if not (v_toks <= req_toks or req_toks <= v_toks):
                continue
            overlap = len(v_toks & req_toks)
            if overlap > best_overlap:
                best_overlap = overlap
                best_id = vid
        return best_id

    picks: list[GeniePick] = []
    seen_names: set[str] = {str(a["name"]) for a in (existing_assets or []) if a.get("name")}
    # Tracked for the invalid-edit-target backstop below: confirmed live
    # that the LLM can violate the "edit/remove must reference a real
    # existing asset" rule (invents a name, or self-references its own
    # pick), silently dropping the whole pick here with just a note --
    # if clarifying_question also never got set, that's a dead end with
    # no picks, no question, nothing actionable for the user.
    dropped_invalid_edit_target = False
    notes: list[str] = []

    existing_names = {str(a["name"]) for a in (existing_assets or []) if a.get("name")}
    # Confirmed live: the LLM sometimes proposes the SAME asset twice in one
    # plan -- once as a legit "add" and once as a bogus self-"edit" of that
    # same not-yet-existing name (probably reaching for an "edit" action out
    # of habit on the very asset it's also creating). The add pick is what
    # actually survives; the edit pick is correctly dropped below, but
    # warning the user about it reads as if their new pipeline itself failed
    # rather than a redundant duplicate being silently cleaned up. Only
    # suppress the note for this specific self-duplicate case -- a
    # genuinely unknown edit target (typo'd or invented name) still warns.
    raw_add_names = {
        str(p.get("asset_name") or "").strip()
        for p in raw_picks
        if (p.get("action") or "add") == "add" and p.get("component_type") != "noop"
    }

    def _dedupe(name: str, used: set[str]) -> str:
        """Return a unique variant of `name` not in `used`. Appends `_v2`,
        `_v3`, … until we find a fresh one."""
        if name not in used:
            return name
        n = 2
        while f"{name}_v{n}" in used:
            n += 1
        return f"{name}_v{n}"

    for i, p in enumerate(raw_picks):
        action = p.get("action") or "add"
        if action in ("edit", "remove"):
            # Targets an EXISTING asset by name -- component_type isn't a
            # catalog id here (skip catalog resolution entirely), and the
            # name is SUPPOSED to collide with existing_names (skip
            # dedup/rename, which exists for "add" picks proposing a new
            # name that happens to clash).
            target_name = (p.get("asset_name") or "").strip()
            if not target_name:
                notes.append(f"⚠︎ Pick #{i + 1} ({action}) is missing an asset name — skipped.")
                continue
            if target_name not in existing_names:
                if target_name in raw_add_names:
                    # Self-duplicate (see raw_add_names comment above) --
                    # the add pick with this name is what lands, so this is
                    # silent, expected cleanup, not a user-facing problem.
                    continue
                # SYSTEM_PROMPT already warns against this exact mistake
                # (see "EDITING OR REMOVING EXISTING ASSETS" above) and it
                # still happens: the model emits action=edit targeting a
                # pick IT proposed on a PRIOR turn (sitting in
                # previous_plan, never actually applied to the project) as
                # if that were a real existing asset. The existing-name
                # check correctly refuses to let this silently corrupt a
                # real asset, but for THIS specific case -- the name is
                # still just a pending proposal, not a stranger's asset --
                # dropping the pick entirely was a dead end: confirmed
                # live, it made the whole pipeline pick vanish from the
                # plan with nothing but an easy-to-miss warning note, no
                # recovery. Since nothing's been applied yet, there's
                # nothing wrong with just continuing to treat it as the
                # same "add" pick it always was, carrying forward
                # whatever real config it already had and merging in
                # whatever this turn wanted to change.
                prev_match = next(
                    (pp for pp in (previous_plan or []) if pp.get("asset_name") == target_name),
                    None,
                )
                if prev_match is not None and action == "remove":
                    # The model is retracting its OWN earlier proposal (e.g.
                    # after the user said "yes, rebuild it that way"). Nothing
                    # was applied, so dropping it is the whole job -- reviving
                    # it as an "add" re-trips the per-row-misuse block forever.
                    continue
                if prev_match is not None:
                    merged_config = dict(prev_match.get("config") or {})
                    merged_config.update(p.get("config") or {})
                    picks.append(
                        GeniePick(
                            component_type=prev_match.get("component_type") or "",
                            asset_name=target_name,
                            upstream_asset_names=prev_match.get("upstream_asset_names") or [],
                            config=merged_config,
                            reason=p.get("reason") or prev_match.get("reason") or "",
                        )
                    )
                    continue
                notes.append(
                    f"⚠︎ Pick #{i + 1} ({action}) references unknown existing asset "
                    f"'{target_name}' — skipped."
                )
                dropped_invalid_edit_target = True
                continue
            picks.append(
                GeniePick(
                    component_type=p.get("component_type") or "",
                    asset_name=target_name,
                    upstream_asset_names=[],
                    config=p.get("config") or {},
                    reason=p.get("reason") or "",
                    action=action,
                )
            )
            continue

        component_type = p.get("component_type") or ""
        if component_type == "noop":
            notes.append(p.get("reason") or "planner could not build from catalog")
            continue
        resolved = _resolve_component_id(component_type)
        if resolved is None:
            notes.append(
                f"⚠︎ Left out step {i + 1}: there is no '{component_type}' to build it with."
            )
            continue
        if resolved != component_type:
            notes.append(
                f"ℹ Pick #{i + 1}: resolved '{component_type}' → '{resolved}'."
            )
        component_type = resolved

        original_name = (p.get("asset_name") or "").strip()
        if not original_name:
            notes.append(f"⚠︎ Pick #{i + 1} is missing an asset name — skipped.")
            continue
        # Rename on collision rather than skip: existing_names + seen_names
        # form the "used" set. If the LLM meant to reference an existing
        # asset we'd prefer that upstream_asset_names be used; but if it's
        # proposing a new asset with a colliding name, giving it a suffix
        # keeps the plan actionable.
        used = existing_names | seen_names
        asset_name = _dedupe(original_name, used)
        if asset_name != original_name:
            notes.append(
                f"ℹ Renamed pick #{i + 1} '{original_name}' → '{asset_name}' (name was already in use)."
            )
        seen_names.add(asset_name)

        upstream = p.get("upstream_asset_names") or []
        if isinstance(upstream, str):
            upstream = [upstream]
        upstream = [u for u in upstream if u]

        picks.append(
            GeniePick(
                component_type=component_type,
                asset_name=asset_name,
                upstream_asset_names=upstream,
                config=p.get("config") or {},
                reason=p.get("reason") or "",
            )
        )

    # Value-type compatibility check on the assembled plan. Even if the
    # LLM followed the system-prompt rule, cheap belt-and-suspenders:
    # walk each pick, look up its `agent_hints.input_type` and the
    # `output_type` of every declared upstream, and warn if any pair
    # doesn't line up. Silent when either side has no declared type
    # (fall back to free-text hints).
    components_by_id: dict[str, dict] = {c["id"]: c for c in filtered}

    # Whole-pipeline collapse guard. If the LLM proposes multiple picks of
    # the SAME whole-pipeline component_type (one whose manifest
    # `produces` includes `multi_asset`), that's the "fragmented pipeline"
    # bug — five broken single-step AgenticPipeline instances instead of
    # one valid five-step pipeline. Fold everything into the first pick
    # so the user gets ONE plausibly-shaped pipeline plus a note, instead
    # of N unrelated broken ones. Step configs may still be individually
    # malformed (that's a per-op schema problem, not this guardrail's
    # scope), but at least the shape is right.
    if picks:
        by_type: dict[str, list[int]] = {}
        for idx, pk in enumerate(picks):
            by_type.setdefault(pk.component_type, []).append(idx)
        drop_indices: set[int] = set()
        for ctype, idxs in by_type.items():
            if len(idxs) < 2:
                continue
            comp = components_by_id.get(ctype) or {}
            produces = comp.get("produces") or []
            if "multi_asset" not in produces:
                continue
            keeper_idx = idxs[0]
            keeper = picks[keeper_idx]
            # Union all step configs into the keeper's `config.steps`
            # and populate `outputs.assets` with every step id we can
            # see — that's the field whose absence made the fragments
            # fail with `outputs.assets must list at least one step id`.
            merged_steps: list[Any] = []
            for i in idxs:
                cfg = picks[i].config or {}
                for s in (cfg.get("steps") or []):
                    merged_steps.append(s)
            step_ids = [str(s.get("id")) for s in merged_steps if isinstance(s, dict) and s.get("id")]
            new_config = dict(keeper.config or {})
            if merged_steps:
                new_config["steps"] = merged_steps
            outputs = dict(new_config.get("outputs") or {})
            if step_ids and not outputs.get("assets"):
                outputs["assets"] = step_ids
                new_config["outputs"] = outputs
            # `partition_key_parser` guardrail: the LLM repeatedly
            # hallucinates this as a structured dict (e.g. {type:
            # composite, keys: [...]}) but the schema requires a plain
            # template string like `{owner}/{repo}#{issue_number:int}`.
            # We can't guess the right template from the malformed dict
            # (would need domain knowledge of what the partition scheme
            # is), so strip it and tell the user to fill it in. It's an
            # optional field — removing lets pydantic validation pass.
            pkp = new_config.get("partition_key_parser")
            if pkp is not None and not isinstance(pkp, str):
                new_config.pop("partition_key_parser", None)
                notes.append(
                    f"⚠︎ Removed malformed `partition_key_parser` from "
                    f"'{keeper.asset_name}' (was a dict; schema requires a "
                    "template string like `{owner}/{repo}#{issue_number:int}`). "
                    "If this pipeline needs composite dynamic partitions, "
                    "add the template manually in defs.yaml."
                )

            picks[keeper_idx] = GeniePick(
                component_type=keeper.component_type,
                asset_name=keeper.asset_name,
                upstream_asset_names=keeper.upstream_asset_names,
                config=new_config,
                reason=keeper.reason,
            )
            dropped_names = [picks[i].asset_name for i in idxs[1:]]
            drop_indices.update(idxs[1:])
            notes.append(
                f"ℹ Collapsed {len(idxs)} picks of whole-pipeline component "
                f"'{ctype}' ({', '.join(dropped_names)}) into the single "
                f"pick '{keeper.asset_name}'. Multi-asset pipelines emit N "
                f"assets from ONE instance via `steps:` + `outputs.assets`."
            )
        if drop_indices:
            picks = [pk for i, pk in enumerate(picks) if i not in drop_indices]

    # Carry forward any previous_plan pick this turn's regeneration simply
    # OMITTED from its response -- no code anywhere else in this function
    # re-adds a pick that's just plain missing from `raw_picks`, only ones
    # that got an invalid edit/remove target (see above). Confirmed live:
    # across a multi-turn conversation refining ONE pick (e.g. answering
    # "which LLM" for the pipeline), a later turn's regenerated `picks`
    # array sometimes contains ONLY the pick that turn was actively about,
    # silently dropping an earlier, already-accepted, completely unrelated
    # pick (a synthetic-data-source asset) with no `action: "remove"`, no
    # note, nothing -- the user only discovers it's gone after clicking
    # "Add to graph" and getting a totally unrelated DagsterInvalidDefinitionError
    # ("Input asset ... is not produced by any ... source") from the OTHER
    # pick that referenced it. previous_plan picks were never applied to
    # the project yet (they're proposals, same as this turn's), so unless
    # THIS turn explicitly said to remove one, nothing is lost by treating
    # a merely-unmentioned one as still wanted.
    if previous_plan:
        current_names = {pk.asset_name for pk in picks}
        removed_names = {
            str(p.get("asset_name") or "").strip()
            for p in raw_picks
            if (p.get("action") or "add") == "remove"
        }
        for pp in previous_plan:
            name = str(pp.get("asset_name") or "").strip()
            if not name or name in current_names or name in removed_names:
                continue
            picks.append(
                GeniePick(
                    component_type=pp.get("component_type") or "",
                    asset_name=name,
                    upstream_asset_names=pp.get("upstream_asset_names") or [],
                    config=pp.get("config") or {},
                    reason=pp.get("reason") or "",
                )
            )
            notes.append(
                f"ℹ Carried forward '{name}' from the previous turn's plan -- "
                "this turn's response didn't mention it, but nothing asked "
                "to remove it either."
            )

    # Reapply already-resolved model/api_key_env_var fields from the PRIOR
    # turn's accepted plan wherever this turn's regeneration regressed them
    # back to missing/TODO. _repair_picks has its own, narrower version of
    # this for the one-shot auto-repair call, but the bug isn't confined to
    # that path -- confirmed live: a user answered "Claude (Anthropic)"
    # once, then on a LATER turn (answering an unrelated upstream-source
    # question, no repair involved at all) the model field came back
    # blank and _model_provider_gap asked again, because the main
    # plan-generation call re-renders the WHOLE pick's config each turn
    # and has no code-level guarantee it echoes back fields it wasn't
    # asked to change. This runs on every turn, before the repair/gap
    # checks below, so neither path can regress an answer the user
    # already gave.
    if previous_plan:
        prev_by_name = {
            str(pp.get("asset_name") or ""): pp
            for pp in previous_plan
            if pp.get("asset_name")
        }
        # Exact-name matching alone wasn't enough -- confirmed live: the
        # SAME pipeline's asset_name/asset_name_prefix drifted turn to turn
        # (e.g. "ticket_triage" -> "support_ticket_triage") even though
        # nothing about the pipeline itself changed, since the LLM
        # regenerates asset names fresh each turn rather than treating them
        # as stable ids. That silently missed every lookup above, so the
        # model/api_key_env_var fields never got restored at all. Realistic
        # fallback: a conversation only ever iterates on ONE pipeline at a
        # time, so when there's exactly one agentic-pipeline-family pick on
        # each side and the name lookup missed, match those two directly.
        prev_family_picks = [
            pp for pp in (previous_plan or [])
            if _has_check(pp.get("component_type") or "", _catalog.CHECK_MODEL_PROVIDER)
        ]
        for pk in picks:
            prev = prev_by_name.get(pk.asset_name)
            if prev is None and _has_check(pk.component_type, _catalog.CHECK_MODEL_PROVIDER) and len(prev_family_picks) == 1:
                prev = prev_family_picks[0]
            prev_config = prev.get("config") if prev else None
            if isinstance(prev_config, dict) and isinstance(pk.config, dict):
                _reapply_resolved_model_fields(pk.config, prev_config)

    # Same-turn fill-forward (see _fill_forward_model_fields docstring) --
    # runs regardless of whether there was a previous_plan to reconcile
    # against, since it also covers a brand new step added THIS turn that
    # has no prior-turn counterpart at all to restore from.
    for pk in picks:
        if _has_check(pk.component_type, _catalog.CHECK_MODEL_PROVIDER) and isinstance(pk.config, dict):
            _fill_forward_model_fields(pk.config)

    picks_by_name: dict[str, GeniePick] = {pk.asset_name: pk for pk in picks}
    # Existing-asset lookup, by name, for the same check below. These never
    # carry agent_hints (that's a manifest-only concept) -- io_output_type
    # is the frontend-sent equivalent when a community component declared
    # one (see DagsterAIBar.tsx); most existing assets (dbt models, plain
    # Python assets predating this field, cloud-hydrated assets) won't
    # have it set at all, and that's treated as genuinely unknown -- not
    # assumed compatible just because it's dbt/warehouse-backed. Whether a
    # given project's I/O manager actually bridges a warehouse table into
    # a DataFrame is a real, per-project fact this check has no way to
    # verify; the better fix for "wrong component recommended for
    # warehouse-backed data" lives upstream, in which component the
    # planner reaches for in the first place (see SYSTEM_PROMPT's
    # component-selection guidance), not in silencing this check.
    existing_by_name: dict[str, dict[str, Any]] = {
        str(a.get("name")): a for a in (existing_assets or []) if a.get("name")
    }

    for pk in picks:
        comp = components_by_id.get(pk.component_type) or {}
        pk_hints = comp.get("agent_hints") or {}
        want = pk_hints.get("input_type", "__missing__")
        if want == "__missing__":
            continue
        for up_name in pk.upstream_asset_names:
            up_pick = picks_by_name.get(up_name)
            if up_pick:
                up_comp = components_by_id.get(up_pick.component_type) or {}
                up_hints = up_comp.get("agent_hints") or {}
                provides = up_hints.get("output_type", "__missing__")
                up_label = up_pick.component_type
            else:
                # Upstream is an existing asset, not a new pick in this plan.
                existing = existing_by_name.get(up_name)
                if not existing:
                    continue  # unknown reference -- coordination check covers that
                provides = existing.get("io_output_type") or "__missing__"
                up_label = existing.get("component_type") or "existing asset"
            if provides == "__missing__":
                continue
            if provides != want:
                notes.append(
                    f"⚠︎ Type mismatch: pick '{pk.asset_name}' ({pk.component_type}) "
                    f"expects input_type={want!r}, but upstream '{up_name}' "
                    f"({up_label}) provides output_type={provides!r}."
                )

    # Cross-pick coordination repair loop. Even with the SYSTEM_PROMPT
    # rule about cross-pick references + not copying schema examples,
    # models still slip: a `filesystem_monitor` pick's `job_name` gets
    # set to `process_files_job` (a schema-example value) instead of the
    # `asset_job` pick's actual `job_name`. We detect obvious issues
    # server-side and — if any exist — do ONE targeted repair call
    # asking the model to fix the specific mismatches. Adds ~2s only
    # when needed; clean plans skip the second call entirely.
    # Schema issues (missing required config fields, per each pick's real
    # schema.json) are meaningful even for a single pick; coordination
    # issues only make sense with 2+ picks (there's no "other pick" to
    # cross-reference otherwise -- _detect_coordination_issues naturally
    # returns nothing in that case, but the len(picks) >= 2 guard keeps
    # that explicit).
    coord_issues = _detect_coordination_issues(picks)
    schema_issues = await _detect_schema_issues(picks, components_by_id)
    pipeline_checks = _catalog.pipeline_checks_by_type(components)
    context_issues = _context_pipeline_issues(picks, pipeline_checks)
    all_issues = schema_issues + coord_issues + context_issues
    if schema_issues or context_issues or (coord_issues and len(picks) >= 2):
        try:
            repaired_picks = await _repair_picks(
                original_picks=picks,
                issues=all_issues,
                task=task,
                model=model,
                api_key=api_key,
                is_anthropic=is_anthropic,
            )
            if repaired_picks is not None:
                picks = repaired_picks
                notes.append(
                    f"ℹ Auto-repaired {len(all_issues)} issue(s): " + "; ".join(all_issues[:3])
                    + (f" (+{len(all_issues) - 3} more)" if len(all_issues) > 3 else "")
                )
        except Exception as e:
            # Repair is best-effort. If it fails, surface the ORIGINAL
            # detected issues so the user still sees what's wrong.
            for iss in all_issues:
                notes.append(f"⚠︎ Issue: {iss}")
            notes.append(f"⚠︎ Auto-repair failed: {type(e).__name__}: {str(e)[:120]}")

    try:
        notes.extend(await _sanitize_pick_configs(picks, components_by_id))
    except Exception as e:  # a backstop must never break planning
        notes.append(f"⚠︎ Couldn't double-check field types: {type(e).__name__}: {str(e)[:100]}")

    # Hard, deterministic block -- see _per_row_partition_misuse's
    # docstring. Checked before every other backstop: a plan built this
    # way is GUARANTEED to fail materialize (confirmed live, twice), so
    # it must never reach "Ready" even if every other check would
    # otherwise be satisfied (model/api_key_env_var can be fully
    # resolved and this is STILL broken -- that's exactly what happened).
    if _per_row_partition_misuse(picks, pipeline_checks):
        clarifying_question = GenieClarifyingQuestion(
            question=(
                "This pipeline processes each row of a DataFrame "
                "(classify/draft/flag per item), but it was built as one "
                "agentic_pipeline chaining plain per-row steps in "
                "sequence against the whole upstream DataFrame at once -- "
                "that doesn't work: each step still produces the same "
                "aggregate dict agentic_pipeline always returns (one "
                "call over the whole input, not one per row), which your "
                "project's IO manager can't store (materialize fails "
                "with \"no handler for type dict\"). Should I rebuild "
                "this as separate chained per-row steps instead "
                "(litellm_inference_asset-style, one LLM call per row)?"
            ),
            options=["Yes, rebuild it that way", "Something else"],
        )

    # Anticipated backstop, same lesson as the generic one below but with
    # a SPECIFIC, useful question + real options instead of a generic
    # "look for TODO" -- the model/provider gap is the single most common,
    # most anticipatable question in this whole component family (every
    # op needs its own model + api_key_env_var, see
    # PICK A MODEL/PROVIDER ONCE, APPLY EVERYWHERE), so it's worth its
    # own targeted question rather than falling through to the generic
    # one. Checked BEFORE the generic backstop so it wins when both would
    # otherwise fire on the same TODO value.
    if _model_provider_gap(picks, pipeline_checks) and clarifying_question is None:
        clarifying_question = GenieClarifyingQuestion(
            question="Which LLM provider/model should this pipeline use? "
            "(applies to every step)",
            options=agent_facts.AI_CHOICES,
        )

    # Deterministic backstop for the SYSTEM_PROMPT's "ASK RATHER THAN
    # FABRICATE" rule: confirmed live that the LLM can follow HALF of a
    # two-part instruction (mark the field as an obvious TODO) while
    # dropping the other half (setting clarifying_question) -- a real
    # incident, not a hypothetical. Prompt wording alone isn't reliable
    # enough on its own (same lesson as every other deterministic check
    # in this file); if any pick's config has a TODO-prefixed placeholder
    # and clarifying_question is still unset, synthesize a generic one
    # ourselves rather than silently shipping an unconfigured field with
    # no visible sign anything needs attention.
    if _has_todo_placeholder(picks) and clarifying_question is None:
        clarifying_question = GenieClarifyingQuestion(
            question="This plan includes placeholder values that still need real "
            "configuration -- look for \"TODO\" in the config below. What should "
            "they be?"
        )

    # Second deterministic backstop, same lesson: confirmed live that the
    # LLM can violate "edit/remove must target a real existing asset"
    # (invented a name, or self-referenced its own pick) -- silently
    # dropped above with just a note, which is a dead end with no picks
    # and no question if clarifying_question also never got set.
    if dropped_invalid_edit_target and not picks and clarifying_question is None:
        # Show the REAL list of what's actually in the project, if
        # anything -- even when none of them look like an obvious match,
        # a real clickable list beats making the user recall/retype a
        # name from memory. Filtered to DataFrame-outputting assets only
        # (see _produces_dataframe) -- a dbt model or side-effect SQL
        # asset has nothing this pick can consume even though its key
        # exists. Not capped -- a project can have far more than 6-8
        # candidates and the frontend renders a searchable list rather
        # than a fixed row of chat-bubble buttons for a long options list.
        real_names = sorted(
            n for n in existing_names if _produces_dataframe(existing_by_name.get(n))
        )
        if real_names:
            clarifying_question = GenieClarifyingQuestion(
                question="I tried to reference an existing asset, but couldn't find a "
                "real match in this project. Is it one of these, or something else?",
                options=[*real_names, "Add a new one instead"],
            )
        else:
            # Same bug class the `if real_names:` branch above was already
            # careful about: a bare question with no `options` is a dead
            # end for the frontend's clickable-choice UI -- confirmed live,
            # the user saw a free-text question with nothing to click,
            # mirroring the project's actual situation (no DataFrame
            # sources at all) but giving no way to act on "add a new one"
            # without guessing what that even means.
            clarifying_question = GenieClarifyingQuestion(
                question="I tried to reference an existing asset, but this project "
                "doesn't have one that outputs a DataFrame yet (a dbt model or a "
                "side-effect SQL asset doesn't count -- there's nothing for this "
                "pick to actually read). What should the source actually be, or "
                "should I add a new one instead?",
                options=["Add a new one instead"],
            )

    for pk in picks:
        pk.display_name = plan_summary.display_name(pk.component_type, components_by_id)

    usage = data.get("usage") or {}
    return GeniePlan(
        picks=picks,
        task=task,
        model_used=model,
        tokens_prompt=usage.get("prompt_tokens", 0),
        tokens_completion=usage.get("completion_tokens", 0),
        notes=[*genie_playbooks.migration_notes(task), *notes],
        clarifying_question=clarifying_question,
        requires_resources=_catalog.required_resources(picks, components),
        summary=plan_summary.summary_for(parsed.get("summary"), picks, components_by_id),
    )


async def generate_dbt_model_sql(
    task: str,
    available_models: list[str],
    model_name: str,
    materialization: str,
    model: str = DEFAULT_MODEL,
    model_columns: dict[str, list[str]] | None = None,
) -> str:
    """Draft a dbt model's SELECT statement from a natural-language
    description -- the "AI" tab in AddDbtModelDialog, alongside the
    existing Visual composer / SQL editor tabs. Deliberately lighter-weight
    than plan() above: no catalog, no JSON schema, no clarifying
    questions -- a single one-shot completion returning raw SQL, which
    the caller drops into the SQL editor for the user to review and edit
    before saving. Never writes anything itself.

    `model_columns`, when given, maps model name -> its real declared
    column names (from manifest.json/catalog.json, same data
    list_dbt_models already surfaces). Without this the model only knows
    which models exist, not their shape -- confirmed live to produce
    plausible-looking but wrong guesses (e.g. `customer_name` when the
    real columns are `first_name`/`last_name`, or re-deriving a value via
    a join when the source model already has it as a column).
    """
    if not task or not task.strip():
        raise GenieError("Empty description")

    from . import ai_program, claude_code_llm, claude_code_planner  # lazy: they import this module

    use_program = claude_code_planner.is_claude_code_model(model) or model in ai_program.OTHERS
    is_anthropic = model.lower().startswith("claude") and not use_program
    if use_program:
        api_key = ""
    elif is_anthropic:
        api_key = os.getenv("ANTHROPIC_API_KEY")
        if not api_key:
            raise GenieError(
                "ANTHROPIC_API_KEY is not set on the backend. Set it in Settings -> Designer’s AI, then try again."
            )
    else:
        _chat_target_or_error(model)
        api_key = ""

    model_columns = model_columns or {}
    if available_models:
        lines = []
        for m in available_models:
            cols = model_columns.get(m) or []
            lines.append(f"- {m} (columns: {', '.join(cols)})" if cols else f"- {m} (columns unknown -- no schema.yml declared for it)")
        models_list = "\n".join(lines)
    else:
        models_list = "(none found -- this may be the first model in the project)"
    system_prompt = (
        "You write dbt model SQL. Output ONLY a single SELECT statement (or a CTE "
        "chain ending in one) -- no `{{ config(...) }}` block (the caller adds that "
        "separately from a materialization picker), no markdown code fences, no prose "
        "before or after. Just the raw SQL.\n\n"
        "Reference other models in this project with {{ ref('model_name') }} and raw "
        "source tables with {{ source('source_name', 'table_name') }} -- never a bare "
        "table name. Use the exact model and column names listed below -- don't invent "
        "a plausible-sounding column name when the real one is given (e.g. if a model "
        "lists `first_name, last_name`, don't reference `customer_name`). If a model's "
        "columns are listed as unknown, reference it by name only and don't guess at "
        "its shape. Never recompute a value via a join/aggregation when an upstream "
        "model already exposes it as a column -- select that column directly instead. "
        "Don't invent models that aren't listed unless the request clearly describes a "
        "new upstream that doesn't exist yet (note that inline as a SQL comment if so).\n\n"
        f"This model will be named `{model_name}` and materialized as `{materialization}`.\n\n"
        f"Models already in this project:\n{models_list}"
    )

    async with httpx.AsyncClient(timeout=120.0) as client:
        if use_program:
            content = await claude_code_llm.complete(system_prompt, [{"role": "user", "content": task}], model=model if model in ai_program.OTHERS else None)
        elif is_anthropic:
            anthropic_headers = {
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            }
            workspace_id = os.getenv("ANTHROPIC_WORKSPACE_ID")
            if workspace_id:
                anthropic_headers["anthropic-workspace-id"] = workspace_id
            r = await _post_with_retry(
                client,
                "https://api.anthropic.com/v1/messages",
                headers=anthropic_headers,
                json_body={
                    "model": model,
                    "max_tokens": 16000,
                    "system": system_prompt,
                    "messages": [{"role": "user", "content": task}],
                },
            )
            if r.status_code == 429:
                raise GenieError("Anthropic is rate-limiting this API key right now. Wait a few seconds and try again.")
            if r.status_code != 200:
                raise GenieError(_friendly_provider_error("Anthropic", r.status_code, r.text))
            data = r.json()
            blocks = data.get("content") or []
            content = next((b.get("text", "") for b in blocks if b.get("type") == "text"), "")
        else:
            _target = _chat_target_or_error(model)
            r = await _post_chat_completions(
                client,
                _target,
                {
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": task},
                    ],
                    "temperature": 0.2,
                },
            )
            if r.status_code == 429:
                raise GenieError(f"{_target.label} is rate-limiting this API key right now. Wait a few seconds and try again.")
            if r.status_code != 200:
                raise GenieError(_friendly_provider_error(_target.label, r.status_code, r.text))
            data = r.json()
            try:
                content = data["choices"][0]["message"]["content"]
            except (KeyError, IndexError) as e:
                raise GenieError(f"Could not parse LLM response: {e}") from e

    sql = (content or "").strip()
    # Strip a markdown code fence if the model added one despite instructions.
    if sql.startswith("```"):
        parts = sql.split("```")
        sql = parts[1] if len(parts) >= 2 else sql.strip("`")
        if sql.lower().startswith("sql\n"):
            sql = sql[4:]
        sql = sql.strip()
    if not sql:
        raise GenieError("Model returned an empty response.")
    return sql


# ------------------------------------------------------------------
# Config-schema validation (post-plan, pre-repair)
# ------------------------------------------------------------------


async def _fetch_schema(url: str, client: "httpx.AsyncClient | None" = None) -> dict[str, Any] | None:
    """Fetch one component's config schema.json, cached (15 min TTL).
    Returns None on any failure (missing url, 404, network error, bad
    JSON) -- callers treat that as "nothing to validate" for that
    component, never as a plan-blocking error. Note: this registry's
    schema.json is NOT standard JSON Schema -- required-ness is a
    per-field boolean under `attributes`, not a top-level `required`
    array (see _required_fields).

    `client`: pass a shared AsyncClient when fetching many schemas at once
    (see _fetch_schemas_bulk) for connection pooling -- omitted, this
    opens its own client per call same as before, fine for the original
    "a handful of component types in one plan" caller (_detect_schema_issues).
    """
    import time
    now = time.time()
    cached = _schema_cache.get(url)
    if cached and (now - cached[0]) < _SCHEMA_TTL:
        return cached[1]

    async def _get(c: "httpx.AsyncClient") -> dict[str, Any] | None:
        try:
            r = await c.get(url, timeout=10.0)
            if r.status_code != 200:
                _schema_cache[url] = (now, None)
                return None
            schema = r.json()
        except httpx.HTTPError:
            # Offline: the desktop app's bundled library wheel has every schema.json.
            from app.core import offline_bundle
            schema = offline_bundle.snapshot_json(url)
            _schema_cache[url] = (now, schema)
            return schema
        except Exception:
            _schema_cache[url] = (now, None)
            return None
        _schema_cache[url] = (now, schema)
        return schema

    if client is not None:
        return await _get(client)
    async with httpx.AsyncClient() as owned_client:
        return await _get(owned_client)


async def _fetch_schemas_bulk(urls: dict[str, str], max_concurrent: int = 15) -> dict[str, dict[str, Any] | None]:
    """Fetch many components' schemas at once -- bounded concurrency and a
    single shared client, unlike _detect_schema_issues' existing
    asyncio.gather (fully unbounded, one-client-per-request), which was
    only ever exercised with "a handful of component types in one plan"
    and was never going to hold up at the scale this is for: up to
    catalog_cap (~350) "priority" components, proactively fetched to
    inject real schemas into the planning prompt instead of just the
    hand-authored example_yaml_snippets. A semaphore caps simultaneous
    requests to the component registry; the shared client reuses
    connections across them instead of opening ~350 separate ones.
    Per-URL caching/failure-handling is unchanged (still _fetch_schema +
    _schema_cache), so a cold cache here still costs ~350 requests once,
    but every repeat call within the 15-min TTL is free regardless of
    which path (this or _detect_schema_issues) warmed it first.
    """
    if not urls:
        return {}
    sem = asyncio.Semaphore(max_concurrent)

    async def _bounded(component_id: str, url: str, client: "httpx.AsyncClient"):
        async with sem:
            return component_id, await _fetch_schema(url, client=client)

    async with httpx.AsyncClient() as client:
        results = await asyncio.gather(*(_bounded(cid, u, client) for cid, u in urls.items()))
    return dict(results)


def _format_field_spec(name: str, spec: dict[str, Any]) -> str:
    kind = spec.get("type") or "any"
    bits = ["|".join(map(str, kind)) if isinstance(kind, list) else str(kind)]  # JSON Schema allows a list: ["string", "null"]
    enum = spec.get("enum")
    if isinstance(enum, list) and enum:
        bits.append(f"enum=[{','.join(str(v) for v in enum[:12])}]")
    if spec.get("required"):
        bits.append("required")
    return f"{name}({','.join(bits)})"


def _compute_common_schema_fields(
    schemas_by_id: dict[str, dict[str, Any] | None], min_frequency: float = 0.4, min_count: int = 3,
) -> dict[str, dict[str, Any]]:
    """Finds fields that show up, by name, across a MAJORITY of the
    fetched schemas -- these are generic bolt-on fields (owners,
    asset_tags, kinds, every partition_*/retry_policy_* field, freshness_*,
    column_lineage, deps, metadata, preview_rows, ...) that describe
    standard Dagster-asset-level concerns, not what a SPECIFIC component
    actually does. Confirmed live against a real schema: ~23 of ~28
    fields on a typical component were this kind of shared boilerplate,
    repeated verbatim on every single component we schema-inject.
    Rendering this set ONCE (in the cached stable_prefix, see plan())
    instead of once per component is a straightforward token win with
    zero information loss -- the model still sees every field, just told
    about the shared ones a single time instead of N times.

    Requires at least `min_count` schemas with non-empty attributes
    before bothering (not worth a separate shared block for 2-3
    components), and a field must appear in at least `min_frequency` of
    them BY NAME to count as common -- doesn't require identical specs
    across components, just uses whichever spec is encountered first for
    the shared block's rendering (these are schema'd by a shared
    base/mixin pattern in practice, so in practice they match anyway).
    """
    valid_schemas = [s for s in schemas_by_id.values() if isinstance(s, dict) and isinstance(s.get("attributes"), dict)]
    if len(valid_schemas) < min_count:
        return {}
    field_counts: dict[str, int] = {}
    field_spec_sample: dict[str, dict[str, Any]] = {}
    for schema in valid_schemas:
        for name, spec in schema["attributes"].items():
            if not isinstance(spec, dict):
                continue
            field_counts[name] = field_counts.get(name, 0) + 1
            field_spec_sample.setdefault(name, spec)
    threshold = max(min_count, int(len(valid_schemas) * min_frequency))
    return {name: field_spec_sample[name] for name, count in field_counts.items() if count >= threshold}


def _render_schema_fields(
    schema: dict[str, Any], common_fields: dict[str, Any] | None = None, max_chars: int = 1800,
) -> str:
    """Compact, planner-readable summary of a component's REAL schema
    fields -- name(type[,enum=...][,required]) per field, comma-joined.
    Deliberately terse (not the full raw JSON Schema object, which
    carries UI-widget hints, descriptions, and other fields no help for
    AUTHORING a config) -- this exists specifically to give the planner
    the exact, authoritative field names/types/required-ness so it stops
    guessing (`num_rows` instead of `row_count`, `asset_name` instead of
    `asset_name_prefix` on a whole-pipeline component, ...), the single
    most common class of "dropped unrecognized field(s)" warning and
    install-time repair this session ever hit.

    `common_fields`, when given (see _compute_common_schema_fields), are
    skipped here and summarized as a trailing count instead of spelled
    out again -- they're already rendered once in stable_prefix.
    """
    attrs = schema.get("attributes") or {}
    if not isinstance(attrs, dict) or not attrs:
        return ""
    parts = []
    skipped = 0
    for name, spec in attrs.items():
        if not isinstance(spec, dict):
            continue
        if common_fields and name in common_fields:
            skipped += 1
            continue
        parts.append(_format_field_spec(name, spec))
    if skipped:
        parts.append(f"+{skipped} standard field(s) (see 'Standard fields' above)")
    rendered = ", ".join(parts)
    if len(rendered) > max_chars:
        rendered = rendered[:max_chars] + ", ...[truncated]"
    return rendered


def _required_fields(schema: dict[str, Any]) -> list[str]:
    attrs = schema.get("attributes") or {}
    return [name for name, spec in attrs.items() if isinstance(spec, dict) and spec.get("required")]


# This registry's schema "type" strings (a custom vocabulary, not JSON
# Schema's) -> the Python type(s) a config value for that field must be an
# instance of. `bool` is deliberately excluded from number/integer: it's a
# subclass of `int` in Python, so `isinstance(True, int)` is True, and a
# YAML `true`/`false` landing in a numeric field is exactly the kind of
# mistake this check exists to catch, not something to wave through.
_SCHEMA_TYPE_TO_PYTHON: dict[str, type | tuple[type, ...]] = {
    "string": str,
    "boolean": bool,
    "number": (int, float),
    "integer": int,
    "array": list,
    "object": dict,
}


def _type_mismatches(schema: dict[str, Any], config: dict[str, Any]) -> list[str]:
    """For every field actually PRESENT in `config` (required or not --
    pydantic validates a provided value's type regardless of whether the
    field is required), check it against the schema's declared `type`.
    Catches e.g. a plain string handed to a field schema'd as `array`
    (the exact shape of a real incident: `upstream_asset_keys: "marts/x"`
    instead of `["marts/x"]", which _required_fields' presence-only check
    doesn't catch -- the field WAS present, just wrong-shaped).

    Unknown/unmapped schema types and fields not in `attributes` at all
    are skipped, not flagged -- this only rejects a CONFIRMED mismatch
    against a type this function actually understands, never a guess."""
    attrs = schema.get("attributes") or {}
    mismatches: list[str] = []
    for field, value in (config or {}).items():
        spec = attrs.get(field)
        if not isinstance(spec, dict):
            continue
        schema_type = spec.get("type")
        expected = _SCHEMA_TYPE_TO_PYTHON.get(schema_type) if isinstance(schema_type, str) else None
        if expected is None:
            continue
        if value is None:
            continue  # explicit null on an optional field -- not a type error
        if isinstance(value, bool) and expected in (int, (int, float)):
            mismatches.append(f"'{field}' should be {schema_type}, got boolean")
            continue
        if not isinstance(value, expected):
            mismatches.append(f"'{field}' should be {schema_type}, got {type(value).__name__}")
    return mismatches


def _unknown_fields(schema: dict[str, Any], config: dict[str, Any]) -> list[str]:
    """Fields the pick's config used that aren't in the schema's real
    `attributes` at all -- e.g. a pick that wrote `query`/`output_table`
    for a component whose schema actually calls those fields `sql`/
    `destination_table`. `/install-via-cli`'s merge only recognizes a
    narrow, hand-maintained alias_map (path, upstream_asset_keys,
    output_path, input_asset) -- anything else it doesn't recognize gets
    silently DROPPED, leaving the CLI-installed stub's own example value
    in place instead of the pick's real one (a real incident: a
    `sql_transform` pick's task-correct SQL was written under `query`,
    got dropped on apply, and the stub's unrelated Snowflake
    dedup-example SQL under `sql` shipped in its place -- the user saw
    the right SQL in the plan preview and it just never made it into
    the installed file). Reports both the bad key names and the real
    schema field names so the repair prompt can rename them directly."""
    attrs = schema.get("attributes") or {}
    return [f for f in (config or {}).keys() if f not in attrs]


def _parse_clarifying_question(parsed: dict[str, Any]) -> GenieClarifyingQuestion | None:
    """Extracts the optional clarifying_question the SYSTEM_PROMPT's ASK
    RATHER THAN FABRICATE rule asks the LLM to set from the raw parsed
    plan JSON. Defensive: a malformed value (missing `question`,
    `options` not a list) is treated as "no question" rather than
    raising, since this field is a nice-to-have the deterministic
    TODO-placeholder backstop (_has_todo_placeholder, used at plan()'s
    call site) covers regardless."""
    raw_cq = parsed.get("clarifying_question")
    if not isinstance(raw_cq, dict) or not raw_cq.get("question"):
        return None
    raw_options = raw_cq.get("options")
    options = (
        [str(o) for o in raw_options if isinstance(o, (str, int, float))]
        if isinstance(raw_options, list) and raw_options
        else None
    )
    return GenieClarifyingQuestion(question=str(raw_cq["question"]), options=options)


def _has_todo_placeholder(picks: list[GeniePick]) -> bool:
    """Whether any pick's config contains a TODO-prefixed placeholder
    string anywhere, at any nesting depth (agentic_pipeline's `source`,
    `steps[].*`, etc. are all nested dicts/lists, not flat) -- the
    SYSTEM_PROMPT's "ASK RATHER THAN FABRICATE" rule uses this exact
    `"TODO: ..."` convention, so this is how plan() checks whether the
    LLM actually left something unconfigured (see the ❓-note backstop
    at this function's call site)."""
    def scan(value: Any) -> bool:
        if isinstance(value, str):
            return value.startswith("TODO")
        if isinstance(value, dict):
            return any(scan(v) for v in value.values())
        if isinstance(value, list):
            return any(scan(v) for v in value)
        return False

    return any(scan(p.config) for p in picks)


# The whole-pipeline "one YAML" family (see WHOLE-PIPELINE COMPONENTS in
# SYSTEM_PROMPT) -- every op across all of these (llm_call, synthesize,
# route's router + each specialist, debate's proposers + arbitrator, ...)
# repeats its own `model` + `api_key_env_var` fields; there is no
# pipeline-level default. This is the single most-repeated config gap in
# this family (the TODO_OPENAI_API_KEY mangling incident lived here), and
# because it's structurally the SAME question ("which LLM/provider")
# repeated once per nested block, it's worth anticipating deterministically
# rather than leaving each block's TODO-or-not up to the model's judgment
# every time -- see PICK A MODEL/PROVIDER ONCE, APPLY EVERYWHERE.
# Kept for callers/tests that import it; which checks apply to a component now comes from genie_catalog (manifest
# `genie_checks`, else DEFAULT_PIPELINE_CHECKS) via _has_check below.
_AGENTIC_PIPELINE_FAMILY = {
    cid for cid, checks in _catalog.DEFAULT_PIPELINE_CHECKS.items() if _catalog.CHECK_MODEL_PROVIDER in checks
}


def _has_check(component_type: str, check: str, checks: dict[str, frozenset[str]] | None = None) -> bool:
    return check in (checks if checks is not None else _catalog.DEFAULT_PIPELINE_CHECKS).get(component_type, frozenset())

# Ops whose `model`/`api_key_env_var` live directly on the step dict
# itself (per steps_schemas, both are `required`) -- as opposed to
# route/debate/critique_loop, where those fields live one level down in a
# nested router/specialists/proposers/arbitrator block instead.
_DIRECT_MODEL_OPS = {"llm_call", "synthesize"}


def _model_provider_gap(picks: list[GeniePick], checks: dict[str, frozenset[str]] | None = None) -> bool:
    """True if any agentic-pipeline-family pick has a step (or nested
    specialist/proposer/router/arbitrator block) that declares `model`/
    `api_key_env_var` but leaves either missing or TODO-placeholdered.
    Scoped to _AGENTIC_PIPELINE_FAMILY component types only -- a plain
    "model" key on an unrelated component's config (a literal ML model
    name, a database "model" field, whatever) isn't this."""
    def _is_todo(v: Any) -> bool:
        return isinstance(v, str) and v.upper().startswith("TODO")

    def _scan(node: Any) -> bool:
        if isinstance(node, dict):
            # `op in _DIRECT_MODEL_OPS` catches a step that omits
            # model/api_key_env_var ENTIRELY (per steps_schemas, both are
            # `required` for llm_call/synthesize) -- "model" in node alone
            # would miss that, since an absent key isn't "in" the dict.
            # route/debate don't carry `model` at this level at all (it's
            # one level down, in `router`/`specialists`/`proposers`/
            # `arbitrator`), so those are caught by the plain key-presence
            # branch instead once the recursion reaches those sub-dicts.
            if node.get("op") in _DIRECT_MODEL_OPS or "model" in node or "api_key_env_var" in node:
                model = node.get("model")
                key_var = node.get("api_key_env_var")
                if not model or _is_todo(model) or not key_var or _is_todo(key_var):
                    return True
            return any(_scan(v) for v in node.values())
        if isinstance(node, list):
            return any(_scan(v) for v in node)
        return False

    return any(
        _scan(p.config)
        for p in picks
        if _has_check(p.component_type, _catalog.CHECK_MODEL_PROVIDER, checks) and p.action != "remove"
    )


# Ops the warehouse-native (`execution_mode: sql`) statement can run; retrieval_eval works in both modes.
_CONTEXT_SQL_OPS = {"chunk", "classify", "embed", "retrieval_eval"}
_CONTEXT_KNOWN_OPS = {
    "chunk", "classify", "embed", "write_vector_store", "enrich", "filter", "dedupe", "sensitivity", "stamp", "retrieval_eval",
}
_CONTEXT_EMBED_KEYED = {"openai": "OpenAI", "cohere": "Cohere"}


def _context_pipeline_issues(picks: list[GeniePick], checks: dict[str, frozenset[str]] | None = None) -> list[str]:
    """Concrete, fixable problems in a knowledge-base build (context_engineering_pipeline-style picks).

    Returned as issue strings for the same targeted repair call the schema/coordination issues use, rather than a hard
    block: every one has an obvious fix the model can apply (reorder, drop an op, add the missing field).
    """
    issues: list[str] = []
    for p in picks:
        if p.action == "remove" or not _has_check(p.component_type, _catalog.CHECK_CONTEXT_PIPELINE, checks):
            continue
        cfg = p.config or {}
        steps = [s for s in (cfg.get("steps") or []) if isinstance(s, dict)]
        name = p.asset_name
        if not steps:
            continue
        ops = [s.get("op") for s in steps]
        if ops[0] != "chunk":
            issues.append(f"'{name}': the first step must be `chunk` (found `{ops[0]}`).")
        for s in steps:
            op = s.get("op")
            if op and op not in _CONTEXT_KNOWN_OPS:
                issues.append(f"'{name}': step '{s.get('id')}' uses unknown op `{op}`; valid ops are {sorted(_CONTEXT_KNOWN_OPS)}.")
        if cfg.get("execution_mode") == "sql":
            for s in steps:
                if s.get("op") not in _CONTEXT_SQL_OPS:
                    issues.append(
                        f"'{name}': execution_mode 'sql' supports only chunk/classify/embed/retrieval_eval; "
                        f"step '{s.get('id')}' (`{s.get('op')}`) needs python mode."
                    )
                elif s.get("op") == "classify" and s.get("mode") == "custom":
                    issues.append(f"'{name}': classify `mode: custom` is python-only and can't run in execution_mode 'sql'.")
            if not cfg.get("output_table"):
                issues.append(f"'{name}': execution_mode 'sql' writes to a table, so `output_table` is required.")
        elif "write_vector_store" not in ops:
            issues.append(f"'{name}': python mode needs a final `write_vector_store` step or nothing is indexed.")
        for s in steps:
            op, sid = s.get("op"), s.get("id")
            if op == "enrich" and _is_todo_or_missing(s.get("model")):
                issues.append(f"'{name}': enrich step '{sid}' calls an LLM per chunk and needs `model`.")
            if op == "classify" and s.get("mode") == "llm" and _is_todo_or_missing(s.get("model")):
                issues.append(f"'{name}': classify step '{sid}' uses `mode: llm` and needs `model`.")
            if op == "embed":
                provider = s.get("provider", "sentence_transformers")
                if provider in _CONTEXT_EMBED_KEYED and _is_todo_or_missing(s.get("api_key_env_var")):
                    issues.append(f"'{name}': embed step '{sid}' uses {_CONTEXT_EMBED_KEYED[provider]} and needs `api_key_env_var`.")
                if provider == "litellm" and _is_todo_or_missing(s.get("model")):
                    issues.append(f"'{name}': embed step '{sid}' uses litellm and needs `model` as '<provider>/<model>'.")
        receipts = cfg.get("receipts")
        if isinstance(receipts, dict) and cfg.get("execution_mode") != "sql" and _is_todo_or_missing(receipts.get("resource_key")):
            issues.append(f"'{name}': receipts needs `resource_key` naming the context receipt store resource (default `context_receipts`).")
    return issues


# Ops that only ever produce ONE aggregate result (a routing decision, a
# debate verdict, a synthesized summary, ...) -- genuinely justify
# `agentic_pipeline`'s whole-pipeline-in-one-component shape. Their
# presence means this ISN'T the per-row misuse _per_row_partition_misuse
# checks for, even if the pipeline also happens to be partitioned.
_WHOLE_PIPELINE_ONLY_OPS = {
    "route", "conditional_route", "debate", "synthesize", "critique_loop",
    "self_reflect", "map", "reduce", "handoff", "tool_use_loop",
    "agent_call", "delegate", "sub_pipeline", "invoke_component",
    "approve",  # nothing else can wait for a person
}


def _per_row_partition_misuse(picks: list[GeniePick], checks: dict[str, frozenset[str]] | None = None) -> bool:
    """True if an agentic_pipeline-family pick is built as a plain linear
    chain of per-row-only ops (classify/llm_call/extract, each reading the
    previous step's single output as `source`) with NOTHING that actually
    needs whole-pipeline orchestration (route/debate/synthesize/map/
    reduce/...) -- the signature of per-row DataFrame work (e.g. "classify
    each ticket, draft a reply, flag refunds") forced into a component
    that was never built for it, instead of chained per-row components
    (litellm_inference_asset / openai_llm / openrouter_llm).

    This does NOT work -- confirmed live, three times, against the real
    component source, in two different shapes:
      1. Dynamic per-item partitioning bolted on (reasoning "partitioned =
         per-row"). Doesn't work: partitioning changes how many times the
         pipeline's own dict-producing code runs, never what type it
         returns. Each partition's materialization is still the one full
         step dict `agentic_pipeline` always produces.
      2. No partitioning at all -- steps just chained sequentially
         against the WHOLE upstream DataFrame as one input, each step
         reading the prior step's single dict output as `source`. Doesn't
         work either, for the more basic reason the user themselves
         caught live: it's "sequential and not multi-asset" -- one
         classify call over an entire multi-row input, not one call per
         row, and still the same bare-dict output type at the end.
    Either way the project's IO manager (DuckDB or otherwise) has no
    handler for a bare dict, and prompt wording alone did not reliably
    stop the model from reaching for this (it even cited the CORRECT
    reasoning in its own `reason` field while still emitting the wrong
    shape), so this is a hard, deterministic block rather than guidance.
    Deliberately NOT conditioned on partition_type any more -- the
    partitioned case was the first one caught, but the unpartitioned
    sequential-chain case slipped through that narrower check entirely;
    the real, sufficient signal is just "every step is a plain per-row op,
    nothing here needs actual pipeline orchestration."
    """
    for p in picks:
        if not _has_check(p.component_type, _catalog.CHECK_PER_ROW_MISUSE, checks) or p.action == "remove":
            continue
        config = p.config or {}
        steps = config.get("steps")
        if not isinstance(steps, list) or not steps:
            continue
        ops = {s.get("op") for s in steps if isinstance(s, dict)}
        if ops and not (ops & _WHOLE_PIPELINE_ONLY_OPS):
            return True
    return False


async def _detect_schema_issues(picks: list[GeniePick], components_by_id: dict[str, dict[str, Any]]) -> list[str]:
    """Deterministic checks the LLM-based validation never covered: does
    each "add" pick's config actually include every required attribute
    per its component's real schema.json, and does every field it DID
    provide have the right type? Catches hallucinated/omitted/wrong-typed
    config fields (as opposed to _detect_coordination_issues, which only
    catches cross-pick reference mismatches) -- e.g. a pick that's
    missing a required `asset_name`, or one that provided
    `upstream_asset_keys` as a bare string when the schema wants an array.

    Only "add" picks are checked -- "edit" merges into an existing
    instance's already-valid config, so a partial config there is
    intentional, not a mistake. Schema fetches run in parallel and are
    scoped to just the component types actually used in this plan (a
    handful, never the whole catalog)."""
    import asyncio
    add_picks = [p for p in picks if p.action == "add"]
    if not add_picks:
        return []
    types_needed = {p.component_type for p in add_picks}
    urls = {
        ct: (components_by_id.get(ct) or {}).get("schema_url")
        for ct in types_needed
    }
    urls = {ct: u for ct, u in urls.items() if u}
    if not urls:
        return []

    fetched = await asyncio.gather(*(_fetch_schema(u) for u in urls.values()))
    schemas_by_type = dict(zip(urls.keys(), fetched))

    issues: list[str] = []
    for p in add_picks:
        schema = schemas_by_type.get(p.component_type)
        if not schema:
            continue
        missing = [f for f in _required_fields(schema) if f not in (p.config or {})]
        if missing:
            issues.append(
                f"Pick '{p.asset_name}' ({p.component_type}) is missing required "
                f"field(s): {', '.join(missing)}."
            )
        mismatches = _type_mismatches(schema, p.config or {})
        if mismatches:
            issues.append(
                f"Pick '{p.asset_name}' ({p.component_type}) has wrong-typed "
                f"field(s): {'; '.join(mismatches)}."
            )
        unknown = _unknown_fields(schema, p.config or {})
        if unknown:
            valid = sorted((schema.get("attributes") or {}).keys())
            issues.append(
                f"Pick '{p.asset_name}' ({p.component_type}) used unrecognized "
                f"field name(s): {', '.join(unknown)} -- these will be silently "
                f"dropped on apply, leaving the component's own default/example "
                f"value in place instead. Valid field names for this component "
                f"are: {', '.join(valid)}. Rename each unrecognized field to "
                f"whichever valid name it actually means (keep its value)."
            )
    return issues


# Tool names models invent for the npm GitHub MCP server, and the real tool that does the job.
_GITHUB_MCP_TOOL_FIXES = {
    "get_pull_request_diff": "get_pull_request_files",
    "get_pr_diff": "get_pull_request_files",
    "get_diff": "get_pull_request_files",
    "get_pull_request_patch": "get_pull_request_files",
    "pull_request_diff": "get_pull_request_files",
}


def _normalize_pipeline_config(pick: "GeniePick", attrs: dict[str, Any]) -> list[str]:
    """Two mistakes models keep making in an agentic_pipeline config, both deterministic to fix:
    * `outputs` written as a bare list of step ids; the component wants `{assets: [...]}` (a list there used to be
      dropped as wrong-typed, leaving a pipeline that emits no assets);
    * an invented tool name for the GitHub MCP server (`get_pull_request_diff`); it has `get_pull_request_files`."""
    notes: list[str] = []
    cfg = pick.config
    out = cfg.get("outputs")
    if isinstance(out, list) and isinstance(attrs.get("outputs"), dict) and attrs["outputs"].get("type") == "object":
        cfg["outputs"] = {"assets": out}
        notes.append(f"ℹ Wrapped outputs on '{pick.asset_name}' as {{assets: [...]}}.")
    for step in cfg.get("steps") or []:
        if not isinstance(step, dict) or step.get("op") != "mcp_call":
            continue
        cmd = " ".join(map(str, (step.get("server") or {}).get("command") or []))
        fixed = _GITHUB_MCP_TOOL_FIXES.get(str(step.get("mcp_tool_name")))
        if fixed and "server-github" in cmd:
            notes.append(f"ℹ Step '{step.get('id')}': the GitHub MCP server has no `{step['mcp_tool_name']}` tool; using `{fixed}`.")
            step["mcp_tool_name"] = fixed
    return notes


def _normalize_json_ops(description: str, text: str) -> str:
    """For a JSON-text field whose documented example writes a value as a comma-separated string (`"into":
    "first_name,last_name"`), turn a list written there instead (`"into": ["first_name", "last_name"]`) into that string.
    Models keep writing the list; the component then does str(list).split(",") and creates columns literally named
    `['first_name'` and `'last_name']` -- no error, just wrong output. Leaves anything it doesn't recognise untouched."""
    try:
        ops = json.loads(text)
    except (ValueError, TypeError):
        return text
    if not isinstance(ops, list):
        return text
    changed = False
    for op in ops:
        if not isinstance(op, dict):
            continue
        for key, val in list(op.items()):
            if isinstance(val, list) and val and all(isinstance(x, (str, int, float)) for x in val) \
                    and f'"{key}": "' in description:
                op[key] = ",".join(str(x) for x in val)
                changed = True
    return json.dumps(ops) if changed else text


def _parses_as_json(text: str) -> bool:
    try:
        json.loads(text)
        return True
    except (ValueError, TypeError):
        return False


async def _sanitize_pick_configs(picks: list[GeniePick], components_by_id: dict[str, dict[str, Any]]) -> list[str]:
    """Final, deterministic backstop: drop any config field that is not in the component's schema or whose value has
    the wrong type, and say so. The LLM repair pass above can make this worse -- a real plan's made-up `regex` field
    was "repaired" into `source` (an object-typed field) holding a regex STRING, which fails the component's own
    validation, and Designer then (correctly) undid the whole plan. A dropped field degrades one pick; a wrong-typed
    one takes the whole project down. Returns human-readable notes for what was removed."""
    import asyncio
    add_picks = [p for p in picks if p.action == "add" and p.config]
    if not add_picks:
        return []
    types_needed = {p.component_type for p in add_picks}
    urls = {ct: (components_by_id.get(ct) or {}).get("schema_url") for ct in types_needed}
    urls = {ct: u for ct, u in urls.items() if u}
    if not urls:
        return []
    fetched = await asyncio.gather(*(_fetch_schema(u) for u in urls.values()))
    schemas = dict(zip(urls.keys(), fetched))
    notes: list[str] = []
    for p in add_picks:
        schema = schemas.get(p.component_type)
        if not schema:
            continue
        attrs = schema.get("attributes") or {}
        removed: list[str] = []
        notes.extend(_normalize_pipeline_config(p, attrs))
        for field in list(p.config.keys()):
            if field not in attrs:
                # Unknown names are handled (renamed/aliased) elsewhere; only a type clash is unsafe to keep.
                continue
            value = p.config[field]
            spec = attrs[field] if isinstance(attrs[field], dict) else {}
            if (isinstance(value, (list, dict)) and spec.get("type") == "string"
                    and "JSON" in (spec.get("description") or "")):
                # The component wants the JSON TEXT of this structure (e.g. split_ops); the model gave the structure.
                # Serializing it is exactly what was meant, so convert instead of discarding the whole field.
                p.config[field] = value = json.dumps(value)
                notes.append(f"ℹ Converted {field} on '{p.asset_name}' to the JSON text the component expects.")
            if isinstance(value, str) and spec.get("type") == "string" and "JSON" in (spec.get("description") or ""):
                fixed = _normalize_json_ops(spec.get("description") or "", value)
                if fixed != value:
                    p.config[field] = value = fixed
                    notes.append(f"ℹ Normalized {field} on '{p.asset_name}' (a list was written where the component takes a comma-separated string).")
            bad_json = (
                isinstance(value, str) and spec.get("type") == "string" and "JSON" in (spec.get("description") or "")
                and not _parses_as_json(value)
            )
            if bad_json or _type_mismatches(schema, {field: value}):
                removed.append(field)
                del p.config[field]
        if removed:
            notes.append(
                f"⚠︎ Removed {', '.join(removed)} from '{p.asset_name}' ({p.component_type}): the value's type doesn't "
                f"match what the component expects, and keeping it would stop the project loading."
            )
    return notes


# ------------------------------------------------------------------
# Cross-pick coordination detection + repair (post-plan)
# ------------------------------------------------------------------


def _detect_coordination_issues(picks: list[GeniePick]) -> list[str]:
    """Detect obvious cross-pick coordination issues by scanning
    picks for references (job_name / asset_keys / upstream_asset_key)
    that don't match any name PROVIDED by another pick in the plan.

    We collect ProvidedNames by walking each pick's config and pulling
    every value that looks like a name-provider: top-level `job_name`,
    `sensor_name`, `asset_name`, plus expanded asset ids from
    `agentic_pipeline`'s `outputs.assets` (prefixed with
    `asset_name_prefix`). Then we look for referencing values that
    don't exist in that set. Each miss becomes one human-readable
    issue string.
    """
    provided_names: set[str] = set()
    for pk in picks:
        cfg = pk.config or {}
        ctype_low = (pk.component_type or "").lower()
        # Sensors and schedules REFERENCE `job_name` — they don't PROVIDE
        # it. If we treat their `job_name` as provided, self-references
        # short-circuit the coordination check (e.g. a sensor pointing
        # at `process_files_job` self-satisfies its own reference).
        is_ref_only = any(t in ctype_low for t in ("sensor", "monitor", "schedule"))
        for k in ("job_name", "sensor_name"):
            if is_ref_only and k == "job_name":
                continue
            v = cfg.get(k)
            if isinstance(v, str) and v:
                provided_names.add(v)
        # asset_job / agentic_pipeline provide asset keys via outputs
        prefix = cfg.get("asset_name_prefix")
        outputs = cfg.get("outputs") or {}
        step_ids = outputs.get("assets") if isinstance(outputs, dict) else None
        if isinstance(step_ids, list) and isinstance(prefix, str):
            for sid in step_ids:
                if isinstance(sid, str):
                    provided_names.add(f"{prefix}_{sid}")
        # human_approval_gate emits an asset named `<asset_name>` (or the
        # component_id fallback used by Designer).
        an = cfg.get("asset_name")
        if isinstance(an, str) and an:
            provided_names.add(an)
        # Also add the pick's own asset_name — the folder / instance name
        # that Designer will render.
        provided_names.add(pk.asset_name)

    issues: list[str] = []
    for pk in picks:
        cfg = pk.config or {}
        # job_name references (sensor's target)
        # We only flag when the pick ISN'T the one providing the job
        # (asset_job / partitioned_asset_launcher_job PROVIDE job_name;
        # sensors REFERENCE it). Heuristic: if the pick's component_type
        # contains `sensor` or `monitor`, treat `job_name` as reference.
        ctype = (pk.component_type or "").lower()
        if any(t in ctype for t in ("sensor", "monitor", "schedule")):
            jn = cfg.get("job_name")
            if isinstance(jn, str) and jn and jn not in provided_names:
                issues.append(
                    f"'{pk.asset_name}' references job_name={jn!r} but no pick "
                    f"in this plan provides a job by that name (jobs available: "
                    f"{sorted([n for n in provided_names if 'job' in n.lower()]) or 'none'})"
                )
        # asset_keys references (from asset_job, target_asset_keys from launcher)
        for field in ("asset_keys", "target_asset_keys"):
            keys = cfg.get(field)
            if isinstance(keys, list):
                for key in keys:
                    if not isinstance(key, str):
                        continue
                    if key not in provided_names:
                        issues.append(
                            f"'{pk.asset_name}' references {field}[{key!r}] but "
                            f"no pick in this plan emits an asset by that key"
                        )
                        break  # one per pick is enough for the model to notice
        # upstream_asset_key on gates / transformers
        up = cfg.get("upstream_asset_key")
        if isinstance(up, str) and up and up not in provided_names:
            issues.append(
                f"'{pk.asset_name}' references upstream_asset_key={up!r} but "
                f"no pick in this plan emits an asset by that key"
            )
    return issues


def _is_todo_or_missing(v: Any) -> bool:
    return v is None or v == "" or (isinstance(v, str) and v.upper().startswith("TODO"))


def _reapply_resolved_model_fields(repaired: Any, original: Any) -> None:
    """Patches `model`/`api_key_env_var` back onto `repaired` (in place)
    wherever the repair call regressed an already-answered value to
    missing/TODO while `original` still has a real one.

    The repair prompt asks the model to "keep every unchanged field
    identical," but that's prose, not an enforced contract -- confirmed
    live: a repair pass triggered by an UNRELATED pick's field-name
    mismatch (a CSV source's `path`/`connection_env_var`) re-rendered this
    agentic_pipeline pick's config as part of "the full plan" and dropped
    the model/api_key_env_var the user had already picked two turns
    earlier, which made the stateless _model_provider_gap() backstop
    think it was never answered and re-ask it -- the exact "endless loop"
    this was reported as. Only ever restores a value the user already
    gave; never invents one that wasn't there originally.
    """
    if isinstance(repaired, dict) and isinstance(original, dict):
        for key in ("model", "api_key_env_var"):
            if key in repaired and _is_todo_or_missing(repaired.get(key)) and not _is_todo_or_missing(original.get(key)):
                repaired[key] = original[key]
        for k, v in repaired.items():
            if k in original:
                _reapply_resolved_model_fields(v, original[k])
    elif isinstance(repaired, list) and isinstance(original, list):
        # A plain index-for-index zip only works when the list is EXACTLY
        # the same shape turn to turn -- confirmed live as too strict: the
        # plan evolved to add a new step ("generate tickets" prepended
        # ahead of classify_urgency/draft_reply/flag_refund"), so every
        # existing step shifted position and the old, already-resolved
        # `model`/`api_key_env_var` never got reapplied to ANY of them,
        # not even the untouched ones. `steps` entries carry a stable `id`
        # (classify_urgency, draft_reply, ...) -- match on that instead of
        # position whenever both sides have one, so an insertion elsewhere
        # in the list doesn't break reconciliation for entries that didn't
        # move conceptually. Falls back to positional zip only when items
        # aren't id-bearing dicts (e.g. a list of plain strings).
        if all(isinstance(x, dict) and x.get("id") for x in repaired) and all(isinstance(x, dict) and x.get("id") for x in original):
            original_by_id = {o["id"]: o for o in original}
            for r_item in repaired:
                o_item = original_by_id.get(r_item["id"])
                if o_item is not None:
                    _reapply_resolved_model_fields(r_item, o_item)
        elif len(repaired) == len(original):
            for r_item, o_item in zip(repaired, original):
                _reapply_resolved_model_fields(r_item, o_item)


def _fill_forward_model_fields(config: Any) -> None:
    """Within a SINGLE pick's config, propagates the first resolved
    `model`/`api_key_env_var` pair found anywhere in it onto every other
    node that's missing one -- in place.

    Covers the case _reapply_resolved_model_fields (cross-turn) can't: a
    BRAND NEW step added this turn (e.g. the user asked to also generate
    the source data, and a new "generate_tickets" step got inserted) has
    no prior-turn counterpart to restore from at all, so it's genuinely
    missing model/api_key_env_var for the first time -- but the SYSTEM_PROMPT
    rule is "pick a model once, apply to every step," and the user already
    did that for the pipeline's other steps. Re-asking for a value that's
    sitting right there two steps over defeats that rule. Only ever
    copies a real value onto a missing one; never overwrites a step that
    deliberately specifies something different.
    """
    found: list[tuple[str, str]] = []

    def _collect(node: Any) -> None:
        if isinstance(node, dict):
            model, key_var = node.get("model"), node.get("api_key_env_var")
            if not _is_todo_or_missing(model) and not _is_todo_or_missing(key_var):
                found.append((model, key_var))
            for v in node.values():
                _collect(v)
        elif isinstance(node, list):
            for v in node:
                _collect(v)

    _collect(config)
    if not found:
        return
    model, key_var = found[0]

    def _apply(node: Any) -> None:
        if isinstance(node, dict):
            if "model" in node and _is_todo_or_missing(node.get("model")):
                node["model"] = model
            if "api_key_env_var" in node and _is_todo_or_missing(node.get("api_key_env_var")):
                node["api_key_env_var"] = key_var
            for v in node.values():
                _apply(v)
        elif isinstance(node, list):
            for v in node:
                _apply(v)

    _apply(config)


async def _repair_picks(
    original_picks: list[GeniePick],
    issues: list[str],
    task: str,
    model: str,
    api_key: str,
    is_anthropic: bool,
) -> list[GeniePick] | None:
    """One-shot repair call. Ships the current picks + the detected
    coordination issues back to the same model, asks for fixed configs.
    Returns None on any failure so the caller can fall back to just
    surfacing the issues as notes.
    """
    plan_json = json.dumps(
        [
            {
                "component_type": p.component_type,
                "asset_name": p.asset_name,
                "upstream_asset_names": p.upstream_asset_names,
                "config": p.config,
                "reason": p.reason,
            }
            for p in original_picks
        ],
        separators=(",", ":"),
    )
    repair_prompt = (
        f"Original user task:\n{task}\n\n"
        f"You produced this plan:\n{plan_json}\n\n"
        f"A server-side check found these configuration issues (cross-pick "
        f"references, missing/wrong-typed/misnamed config fields):\n"
        + "\n".join(f"  - {i}" for i in issues) + "\n\n"
        "Return the FULL plan (same shape: {\"picks\": [...]}) with the "
        "issues fixed. Only change values needed to resolve the "
        "references. Keep every unchanged field identical. Do not "
        "invent new picks or drop existing ones. Respond with ONLY the "
        "JSON object."
    )
    async with httpx.AsyncClient(timeout=120.0) as client:
        if is_anthropic:
            headers = {
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            }
            wid = os.getenv("ANTHROPIC_WORKSPACE_ID")
            if wid:
                headers["anthropic-workspace-id"] = wid
            r = await client.post(
                "https://api.anthropic.com/v1/messages",
                headers=headers,
                json={
                    "model": model,
                    "max_tokens": 16000,
                    "system": "You are repairing a Dagster component plan. Respond with ONLY the corrected JSON object, no prose, no fences.",
                    "messages": [{"role": "user", "content": repair_prompt}],
                },
            )
            if r.status_code != 200:
                return None
            data = r.json()
            blocks = data.get("content") or []
            text = next((b.get("text", "") for b in blocks if b.get("type") == "text"), "")
        else:
            _target = _chat_target_or_error(model)
            r = await _post_chat_completions(
                client,
                _target,
                {
                    "messages": [
                        {"role": "system", "content": "You are repairing a Dagster component plan. Respond with ONLY the corrected JSON object."},
                        {"role": "user", "content": repair_prompt},
                    ],
                    "response_format": {"type": "json_object"},
                    "temperature": 0.1,
                },
                max_retries=0,
            )
            if r.status_code != 200:
                return None
            data = r.json()
            text = data.get("choices", [{}])[0].get("message", {}).get("content", "")

    text = text.strip()
    if text.startswith("```"):
        text = text.split("```", 2)[1]
        if text.startswith("json"):
            text = text[4:]
        text = text.strip("` \n")
    try:
        parsed = json.loads(text)
        raw = parsed.get("picks") or []
    except json.JSONDecodeError:
        return None

    # Reassemble GeniePick — keep asset_name / component_type / upstream
    # from the model's output but tolerate the same fields the original
    # had (LLM shouldn't have renamed them anyway).
    by_name = {p.asset_name: p for p in original_picks}
    out: list[GeniePick] = []
    for p in raw:
        name = p.get("asset_name") or ""
        original = by_name.get(name)
        if original is None:
            # New pick appeared? Skip it — we told the model not to
            # invent picks. Better to keep the original than to trust
            # a hallucinated addition.
            continue
        repaired_config = p.get("config") or original.config
        if _has_check(original.component_type, _catalog.CHECK_MODEL_PROVIDER):
            _reapply_resolved_model_fields(repaired_config, original.config)
        out.append(
            GeniePick(
                component_type=p.get("component_type") or original.component_type,
                asset_name=name,
                upstream_asset_names=p.get("upstream_asset_names") or original.upstream_asset_names,
                config=repaired_config,
                reason=p.get("reason") or original.reason,
                # `action` was never passed here at all -- confirmed live
                # as a real bug: GeniePick.action defaults to "add", so
                # EVERY repaired pick silently became "add" regardless of
                # what it actually was, even a correct action="edit" pick
                # referencing a real existing asset (with its
                # appropriately empty component_type, which then produced
                # an invalid action="add" pick with no component_type at
                # all once mislabeled). The repair prompt only asks the
                # model to fix specific field-level issues, never to
                # reconsider add/edit/remove semantics, so always keep
                # the original's -- there's no scenario where trusting a
                # repair-round guess here is more correct.
                action=original.action,
            )
        )
    # Sanity check: the repair must cover every original pick. If any
    # dropped, fall back to originals.
    if len(out) != len(original_picks):
        return None
    return out
