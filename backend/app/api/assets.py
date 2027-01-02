"""API endpoints for asset operations."""

import asyncio
import sys
import json
import os
import re
import shutil
import subprocess
from ..core.console_isolation import isolated_console_kwargs
import importlib.util
import time
from datetime import datetime, timezone
from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from typing import Any, Optional

from ..services import preview_store
from ..services.project_service import project_service
from ..core.uv_binary import find_uv_binary, env_with_bundled_uv_on_path, project_subprocess_env
from ..services.dagster_plus_client import query as dagster_plus_query, ASSET_RUNS_QUERY, DagsterPlusError
from ..services.dagster_plus_token import project_token as project_dagster_plus_token
from ..services.local_only import local_only

router = APIRouter(prefix="/assets", tags=["assets"])

# Simple in-memory TTL cache for preview results. Key includes sample_limit
# so a 100-row preview and a 1000-row Profile request cache separately.
# Preview execution costs 5–15s per call for dbt models (dbt show cold start)
# so caching lets users click around the graph without re-paying that cost.
# Materializes clear the whole project's cache (see clear_preview_cache below).
_PREVIEW_CACHE: dict[tuple[str, str, int], tuple[float, dict]] = {}
_PREVIEW_TTL_SECONDS = 120

# Longer-lived schema cache: once we've seen an asset's actual columns and
# dtypes (via a successful preview), remember them for the whole project.
# Used by Dagster AI to inject real upstream schemas into planning prompts —
# so the model doesn't have to hallucinate column names for dynamic-schema
# sources (file readers, dataframe_from_sql, etc.). Cleared on materialize
# alongside the row cache.
_SCHEMA_CACHE: dict[tuple[str, str], dict] = {}


def clear_preview_cache(project_id: str) -> None:
    """Invalidate every cached preview + schema for a project. Called after
    materializes so stale rows / stale column lists don't outlive the
    underlying data change."""
    for key in list(_PREVIEW_CACHE.keys()):
        if key[0] == project_id:
            del _PREVIEW_CACHE[key]
    # Schemas are kept: a run rarely changes an asset's columns, and the next preview overwrites them anyway.
    # Dropping them here (and keeping them only in memory) meant Dagster AI almost never had real columns -- after
    # any run or backend restart it guessed, e.g. a "revenue" column that doesn't exist.


def _schema_file(project_id: str) -> "Path | None":
    try:
        project = project_service.get_project(project_id)
        if not project:
            return None
        return project_service._get_project_dir(project) / ".designer_dagster_home" / "known_schemas.json"
    except Exception:
        return None


def remember_schema(project_id: str, asset_key: str, columns: list, dtypes: dict) -> None:
    """Record an asset's observed columns, in memory and in the project, so they survive restarts."""
    _SCHEMA_CACHE[(project_id, asset_key)] = {"columns": list(columns), "dtypes": dict(dtypes or {})}
    path = _schema_file(project_id)
    if not path:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        saved = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        saved[asset_key] = _SCHEMA_CACHE[(project_id, asset_key)]
        path.write_text(json.dumps(saved, indent=1), encoding="utf-8")
    except Exception as e:  # best effort: the in-memory copy still works this session
        print(f"[known-schemas] could not save for {project_id}: {e}")


def get_known_schemas(project_id: str) -> dict[str, dict]:
    """Return `{asset_key: {columns, dtypes}}` for every asset in this
    project we've successfully previewed, including previews from earlier sessions. Genie planner uses this to give
    the LLM real column info instead of relying on component hints alone."""
    out: dict[str, dict] = {}
    path = _schema_file(project_id)
    if path and path.exists():
        try:
            out.update(json.loads(path.read_text(encoding="utf-8")))
        except Exception:
            pass
    out.update({key[1]: value for key, value in _SCHEMA_CACHE.items() if key[0] == project_id})
    return out


@router.get("/{project_id}/known-schemas")
async def known_schemas_endpoint(project_id: str):
    """HTTP surface over the schema cache — used by ComponentConfigModal
    to render column-picker dropdowns for fields like `partition_date_column`
    without every form having to spawn a preview. The cache is populated
    lazily as users preview assets; unknown assets return {}."""
    return get_known_schemas(project_id)


class ColumnLineageAsset(BaseModel):
    asset_key: str
    columns: list[str]


class ColumnLineageEdge(BaseModel):
    """Column-to-column edge inferred from preview cache. Confidence is
    high when the column name matches upstream exactly (passthrough
    heuristic), and lower when we can only tell "these upstreams feed
    that column somehow" (derived columns)."""
    from_asset: str
    from_column: str
    to_asset: str
    to_column: str
    confidence: float = 1.0


class ColumnLineageResponse(BaseModel):
    asset_key: str
    upstream: list[ColumnLineageAsset]     # upstream assets + their observed columns
    downstream: list[ColumnLineageAsset]   # downstream assets + their observed columns
    columns: list[str]                     # this asset's columns
    dtypes: dict[str, str]
    upstream_edges: list[ColumnLineageEdge]      # upstream.col → this.col
    downstream_edges: list[ColumnLineageEdge]    # this.col → downstream.col
    derived_columns: list[str] = []              # this asset's cols with NO upstream name match
    dropped_from_upstream: list[str] = []        # upstream cols with no downstream / this-asset match


@router.get("/{project_id}/column-lineage", response_model=ColumnLineageResponse)
async def column_lineage(project_id: str, asset_key: str):
    """Heuristic column-level lineage for one asset, derived from the
    preview cache. When both sides of an edge have been previewed at
    least once we can generate name-match edges (high confidence);
    columns that don't line up show as derived / dropped so users know
    the heuristic didn't cover them. Same primitive works across every
    component in the catalog — no per-component instrumentation
    required.

    For an asset that hasn't been previewed yet, the response is empty
    on that side; the frontend renders "preview to enable" instead of
    hallucinating edges.
    """
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    schemas = get_known_schemas(project_id)

    # Walk the persisted graph edges to find the upstream + downstream
    # asset keys of this asset. Handles both `asset_key/asset_key` and
    # bare-id references.
    upstream_keys: list[str] = []
    downstream_keys: list[str] = []
    for e in project.graph.edges:
        if e.target == asset_key:
            upstream_keys.append(e.source)
        if e.source == asset_key:
            downstream_keys.append(e.target)
    # Some graphs store asset_key via node.data.asset_key rather than
    # the node id. Fall back to matching that way too so we don't miss
    # legit deps when ids and keys diverge.
    node_id_to_key: dict[str, str] = {}
    for n in project.graph.nodes:
        key = (n.data or {}).get('asset_key') or n.id
        node_id_to_key[n.id] = key

    def _to_key(id_or_key: str) -> str:
        return node_id_to_key.get(id_or_key, id_or_key)

    upstream_keys = list(dict.fromkeys(_to_key(k) for k in upstream_keys))
    downstream_keys = list(dict.fromkeys(_to_key(k) for k in downstream_keys))

    this_schema = schemas.get(asset_key) or {}
    this_cols: list[str] = list(this_schema.get('columns') or [])
    this_dtypes: dict[str, str] = dict(this_schema.get('dtypes') or {})

    # Build upstream + downstream ColumnLineageAsset entries. Missing
    # schemas render as empty lists so the frontend can flag them.
    upstream = [
        ColumnLineageAsset(
            asset_key=k,
            columns=list((schemas.get(k) or {}).get('columns') or []),
        )
        for k in upstream_keys
    ]
    downstream = [
        ColumnLineageAsset(
            asset_key=k,
            columns=list((schemas.get(k) or {}).get('columns') or []),
        )
        for k in downstream_keys
    ]

    upstream_edges: list[ColumnLineageEdge] = []
    dropped_from_upstream: list[str] = []

    # Heuristic 1 — name match: if this asset has column X and any
    # upstream also has X, edge upstream.X → this.X with confidence 1.
    for up in upstream:
        this_cols_set = set(this_cols)
        for col in up.columns:
            if col in this_cols_set:
                upstream_edges.append(ColumnLineageEdge(
                    from_asset=up.asset_key,
                    from_column=col,
                    to_asset=asset_key,
                    to_column=col,
                    confidence=1.0,
                ))
            else:
                # Column exists on upstream but not this asset — dropped.
                dropped_from_upstream.append(f"{up.asset_key}.{col}")

    # Heuristic 2 — derived: any of THIS asset's columns without a
    # name match on any upstream is a derived / calculated / renamed
    # column. Frontend renders these as "derived" chips (no
    # incoming edge, marked with a small ✨ badge).
    upstream_col_names = {c for up in upstream for c in up.columns}
    derived_columns = [c for c in this_cols if c not in upstream_col_names]

    # Downstream edges — mirror image. For every downstream asset,
    # match its columns against this asset's columns to build outgoing
    # edges.
    downstream_edges: list[ColumnLineageEdge] = []
    for dn in downstream:
        this_cols_set = set(this_cols)
        for col in dn.columns:
            if col in this_cols_set:
                downstream_edges.append(ColumnLineageEdge(
                    from_asset=asset_key,
                    from_column=col,
                    to_asset=dn.asset_key,
                    to_column=col,
                    confidence=1.0,
                ))

    return ColumnLineageResponse(
        asset_key=asset_key,
        upstream=upstream,
        downstream=downstream,
        columns=this_cols,
        dtypes=this_dtypes,
        upstream_edges=upstream_edges,
        downstream_edges=downstream_edges,
        derived_columns=derived_columns,
        dropped_from_upstream=dropped_from_upstream,
    )


CLOUD_EVENTS_PER_ASSET = 50  # an hourly one makes 720 in a month


def _cloud_ingestion_keys(project) -> list[str]:
    """The assets the Ingestions page lists for a Dagster+ project."""
    tagged = set(project.manual_ingestion_asset_keys or [])
    return [n.data["asset_key"] for n in project.graph.nodes if n.node_kind == "asset" and n.data.get("asset_key")
            and (n.data["asset_key"] in tagged or "_ingest" in (n.data.get("component_type") or ""))]


async def _cloud_ingestion_events(project, limit: int, asset_keys: list[str]) -> list[dict]:
    """The last runs of these assets in Dagster+, oldest first, in the shape ingestion_history.record_event writes for local
    projects. `bytes` and `duration_ms` have no equivalent there and are left out."""
    from ..services.dagster_plus_client import normalize_metadata_entries
    from ..services.ingestion_history import row_count_from_metadata
    a_few = asyncio.Semaphore(4)

    async def ask(keys: list[str]) -> list[dict]:
        async with a_few:
            data = await dagster_plus_query(
                project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_dagster_plus_token(project), ASSET_RUNS_QUERY,
                variables={"keys": [{"path": k.split("/")} for k in keys], "limit": min(limit, CLOUD_EVENTS_PER_ASSET)}, region=project.dagster_plus_region,
            )
        found = data.get("assetsOrError") or {}
        if found.get("__typename") != "AssetConnection":
            raise DagsterPlusError(found.get("message") or "unexpected answer")
        return found.get("nodes") or []

    asset_keys = list(dict.fromkeys(asset_keys))
    try:
        parts = await asyncio.gather(*(ask(asset_keys[i:i + 50]) for i in range(0, len(asset_keys), 50)))
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch materialization history from Dagster+: {e}")

    events: list[dict] = []
    for node in (n for part in parts for n in part):
        asset_key = "/".join((node.get("key") or {}).get("path") or [])
        for m in (node.get("assetEventHistory") or {}).get("results") or []:
            ts_millis = m.get("timestamp")
            failed = m.get("__typename") == "FailedToMaterializeEvent"
            if not ts_millis or (failed and m.get("materializationFailureType") != "FAILED"):
                continue  # The others weren't tried: something before them failed.
            # A whole report can be in there, and some assets have one in every run. No page shows those from here.
            metadata = [e for e in normalize_metadata_entries(m.get("metadataEntries")) if len(str(e.get("value"))) <= 20_000]
            events.append({
                "ts": datetime.fromtimestamp(int(ts_millis) / 1000, tz=timezone.utc).isoformat(),
                "type": "materialize",
                "asset_key": asset_key,
                "status": "failure" if failed else "success",
                "run_id": m.get("runId"),
                "rows": row_count_from_metadata(metadata),
                "metadata": metadata,
            })
    events.sort(key=lambda e: e["ts"])
    return events[-limit:]


@router.get("/{project_id}/ingestion-history")
async def ingestion_history_endpoint(project_id: str, limit: int = 1000, asset_key: str | None = None):
    """Read the ingestion event log — every materialize and successful
    preview is appended to a per-project JSONL file. The Ingestions tab
    computes KPIs (total rows, 24h count, success rate) and the trend
    chart client-side from these events, so we don't need to add a new
    aggregate endpoint every time we want a new panel."""
    from ..services.ingestion_history import read_events
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    # Dagster+ projects have no local log: the runs come from Dagster+, for the asset asked about or else the ingestions.
    if getattr(project, "is_dagster_plus", False):
        return {"events": await _cloud_ingestion_events(project, limit, [asset_key] if asset_key else _cloud_ingestion_keys(project)),
                "per_asset": CLOUD_EVENTS_PER_ASSET}
    project_dir = project_service._get_project_dir(project)
    events = read_events(project_dir, limit=limit)
    return {"events": events}


@router.post("/{project_id}/{asset_key:path}/tag-ingestion")
async def tag_asset_as_ingestion(project_id: str, asset_key: str):
    """Manually mark an asset as an ingestion source, overriding the
    Ingestions tab's automatic heuristic. Needed for assets the heuristic
    has no signal for — e.g. a plain Python asset that calls a REST API
    and writes to Snowflake looks identical to any other transformation
    from the outside. Works for local AND cloud projects since it's just
    an asset-key list, independent of where the asset is defined."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if asset_key not in project.manual_ingestion_asset_keys:
        project.manual_ingestion_asset_keys.append(asset_key)
        project_service._save_project(project)
    return {"manual_ingestion_asset_keys": project.manual_ingestion_asset_keys}


@router.delete("/{project_id}/{asset_key:path}/tag-ingestion")
async def untag_asset_as_ingestion(project_id: str, asset_key: str):
    """Remove a manual ingestion tag (does not affect automatic detection —
    an asset the heuristic already matches stays visible either way)."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if asset_key in project.manual_ingestion_asset_keys:
        project.manual_ingestion_asset_keys.remove(asset_key)
        project_service._save_project(project)
    return {"manual_ingestion_asset_keys": project.manual_ingestion_asset_keys}


class AssetInsightMetric(BaseModel):
    metric_name: str
    label: str
    unit: str  # 'count' | 'credits' | 'ms' | 'percent'
    aggregate_value: float | None
    # Same aggregation over the PRIOR window of equal length (e.g. the
    # 30 days before the requested 30) -- Dagster+'s own
    # aggregate_value_change field on this tool is always 0.0 in
    # practice, so this is computed here instead by fetching double the
    # window and splitting it, rather than trusting that field.
    previous_aggregate_value: float | None
    timestamps: list[float]
    values: list[float]
    # Daily values for the prior period, aligned by day-offset-within-
    # period (previous_values[0] is the same offset into its window as
    # values[0] is into the current one) rather than by calendar date --
    # lets the frontend overlay "this period" vs "the period before it"
    # on one chart without the two lines needing matching timestamps.
    previous_values: list[float]


class AssetInsightsResponse(BaseModel):
    asset_key: str
    window_days: int
    metrics: list[AssetInsightMetric]


# (metric_name, display label, unit, aggregation function) -- a curated
# subset of the ~37 metric types Dagster+ Insights tracks, picked for
# relevance at the single-asset level. Fetched directly via MCP tools,
# not through an LLM -- this is pure fetch-and-display data, so routing
# it through a model would just add latency and cost for no benefit.
_ASSET_INSIGHT_METRICS = [
    ("__dagster_materializations", "Materializations", "count", "SUM"),
    ("__dagster_dagster_credits", "Dagster Credits", "credits", "SUM"),
    ("__dagster_execution_time_ms", "Execution Time", "ms", "SUM"),
    ("__dagster_asset_success_rate", "Success Rate", "percent", "AVERAGE"),
    ("__dagster_run_failures", "Run Failures", "count", "SUM"),
    ("__dagster_observations", "Observations", "count", "SUM"),
    ("__dagster_failed_to_materialize", "Failed to Materialize", "count", "SUM"),
    ("__dagster_step_retries", "Step Retries", "count", "SUM"),
    ("__dagster_asset_check_errors", "Check Errors", "count", "SUM"),
    ("row_count", "Row Count", "count", "LATEST"),
    ("__dagster_asset_check_success_rate", "Check Success Rate", "percent", "AVERAGE"),
    ("__dagster_freshness_pass_rate", "Freshness Pass Rate", "percent", "AVERAGE"),
]


async def _fetch_insight_metric(
    mcp: "Any", tool_name: str, metric_name: str, label: str, unit: str, agg: str,
    window_start: float, window_end: float, deployment_name: str | None, extra_params: dict,
) -> AssetInsightMetric | None:
    """Shared fetch+parse for a single Insights metric, used by the
    per-asset, per-deployment, and asset-breakdown endpoints below --
    they only differ in which MCP tool they call and what extra
    selector params (asset_keys, none) that tool needs.

    Makes TWO separate calls -- the requested window, and the equal-length
    window immediately before it -- rather than one call spanning both.
    Dagster+'s Insights API hard-caps any single query to 120 days
    ("Invalid time range. The maximum allowed time range is 120 days.");
    doubling the window in one call silently broke for any request over
    60 days, and the DagsterPlusMcpError got caught below and swallowed
    into a plain "no data" response -- exactly backwards, since 60-120 day
    windows are the ones a real deployment has the most historical data
    for. Two bounded calls (each ≤ the requested days, capped at 120)
    avoid the limit entirely and run concurrently, so this isn't slower
    than the single wide call was."""
    from ..services.dagster_plus_mcp import DagsterPlusMcpError
    import asyncio as _asyncio

    async def _call(after: float, before: float) -> tuple[float | None, list[float], list[float]] | None:
        try:
            raw = await mcp.call_tool(tool_name, {
                "metric_name": metric_name, "after": after, "before": before,
                "granularity": "DAILY", "aggregation_function": agg,
                "deployment_name": deployment_name,
                **extra_params,
            })
        except DagsterPlusMcpError:
            return None
        try:
            data = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return None
        items = data.get("items") or []
        if not items:
            return None
        item = items[0]
        timestamps = data.get("timestamps") or []
        values = [v if v is not None else 0.0 for v in (item.get("values") or [])]
        return item.get("aggregate_value"), timestamps, values

    window_width = window_end - window_start
    current_result, previous_result = await _asyncio.gather(
        _call(window_start, window_end),
        _call(window_start - window_width, window_start),
    )
    if current_result is None:
        return None

    def _reaggregate(vals: list[float]) -> float | None:
        if not vals:
            return None
        if agg == "AVERAGE":
            return sum(vals) / len(vals)
        if agg == "LATEST":
            # A snapshot metric (e.g. row_count) -- re-summing daily
            # values would double/triple count a value that just hasn't
            # changed day to day. Take the most recent day's value
            # instead (values are chronological, oldest first).
            return vals[-1]
        if agg == "MAX":
            return max(vals)
        if agg == "MIN":
            return min(vals)
        return sum(vals)

    current_agg, current_ts, current_vals = current_result
    if current_agg is None:
        current_agg = _reaggregate(current_vals)
    if current_agg is None:
        return None

    previous_agg: float | None = None
    previous_vals: list[float] = []
    if previous_result is not None:
        previous_agg, _prev_ts, previous_vals = previous_result
        if previous_agg is None:
            previous_agg = _reaggregate(previous_vals)

    return AssetInsightMetric(
        metric_name=metric_name, label=label, unit=unit,
        aggregate_value=current_agg,
        previous_aggregate_value=previous_agg,
        timestamps=current_ts,
        values=current_vals,
        previous_values=previous_vals,
    )


@router.get("/{project_id}/{asset_key:path}/insights-metrics", response_model=AssetInsightsResponse)
async def get_asset_insights_metrics(project_id: str, asset_key: str, days: int = 30):
    """Live Dagster+ Insights usage/cost/reliability metrics for a single
    asset over a trailing window, fetched directly via the Dagster+ MCP
    server's reporting-metrics tools. There's no GraphQL equivalent for
    this -- Insights data lives behind a separate internal API that only
    MCP (and the Dagster+ UI itself) expose."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=404, detail="Insights metrics are only available for Dagster+ connections.")

    from ..services.dagster_plus_mcp import DagsterPlusMcpSession, DagsterPlusMcpError
    import asyncio as _asyncio

    days = max(1, min(days, 120))
    before = time.time()
    after = before - days * 86400
    path = [seg for seg in asset_key.split("/") if seg]

    try:
        async with DagsterPlusMcpSession(
            project.dagster_plus_org or "", project_dagster_plus_token(project), project.dagster_plus_region,
        ) as mcp:
            results = await _asyncio.gather(*(
                _fetch_insight_metric(
                    mcp, "get_asset_metrics", name, label, unit, agg, after, before,
                    project.dagster_plus_deployment, {"asset_keys": [path]},
                )
                for name, label, unit, agg in _ASSET_INSIGHT_METRICS
            ))
    except DagsterPlusMcpError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch Insights metrics: {e}")

    metrics = [m for m in results if m is not None]
    return AssetInsightsResponse(asset_key=asset_key, window_days=days, metrics=metrics)


class AssetChangeEntry(BaseModel):
    timestamp: float
    code_location: str
    git_commit_hash: str | None = None
    change_types: list[str] = []
    code_version_old: str | None = None
    code_version_new: str | None = None
    partitions_definition_old: str | None = None
    partitions_definition_new: str | None = None
    dependencies_added: list[str] = []
    dependencies_changed: list[str] = []
    dependencies_removed: list[str] = []
    tags_added: list[str] = []
    tags_changed: list[str] = []
    tags_removed: list[str] = []
    metadata_added: list[str] = []
    metadata_changed: list[str] = []
    metadata_removed: list[str] = []


class AssetChangeHistoryResponse(BaseModel):
    asset_key: str
    available: bool
    entries: list[AssetChangeEntry] = []


def _stringify_diff_value(v: Any) -> str | None:
    if v is None:
        return None
    if isinstance(v, str):
        return v
    return json.dumps(v)


@router.get("/{project_id}/{asset_key:path}/change-history", response_model=AssetChangeHistoryResponse)
async def get_asset_change_history(project_id: str, asset_key: str, limit: int = 50):
    """Deploy-over-deploy history for one asset's definition -- what
    changed (code version, deps, tags, metadata, partitions def) each
    time its code location was redeployed. Dagster+-only (no local
    equivalent -- local projects don't have a distinct "deploy" step to
    diff against) and plan-gated on Dagster+'s side, so a missing/empty
    result is treated as "unavailable" rather than an error the user
    has to interpret."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not getattr(project, "is_dagster_plus", False):
        return AssetChangeHistoryResponse(asset_key=asset_key, available=False)

    from ..services.dagster_plus_client import query as dp_query, ASSET_DIFF_HISTORY_QUERY

    path = [seg for seg in asset_key.split("/") if seg]
    try:
        data = await dp_query(
            project.dagster_plus_org or "", project.dagster_plus_deployment or "",
            project_dagster_plus_token(project), ASSET_DIFF_HISTORY_QUERY,
            variables={"assetKey": {"path": path}, "limit": max(1, min(limit, 200))},
            region=project.dagster_plus_region,
        )
    except Exception:
        # Plan-gated / not enabled for this org -- graceful "unavailable",
        # not a 502 the frontend has to render as an error.
        return AssetChangeHistoryResponse(asset_key=asset_key, available=False)

    raw_entries = data.get("assetDiffHistory")
    if raw_entries is None:
        return AssetChangeHistoryResponse(asset_key=asset_key, available=False)

    entries: list[AssetChangeEntry] = []
    for e in raw_entries:
        diff = (e.get("diffSinceLastLoad") or {})
        change_diff = (diff.get("changeDiff") or {})
        code_version = change_diff.get("codeVersion") or {}
        partitions_def = change_diff.get("partitionsDefinition") or {}
        deps = change_diff.get("dependencies") or {}
        tags = change_diff.get("tags") or {}
        metadata = change_diff.get("metadata") or {}
        entries.append(AssetChangeEntry(
            timestamp=e.get("codeLocationDataUploadTimestamp") or 0.0,
            code_location=e.get("locationName") or "",
            git_commit_hash=e.get("gitCommitHash"),
            change_types=diff.get("changeTypes") or [],
            code_version_old=_stringify_diff_value(code_version.get("old")),
            code_version_new=_stringify_diff_value(code_version.get("new")),
            partitions_definition_old=_stringify_diff_value(partitions_def.get("old")),
            partitions_definition_new=_stringify_diff_value(partitions_def.get("new")),
            dependencies_added=deps.get("addedKeys") or [],
            dependencies_changed=deps.get("changedKeys") or [],
            dependencies_removed=deps.get("removedKeys") or [],
            tags_added=tags.get("addedKeys") or [],
            tags_changed=tags.get("changedKeys") or [],
            tags_removed=tags.get("removedKeys") or [],
            metadata_added=metadata.get("addedKeys") or [],
            metadata_changed=metadata.get("changedKeys") or [],
            metadata_removed=metadata.get("removedKeys") or [],
        ))

    return AssetChangeHistoryResponse(asset_key=asset_key, available=True, entries=entries)


# Deployment-level metrics -- same curated shape as the per-asset set
# above, but a few asset-specific ones (freshness, per-asset success
# rate) don't make sense rolled up, so this is its own, slightly
# broader list including run/queue health.
_DEPLOYMENT_INSIGHT_METRICS = [
    ("__dagster_materializations", "Materializations", "count", "SUM"),
    ("__dagster_dagster_credits", "Dagster Credits", "credits", "SUM"),
    ("__dagster_run_successes", "Run Successes", "count", "SUM"),
    ("__dagster_run_failures", "Run Failures", "count", "SUM"),
    ("__dagster_run_duration_ms", "Run Duration", "ms", "AVERAGE"),
    ("__dagster_step_failures", "Step Failures", "count", "SUM"),
    ("__dagster_failed_to_materialize", "Failed to Materialize", "count", "SUM"),
    ("__dagster_run_queue_time_ms", "Run Queue Time", "ms", "AVERAGE"),
    ("__dagster_observations", "Observations", "count", "SUM"),
    ("row_count", "Row Count", "count", "SUM"),
]

# The metric a caller can pick for the "top assets by ..." breakdown --
# same catalog as the asset-level cards so the two views stay consistent.
_BREAKDOWN_METRICS = {name: (label, unit) for name, label, unit, _agg in _ASSET_INSIGHT_METRICS}


class DeploymentInsightsResponse(BaseModel):
    window_days: int
    metrics: list[AssetInsightMetric]


@router.get("/{project_id}/insights/deployment", response_model=DeploymentInsightsResponse)
async def get_deployment_insights_metrics(project_id: str, days: int = 30):
    """Deployment-wide Insights metrics -- the top-level view before
    drilling into a specific asset's own Insights tab."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=404, detail="Insights metrics are only available for Dagster+ connections.")

    from ..services.dagster_plus_mcp import DagsterPlusMcpSession, DagsterPlusMcpError
    import asyncio as _asyncio

    days = max(1, min(days, 120))
    before = time.time()
    after = before - days * 86400

    try:
        async with DagsterPlusMcpSession(
            project.dagster_plus_org or "", project_dagster_plus_token(project), project.dagster_plus_region,
        ) as mcp:
            results = await _asyncio.gather(*(
                _fetch_insight_metric(
                    mcp, "get_deployment_metrics", name, label, unit, agg, after, before,
                    project.dagster_plus_deployment, {},
                )
                for name, label, unit, agg in _DEPLOYMENT_INSIGHT_METRICS
            ))
    except DagsterPlusMcpError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch deployment Insights metrics: {e}")

    metrics = [m for m in results if m is not None]
    return DeploymentInsightsResponse(window_days=days, metrics=metrics)


class AssetBreakdownRow(BaseModel):
    asset_key: str
    value: float


class AssetBreakdownResponse(BaseModel):
    metric_name: str
    label: str
    unit: str
    window_days: int
    rows: list[AssetBreakdownRow]


@router.get("/{project_id}/insights/breakdown", response_model=AssetBreakdownResponse)
async def get_asset_insights_breakdown(project_id: str, metric_name: str = "__dagster_dagster_credits", days: int = 30):
    """Per-asset breakdown for one metric across every asset in the
    project, sorted highest first -- the "top assets by ..." drill-down
    list on the deployment-level Insights page. Dagster+'s tool caps
    this at its own top-N server-side (observed: 20), which is exactly
    the shape a drill-down list wants anyway."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=404, detail="Insights metrics are only available for Dagster+ connections.")
    if metric_name not in _BREAKDOWN_METRICS:
        raise HTTPException(status_code=400, detail=f"Unknown metric '{metric_name}'.")
    label, unit = _BREAKDOWN_METRICS[metric_name]

    asset_keys = [
        n.data.get("asset_key", "").split("/")
        for n in (project.graph.nodes if project.graph else [])
        if n.node_kind == "asset" and n.data.get("asset_key")
    ]
    if not asset_keys:
        return AssetBreakdownResponse(metric_name=metric_name, label=label, unit=unit, window_days=days, rows=[])

    from ..services.dagster_plus_mcp import DagsterPlusMcpSession, DagsterPlusMcpError

    days = max(1, min(days, 120))
    before = time.time()
    after = before - days * 86400
    # Aggregation function doesn't matter much for a ranking list -- SUM
    # for counts/credits, AVERAGE for rate-shaped metrics (matches the
    # same choice _ASSET_INSIGHT_METRICS makes per metric).
    agg = next((a for n, _, _, a in _ASSET_INSIGHT_METRICS if n == metric_name), "SUM")

    try:
        async with DagsterPlusMcpSession(
            project.dagster_plus_org or "", project_dagster_plus_token(project), project.dagster_plus_region,
        ) as mcp:
            raw = await mcp.call_tool("get_asset_metrics", {
                "metric_name": metric_name, "after": after, "before": before,
                "granularity": "DAILY", "aggregation_function": agg,
                "asset_keys": asset_keys, "deployment_name": project.dagster_plus_deployment,
            })
    except DagsterPlusMcpError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch Insights breakdown: {e}")

    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        data = {}
    rows: list[AssetBreakdownRow] = []
    for item in (data.get("items") or []):
        val = item.get("aggregate_value")
        if val is None:
            continue
        key = "/".join(((item.get("entity") or {}).get("assetKey") or {}).get("path") or [])
        if not key:
            continue
        rows.append(AssetBreakdownRow(asset_key=key, value=val))
    rows.sort(key=lambda r: r.value, reverse=True)
    return AssetBreakdownResponse(metric_name=metric_name, label=label, unit=unit, window_days=days, rows=rows)


class JobBreakdownRow(BaseModel):
    job_name: str
    code_location: str | None
    value: float


class JobBreakdownResponse(BaseModel):
    metric_name: str
    label: str
    unit: str
    window_days: int
    rows: list[JobBreakdownRow]


# Metric picker for the job breakdown -- job-flavored (run health/cost),
# reusing the deployment catalog's labels rather than the asset one
# (asset-level concepts like freshness/observations don't apply to a job).
_JOB_BREAKDOWN_METRICS = {name: (label, unit) for name, label, unit, _agg in _DEPLOYMENT_INSIGHT_METRICS}


@router.get("/{project_id}/insights/job-breakdown", response_model=JobBreakdownResponse)
async def get_job_insights_breakdown(project_id: str, metric_name: str = "__dagster_dagster_credits", days: int = 30):
    """Per-job breakdown for one metric across every job in the
    deployment, sorted highest first -- the job-level counterpart to
    get_asset_insights_breakdown. Unlike get_asset_metrics, get_job_metrics
    doesn't require an explicit selector -- omitting `jobs` returns every
    job directly, so there's no need to enumerate them from the project
    graph first."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=404, detail="Insights metrics are only available for Dagster+ connections.")
    if metric_name not in _JOB_BREAKDOWN_METRICS:
        raise HTTPException(status_code=400, detail=f"Unknown metric '{metric_name}'.")
    label, unit = _JOB_BREAKDOWN_METRICS[metric_name]

    from ..services.dagster_plus_mcp import DagsterPlusMcpSession, DagsterPlusMcpError

    days = max(1, min(days, 120))
    before = time.time()
    after = before - days * 86400
    agg = next((a for n, _, _, a in _DEPLOYMENT_INSIGHT_METRICS if n == metric_name), "SUM")

    try:
        async with DagsterPlusMcpSession(
            project.dagster_plus_org or "", project_dagster_plus_token(project), project.dagster_plus_region,
        ) as mcp:
            raw = await mcp.call_tool("get_job_metrics", {
                "metric_name": metric_name, "after": after, "before": before,
                "granularity": "DAILY", "aggregation_function": agg,
                "deployment_name": project.dagster_plus_deployment,
            })
    except DagsterPlusMcpError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch job Insights breakdown: {e}")

    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        data = {}
    rows: list[JobBreakdownRow] = []
    for item in (data.get("items") or []):
        val = item.get("aggregate_value")
        if val is None:
            continue
        entity = item.get("entity") or {}
        job_name = entity.get("jobName") or ""
        # Dagster's own auto-generated "materialize everything" implicit
        # job, not something a user created -- noise in a ranking list.
        if not job_name or job_name.startswith("__"):
            continue
        rows.append(JobBreakdownRow(job_name=job_name, code_location=entity.get("codeLocationName"), value=val))
    rows.sort(key=lambda r: r.value, reverse=True)
    return JobBreakdownResponse(metric_name=metric_name, label=label, unit=unit, window_days=days, rows=rows)


class JobInsightsResponse(BaseModel):
    job_name: str
    window_days: int
    metrics: list[AssetInsightMetric]


async def _resolve_job_selector(mcp: "Any", job_name: str, deployment_name: str | None) -> dict | None:
    """Look up a job's (repository_name, code_location_name) qualifier.
    get_job_metrics' `jobs` selector 500s when given a bare job_name
    without these -- there's no dedicated "list jobs" tool, so this
    reuses the same no-selector call get_job_insights_breakdown makes
    (cheap: one metric, a short window) and picks out the matching
    entity's qualifier fields."""
    before = time.time()
    after = before - 7 * 86400
    try:
        raw = await mcp.call_tool("get_job_metrics", {
            "metric_name": "__dagster_dagster_credits", "after": after, "before": before,
            "granularity": "DAILY", "aggregation_function": "SUM",
            "deployment_name": deployment_name,
        })
    except Exception:
        return None
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return None
    for item in (data.get("items") or []):
        entity = item.get("entity") or {}
        if entity.get("jobName") == job_name:
            return {
                "jobs": [{
                    "job_name": job_name,
                    "repository_name": entity.get("repositoryName"),
                    "code_location_name": entity.get("codeLocationName"),
                }],
            }
    return None


@router.get("/{project_id}/insights/job-metrics", response_model=JobInsightsResponse)
async def get_job_insights_metrics(project_id: str, job_name: str, days: int = 30):
    """Live per-job Insights metrics over a trailing window -- the job-level
    counterpart to get_asset_insights_metrics. Powers a richer job detail
    view than the plain "no pipeline selected" the Automation tab's job
    dialog showed before."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not getattr(project, "is_dagster_plus", False):
        raise HTTPException(status_code=404, detail="Insights metrics are only available for Dagster+ connections.")

    from ..services.dagster_plus_mcp import DagsterPlusMcpSession, DagsterPlusMcpError
    import asyncio as _asyncio

    days = max(1, min(days, 120))
    before = time.time()
    after = before - days * 86400

    try:
        async with DagsterPlusMcpSession(
            project.dagster_plus_org or "", project_dagster_plus_token(project), project.dagster_plus_region,
        ) as mcp:
            selector = await _resolve_job_selector(mcp, job_name, project.dagster_plus_deployment)
            if selector is None:
                raise HTTPException(status_code=404, detail=f"Job '{job_name}' not found in Dagster+ Insights.")
            results = await _asyncio.gather(*(
                _fetch_insight_metric(
                    mcp, "get_job_metrics", name, label, unit, agg, after, before,
                    project.dagster_plus_deployment, selector,
                )
                for name, label, unit, agg in _DEPLOYMENT_INSIGHT_METRICS
            ))
    except DagsterPlusMcpError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch job Insights metrics: {e}")

    metrics = [m for m in results if m is not None]
    return JobInsightsResponse(job_name=job_name, window_days=days, metrics=metrics)


def _infer_upstream_resource_key(src_dir: Path, source_asset_key: str) -> str | None:
    """Look up the upstream asset's defs.yaml and return its declared Dagster
    resource_key, if any. Enables the SqlTransformer to inherit warehouse
    credentials from the same resource its upstream uses (Snowflake, Postgres,
    dbt-managed DuckDB, etc.) without the user having to configure it twice.

    Match rules (first hit wins):
      * an attribute literally named `resource_key`
      * any attribute ending in `_resource_key` (snowflake_resource_key,
        postgres_resource_key, warehouse_resource_key, …)
      * for dbt models (source key like `models/foo`), we skip — dbt has its
        own resource injection and the SqlTransformer's dbt-profile fallback
        already handles those cases.
    Returns None when no upstream defs.yaml is found or none of the shapes match.
    """
    if "/" in source_asset_key and source_asset_key.split("/", 1)[0] in {
        "models", "seeds", "snapshots", "analyses"
    }:
        return None

    import yaml as _yaml

    defs_root = src_dir / "defs"
    if not defs_root.exists():
        return None

    # Component-generated assets live at defs/<asset_name>/defs.yaml. The
    # source_asset_key for these is the bare asset name.
    candidates = [defs_root / source_asset_key / "defs.yaml"]
    # Fallback: scan all defs.yamls under defs/ for one whose asset_name
    # attribute matches. Cheap enough — projects have <100 components.
    for defs_yaml_path in defs_root.glob("*/defs.yaml"):
        if defs_yaml_path not in candidates:
            candidates.append(defs_yaml_path)

    for defs_yaml_path in candidates:
        if not defs_yaml_path.exists():
            continue
        try:
            parsed = _yaml.safe_load(defs_yaml_path.read_text()) or {}
        except Exception:
            continue
        attrs = parsed.get("attributes") or {}
        if not isinstance(attrs, dict):
            continue
        # Only accept a scan-hit if the asset_name actually matches. For the
        # primary candidate (defs/<key>/defs.yaml) the folder already
        # constrains the match, so skip that check to allow assets whose
        # folder name differs from asset_name.
        is_primary = defs_yaml_path == candidates[0]
        if not is_primary and attrs.get("asset_name") != source_asset_key:
            continue

        if isinstance(attrs.get("resource_key"), str) and attrs["resource_key"]:
            return attrs["resource_key"]
        for k, v in attrs.items():
            if isinstance(k, str) and k.endswith("_resource_key") and isinstance(v, str) and v:
                return v

        if is_primary:
            # Primary candidate exists but has no resource_key — no need to
            # keep scanning; secondary scan would only match by asset_name
            # anyway.
            break

    return None


class AssetDataResponse(BaseModel):
    """Response containing asset data preview."""

    success: bool
    data: list[dict[str, Any]] | None = None
    columns: list[str] | None = None
    dtypes: dict[str, str] | None = None
    shape: tuple[int, int] | None = None
    row_count: int | None = None
    column_count: int | None = None
    error: str | None = None
    sample_limit: int | None = None
    # What the step returned when that isn't a table: a dictionary, a text, a number.
    value: Any = None
    # The step sends or saves something, so this is what its last run gave. Looking never runs it.
    from_last_run: bool = False
    # Set only on a saved copy (saved=true): when these rows were read.
    saved_at: str | None = None


_LOCAL_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif"}
_LOCAL_VIDEO_EXTENSIONS = {".mp4", ".webm", ".mov", ".m4v"}
_LOCAL_AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"}
_LOCAL_MEDIA_EXTENSIONS = _LOCAL_IMAGE_EXTENSIONS | _LOCAL_VIDEO_EXTENSIONS | _LOCAL_AUDIO_EXTENSIONS | {".pdf"}


@router.get("/{project_id}/local-file")
async def get_local_file(project_id: str, path: str):
    """Serve a local file (a relative path is one in the project, where steps run), for previewing a source
    document/image/video/audio next to its extracted output (see
    DocumentExtractionReview -- reads file_lister's `local_path` column
    straight off an extractor's preview rows). Reads an arbitrary
    filesystem path, so deliberately narrow: existence + regular-file +
    known-media-extension checks, not a full sandboxed read -- acceptable
    for a local single-user desktop app.
    """
    p = Path(path)
    if not p.is_absolute():
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        p = Path(project_service._get_project_dir(project)) / p
    if p.suffix.lower() not in _LOCAL_MEDIA_EXTENSIONS:
        raise HTTPException(status_code=400, detail=f"Not a supported media file: {p.suffix}")
    if not p.exists() or not p.is_file():
        raise HTTPException(status_code=404, detail=f"File not found: {path}")
    from fastapi.responses import FileResponse
    return FileResponse(str(p))


def _as_the_step_sees_it(project_id: str, path: str) -> str:
    """A path from a step's settings: one that isn't complete starts at the project's folder, where the step runs."""
    path = os.path.expanduser(os.path.expandvars(path.strip()))
    project = None if "://" in path or os.path.isabs(path) else project_service.get_project(project_id)
    return str(project_service._get_project_dir(project) / path) if project else path


@router.get("/{project_id}/sample-files")
async def get_sample_files(project_id: str, path: str, limit: int = 6):
    """List up to `limit` files matching a raw fsspec path/glob, with no
    Dagster involved at all -- for showing a real document preview in the
    Document Extraction wizard's config step, before the source asset has
    ever been materialized (it usually hasn't, since this runs right after
    the source is picked/added). Mirrors file_lister's own bare-directory
    fix: a plain directory path resolves to itself, not its contents, so
    that case is expanded via `fs.ls()` same as there.
    """
    try:
        import fsspec
        fs, _, paths = fsspec.get_fs_token_paths(_as_the_step_sees_it(project_id, path))
        if len(paths) == 1 and fs.isdir(paths[0]):
            paths = [p for p in fs.ls(paths[0], detail=False) if not fs.isdir(p)]
        paths = paths[: max(1, limit)]
        return {"files": [{"path": p, "name": Path(p).name} for p in paths]}
    except Exception as e:
        return {"files": [], "error": str(e)}


class MediaProbeResponse(BaseModel):
    available: bool
    duration_seconds: float | None = None
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    video_codec: str | None = None
    has_audio: bool | None = None
    audio_codec: str | None = None
    sample_rate: int | None = None
    channels: int | None = None
    error: str | None = None


def _parse_frame_rate(rate: str | None) -> float | None:
    """ffprobe reports frame rate as a fraction string like "30000/1001"
    (NTSC-ish rates) or "25/1" -- never a plain float."""
    if not rate:
        return None
    try:
        if "/" in rate:
            num, den = rate.split("/", 1)
            den_f = float(den)
            return round(float(num) / den_f, 3) if den_f else None
        return round(float(rate), 3)
    except (ValueError, ZeroDivisionError):
        return None


@router.get("/{project_id}/media-probe", response_model=MediaProbeResponse)
async def media_probe(project_id: str, path: str):
    """Real ffprobe metadata for one video/audio file -- duration,
    resolution, fps, codecs -- powering the "analyze and suggest" layer in
    the video/audio config steps (e.g. suggesting a frame-extraction
    interval from the actual video length, or flagging a video with no
    audio track before someone wires it into a transcriber). No Dagster
    involved, same "instant feedback before materializing" reasoning as
    sample-files/sample-rows. Read-only, list-form subprocess call (no
    shell involved), local files only -- remote fsspec paths (s3://, ...)
    will just report unavailable rather than attempt a protocol ffprobe
    may or may not support.
    """
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return MediaProbeResponse(available=False, error="ffprobe not found on PATH")
    try:
        result = await asyncio.to_thread(
            subprocess.run,
            [ffprobe, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", path],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15,
        )
        if result.returncode != 0:
            return MediaProbeResponse(available=False, error=(result.stderr or "ffprobe failed").strip()[:300])
        data = json.loads(result.stdout)
        fmt = data.get("format") or {}
        streams = data.get("streams") or []
        video_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
        audio_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
        duration = fmt.get("duration") or (video_stream or {}).get("duration") or (audio_stream or {}).get("duration")
        return MediaProbeResponse(
            available=True,
            duration_seconds=round(float(duration), 2) if duration else None,
            width=video_stream.get("width") if video_stream else None,
            height=video_stream.get("height") if video_stream else None,
            fps=_parse_frame_rate(video_stream.get("r_frame_rate")) if video_stream else None,
            video_codec=video_stream.get("codec_name") if video_stream else None,
            has_audio=audio_stream is not None,
            audio_codec=audio_stream.get("codec_name") if audio_stream else None,
            sample_rate=int(audio_stream["sample_rate"]) if audio_stream and audio_stream.get("sample_rate") else None,
            channels=audio_stream.get("channels") if audio_stream else None,
        )
    except subprocess.TimeoutExpired:
        return MediaProbeResponse(available=False, error="ffprobe timed out")
    except Exception as e:
        return MediaProbeResponse(available=False, error=str(e)[:300])


@router.get("/{project_id}/sample-rows")
def get_sample_rows(project_id: str, path: str, limit: int = 8, find_out: bool = False, delimiter: str | None = None, encoding: str | None = None):
    """Read up to `limit` rows straight from a raw CSV/JSON/Parquet file,
    with no Dagster involved at all -- same "no materialization needed"
    reasoning as sample-files, but for tabular sources (e.g.
    dataframe_from_csv) instead of file sources, for the Classification
    wizard's config step preview. Supports the same ${VAR}/env var
    substitution dataframe_from_csv's own `file_path` field does, since
    this reads the exact same attribute value.

    With `find_out`, also how the file has to be read (`read_as`), for a step that isn't made yet, and what is wrong in plain words.
    Not async: pandas would keep everybody else waiting.
    """
    import pandas as pd
    from ..services import file_peek
    read_as: dict[str, str] = {}
    try:
        resolved = _as_the_step_sees_it(project_id, path)
        ext = Path(resolved).suffix.lower()
        if find_out and "://" not in resolved:
            if said := file_peek.problem(Path(resolved)):
                return {"columns": [], "rows": [], "error": said}
            if ext in ("", ".csv", ".txt"):
                read_as = file_peek.read_as(Path(resolved))
                read_as = {k: v for k, v in read_as.items() if not {"delimiter": delimiter, "encoding": encoding}[k]}
        if ext in (".xlsx", ".xls", ".json", ".jsonl", ".ndjson") and "://" not in resolved:
            from .results import read_table
            table = read_table(Path(resolved), limit)
            return {"columns": table.columns, "rows": table.rows, **({"error": table.error} if table.error else {})}
        if ext == ".json":
            df = pd.read_json(resolved).head(limit)
        elif ext == ".parquet":
            df = pd.read_parquet(resolved).head(limit)
        else:
            df = pd.read_csv(resolved, sep="\t" if ext == ".tsv" else delimiter or read_as.get("delimiter", ","),
                             encoding=encoding or read_as.get("encoding", "utf-8"), nrows=limit, dtype=str)  # as written: 00123 stays
        return {"columns": [str(c) for c in df.columns], "rows": json.loads(df.to_json(orient="records")), **({"read_as": read_as} if find_out else {})}
    except Exception as e:
        return {"columns": [], "rows": [], "error": str(e)}


@router.get("/{project_id}/{asset_key:path}/preview")
async def preview_asset_data(
    project_id: str,
    asset_key: str,
    no_cache: bool = False,
    sample_limit: int = 100,
    saved: bool = False,
    partition: str | None = None,
):
    """
    Execute an asset function and return its dataframe data for preview.

    Runs the asset execution in the project's Python environment to support custom components.

    Args:
        project_id: Project ID
        asset_key: Asset key (can be multi-part like "models/customers")
        no_cache: If true, skip the TTL cache and force a fresh preview.
        sample_limit: Max rows to return. Default 100 (fast). Profile mode
            can bump this to 1000+ for better distribution accuracy.
        saved: If true, only return the rows saved last time (with
            `saved_at`), without running anything. success=False when
            there are none.
        partition: For a step split by date, the date to show. The newest
            saved one when left out.

    Returns:
        Asset data in JSON format suitable for table display
    """
    # Clamp to a reasonable range so a user can't accidentally page-fault
    # the backend by asking for a million rows over HTTP.
    sample_limit = max(1, min(sample_limit, 50000))

    # Cache is keyed on (project, asset, sample_limit) — bigger samples
    # are separate cache entries. Otherwise a 100-row preview would mask
    # the 1000-row Profile request.
    cache_key = (project_id, asset_key, sample_limit)
    if saved:
        copy = await asyncio.to_thread(preview_store.load, project_id, asset_key, sample_limit)
        if not copy:
            return AssetDataResponse(success=False)
        return AssetDataResponse(**{k: v for k, v in copy.items() if k in AssetDataResponse.model_fields})
    if not no_cache and not partition:
        cached = _PREVIEW_CACHE.get(cache_key)
        if cached and (time.time() - cached[0]) < _PREVIEW_TTL_SECONDS:
            return AssetDataResponse(**cached[1])

    # Get project
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    # Get project directory
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    await project_service.wait_until_installed(project_id)

    # Get project module name
    project_module = project_service.get_project_root_module(project)

    # A warehouse_pipeline's asset IS its output table (the asset returns nothing unless return_dataframe): read the
    # table in the warehouse instead of loading the asset's value.
    try:
        import yaml as _yaml
        from ..services.warehouse_recipe_service import _defs_yaml_for_asset, _warehouse_pipeline_target, component_class
        _found = _defs_yaml_for_asset(project_dir / "src" / project_module, asset_key)
        if _found and component_class(_found[1].get("type")) == "WarehousePipelineComponent":
            _attrs = _found[1].get("attributes") or {}
            _t = _warehouse_pipeline_target(_attrs, asset_key, project_dir)
            if _t.get("table") and _t.get("dialect"):
                out = await _run_warehouse_preview(project, _attrs, {"upstream_table": _t["table"]}, _t["dialect"], [], sample_limit)
                if not out.get("success"):
                    err = out.get("error") or ""
                    if "does not exist" in err.lower() or "not found" in err.lower() or "no such table" in err.lower():
                        err = f"{asset_key} hasn't been materialized yet (its table {_t['table']} doesn't exist). Run it first. ({err})"
                    return AssetDataResponse(success=False, error=err)
                _PREVIEW_CACHE[cache_key] = (time.time(), out)
                await asyncio.to_thread(preview_store.save, project_id, asset_key, sample_limit, out)
                return AssetDataResponse(**{k: v for k, v in out.items() if k in AssetDataResponse.model_fields})
    except HTTPException:
        raise
    except Exception as _e:  # noqa: BLE001 -- fall through to the normal preview
        print(f"[preview] warehouse_pipeline table preview skipped: {_e}", flush=True)

    # Set up environment. project_subprocess_env already fixes PATH/
    # VIRTUAL_ENV/PYTHONHOME (see its docstring) -- without that, a
    # state-backed dbt component's manifest refresh (run as part of just
    # loading definitions, before any asset actually executes) constructs
    # its own internal DbtCliResource that resolves "dbt" off PATH/
    # VIRTUAL_ENV, failing pydantic validation ("The dbt executable 'dbt'
    # does not exist") before the preview ever gets a chance to run. This
    # endpoint used to only patch PATH (materialize() had the full fix);
    # layer PYTHONPATH on top since this specific call also needs the
    # project's src/ importable.
    import os
    env = preview_env(project_dir)
    project_src_dir = project_dir / "src"
    if "PYTHONPATH" in env:
        env["PYTHONPATH"] = f"{project_src_dir}{os.pathsep}{env['PYTHONPATH']}"
    else:
        env["PYTHONPATH"] = str(project_src_dir)
    env["DESIGNER_SAVED_RESULTS"] = str(project_dir.absolute() / ".designer_dagster_home" / "storage")
    if partition:
        if not re.fullmatch(r"[\w.:|-]+", partition) or ".." in partition:
            return AssetDataResponse(success=False, error=f"'{partition}' isn't a date or name this step is split by.")
        env["DESIGNER_PREVIEW_PARTITION"] = partition
    # Looking at a step never sends, publishes or saves anything (see preview_safety).
    from ..services import preview_safety
    env["DESIGNER_PREVIEW_MODES"] = json.dumps(await preview_safety.modes(project))

    # Get the project's Python executable
    project_python = project_service._get_project_python_path(project)

    # The graph the backend already loaded for this project tags every
    # node with `kinds` (e.g. ["dbt", "duckdb"]) -- cheap, in-memory, no
    # extra file I/O. preview_asset.py otherwise always imports the WHOLE
    # project's definitions.py first (resolving the entire installed
    # component catalog) before ever checking whether it could skip
    # straight to the dbt-show shortcut -- confirmed live as pure wasted
    # work for a dbt-model preview specifically, since dbt models don't
    # need any Python-side asset resolution at all. Passing this hint
    # lets the script skip that expensive import entirely when we already
    # know the answer.
    is_dbt_hint = False
    for node in project.graph.nodes:
        node_data = node.data or {}
        if (node_data.get("asset_key") or node.id) == asset_key:
            is_dbt_hint = "dbt" in (node_data.get("kinds") or [])
            break
    try:
        # Serialize against any other subprocess call loading this same
        # project's defs (asset introspection, partition info, config
        # schema, ...) -- a state-backed dbt component's manifest refresh
        # writes to a shared on-disk cache, and two of these landing
        # concurrently can race on it with no coordination otherwise.
        #
        # Skipped entirely when is_dbt_hint is set: that path never
        # imports the project's definitions (so never touches the shared
        # cache this lock protects), but it was still SERIALIZED behind
        # it anyway -- confirmed live, a dbt preview that should take
        # under a second instead took 37-39s because an unrelated,
        # already-slow `dg list defs` call (asset introspection, 30-70s
        # on this project's large component catalog) happened to be
        # holding the lock at the same moment. The fast path doesn't need
        # to wait in a line it was never actually contending for.
        import contextlib

        @contextlib.asynccontextmanager
        async def _maybe_defs_lock():
            if is_dbt_hint:
                yield
            else:
                from ..services.asset_introspection_service import get_project_defs_lock
                async with get_project_defs_lock(project_id):
                    yield

        async with _maybe_defs_lock():
            # Run the preview script in the project's Python environment.
            # Off the event loop -- a synchronous subprocess.run here
            # blocks the WHOLE backend (every other open project's
            # requests), not just this one, for the full execution time;
            # exactly the kind of multi-second stall the comment above
            # this block was written to describe for the lock itself.
            result = await asyncio.to_thread(
                subprocess.run,
                [
                    str(project_python),
                    "-m",
                    "scripts.preview_asset",
                    project_module,
                    asset_key,
                    str(sample_limit),
                    "1" if is_dbt_hint else "0",
                ],
                cwd=Path.cwd(),  # Run from backend directory
                env=env,
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=60,  # 60 second timeout for asset execution
                **isolated_console_kwargs(),
            )

        if result.returncode != 0:
            preview_store.forget(project_id, asset_key, sample_limit)
            # Try to parse error from output
            try:
                # Get the last line which should be JSON
                stdout_lines = result.stdout.strip().split('\n')
                last_line = stdout_lines[-1] if stdout_lines else ""
                error_data = json.loads(last_line or result.stderr)
                return AssetDataResponse(
                    success=False,
                    error=error_data.get("error", "Failed to execute asset")
                )
            except json.JSONDecodeError:
                return AssetDataResponse(
                    success=False,
                    error=f"Failed to execute asset: {result.stderr}"
                )

        # Parse the JSON output from the script (last line)
        stdout_lines = result.stdout.strip().split('\n')
        last_line = stdout_lines[-1] if stdout_lines else ""
        output_data = json.loads(last_line)
        # Only cache successful previews — errors are usually "not
        # materialized yet" and should re-check on next click.
        if output_data.get('success'):
            if not partition:
                _PREVIEW_CACHE[cache_key] = (time.time(), output_data)
                await asyncio.to_thread(preview_store.save, project_id, asset_key, sample_limit, output_data)
            # Log a preview event so the Ingestions tab has row-count data
            # to trend on. `row_count` is the TRUE total (from COUNT(*) on
            # warehouse-sourced previews, len(df) on in-memory). Bytes are
            # a very rough estimate — assume 30 bytes/cell — but at least
            # gives the "bytes ingested" tile something to move.
            try:
                from ..services.ingestion_history import record_event
                rows = output_data.get('row_count') or (
                    len(output_data.get('data') or [])
                )
                col_count = output_data.get('column_count') or len(output_data.get('columns') or [])
                bytes_est = rows * col_count * 30 if rows and col_count else None
                if output_data.get('value') is None:  # not a table: no rows to count
                    record_event(
                        project_dir,
                        event_type="preview",
                        asset_key=asset_key,
                        rows=int(rows) if rows is not None else None,
                        bytes_ingested=int(bytes_est) if bytes_est else None,
                        status="success",
                    )
            except Exception as _e:
                print(f"[preview] Warning: could not record ingestion event: {_e}")
            # Also remember the observed schema (columns + dtypes) so the
            # Dagster AI planner can inject a real schema into future prompts
            # instead of the model having to guess columns for dynamic
            # sources (file readers, SQL queries, upstream chains, etc.).
            cols = output_data.get('columns')
            if cols:
                # Schema cache is keyed on (project, asset) — the schema
                # doesn't depend on sample size, so a 100-row and 1000-row
                # preview share the same schema entry.
                remember_schema(project_id, asset_key, list(cols), dict(output_data.get('dtypes') or {}))
        return AssetDataResponse(**output_data)

    except json.JSONDecodeError as e:
        return AssetDataResponse(
            success=False,
            error=f"Failed to parse output: {str(e)}"
        )
    except subprocess.TimeoutExpired:
        return AssetDataResponse(
            success=False,
            error="Asset execution timed out (60 seconds)"
        )
    except Exception as e:
        return AssetDataResponse(
            success=False,
            error=f"Unexpected error: {str(e)}"
        )


class FilterCondition(BaseModel):
    column: str
    operator: str
    value: str


class TransformConfig(BaseModel):
    columnsToKeep: list[str] | None = None
    columnsToDrop: list[str] | None = None
    columnRenames: dict[str, str] | None = None  # e.g., {"old_name": "new_name"}
    filters: list[FilterCondition] = []
    dropDuplicates: bool = False
    dropNA: bool = False
    fillNAValue: str | None = None
    sortBy: list[str] | None = None
    sortAscending: bool = True
    groupBy: list[str] | None = None
    aggregations: dict[str, str] | None = None  # e.g., {"amount": "sum", "id": "count"}
    stringOperations: list[dict[str, str]] | None = None  # e.g., [{"column": "name", "operation": "upper"}]
    stringReplace: dict[str, dict[str, str]] | None = None
    calculatedColumns: dict[str, str] | None = None  # e.g., {"total": "price * quantity"}
    pivotConfig: dict[str, str] | None = None
    unpivotConfig: dict[str, Any] | None = None
    limitRows: int | None = None  # LIMIT N — applied last after all other ops.
    replaceOps: list[dict[str, str]] | None = None  # [{column, find, replace}]
    splitOps: list[dict[str, str]] | None = None  # [{column, delimiter, into}]
    windowOps: list[dict[str, Any]] | None = None  # [{kind, orderBy, partitionBy, orderAsc, into}]
    countMatchOps: list[dict[str, Any]] | None = None  # [{column, operator, value, into, partitionBy}]
    caseWhenOps: list[dict[str, Any]] | None = None  # [{branches, else, into}]
    concatOps: list[dict[str, str]] | None = None  # [{columns, separator, into}]
    dateExtractOps: list[dict[str, str]] | None = None  # [{column, part, into}]
    substringOps: list[dict[str, Any]] | None = None  # [{column, start, length, into}]
    numericOps: list[dict[str, Any]] | None = None  # [{column, op, digits, into}]
    sampleConfig: dict[str, Any] | None = None  # {n, fraction, random}
    binOps: list[dict[str, Any]] | None = None  # [{column, boundaries, labels, into}]
    dedupeSubset: dict[str, Any] | None = None  # {subsetCols, keep}
    cumsumOps: list[dict[str, Any]] | None = None  # [{column, partitionBy, orderBy, orderAsc, into}]
    fillDirectionOps: list[dict[str, Any]] | None = None  # [{column, direction, partitionBy, orderBy}]


class CreateTransformerRequest(BaseModel):
    sourceAssetKey: str
    newAssetName: str
    transformConfig: TransformConfig


class CreateSqlSourceTransformerRequest(BaseModel):
    """Start a SQL transform from a resource or a bare connection string --
    no existing Dagster asset needed, unlike CreateTransformerRequest above.
    Set exactly one of resourceKey / connectionUrlEnvVar."""
    sourceSql: str
    resourceKey: str | None = None
    connectionUrlEnvVar: str | None = None
    newAssetName: str
    transformConfig: TransformConfig


class CreateJoinRequest(BaseModel):
    """Join two existing assets together. Set exactly one of `on` (same
    column name(s) on both sides) or `leftOn`/`rightOn` (names differ).
    Routes to the warehouse-native SqlJoinComponent when both sides are
    already warehouse-backed and share a connection (see
    _resolve_warehouse_source), otherwise to the community dataframe_join
    component."""
    leftAssetKey: str
    rightAssetKey: str
    newAssetName: str
    how: str = "inner"
    on: list[str] | None = None
    leftOn: list[str] | None = None
    rightOn: list[str] | None = None
    suffixes: list[str] | None = None
    keepColumns: list[str] | None = None
    rename: dict[str, str] | None = None
    # Real, unrenamed upstream column lists for each side -- lets a
    # warehouse-native join build an unambiguous SQL projection without a
    # live schema-reflection connection of its own. Unused by dataframe_join.
    leftColumns: list[str] | None = None
    rightColumns: list[str] | None = None


def _resolve_warehouse_source(src_dir: Path, source_asset_key: str) -> "tuple[str, str | None] | None":
    """If source_asset_key is warehouse-native, return
    (sql_table_identifier, resource_key). Otherwise None.

    Same two real signals create_transformer_asset's upstream_is_warehouse
    uses, but this also resolves the actual table identifier so a SQL-
    native join can FROM/JOIN it directly:
      1. dbt asset keys (models/seeds/snapshots/analyses) -- table is
         always `main.<last segment>` under the default dbt-duckdb profile.
      2. An asset produced by SqlTransformerComponent or SqlJoinComponent
         itself -- its defs.yaml declares output_schema (+ optionally
         resource_key), and the table is `<output_schema>.<asset_name>`.
    A DataFrame-producing component (dataframe_join, dataframe_transformer,
    file readers, ...) returns None -- there's no warehouse table to join
    against without materializing it into one first.
    """
    if "/" in source_asset_key and source_asset_key.split("/", 1)[0] in {
        "models", "seeds", "snapshots", "analyses"
    }:
        return f"main.{source_asset_key.rsplit('/', 1)[-1]}", None

    import yaml as _yaml

    defs_yaml_path = src_dir / "defs" / source_asset_key / "defs.yaml"
    if not defs_yaml_path.exists():
        return None
    try:
        parsed = _yaml.safe_load(defs_yaml_path.read_text()) or {}
    except Exception:
        return None
    component_type = parsed.get("type") or ""
    attrs = parsed.get("attributes") or {}
    if not isinstance(attrs, dict):
        return None
    if "SqlTransformerComponent" in component_type or "SqlJoinComponent" in component_type:
        output_schema = attrs.get("output_schema", "main")
        resource_key = attrs.get("resource_key") or _infer_upstream_resource_key(src_dir, source_asset_key)
        return f"{output_schema}.{source_asset_key}", resource_key
    return None


def _translate_transform_config_to_sql_attrs(transform_config: "TransformConfig") -> dict:
    """The pure TransformConfig -> SqlTransformerComponent-attributes
    translation, shared by both the asset-sourced and raw-SQL-sourced
    entry points -- everything except the source-specific keys
    (asset_name, upstream_*/source_sql, output_schema, resource_key),
    which each caller sets itself.

    group_by/aggregations, drop_na, and string_operations compile to real
    SQL (GROUP BY + aggregate functions, IS NOT NULL checks, UPPER/LOWER/
    TRIM/INITCAP) -- see sql_transformer.py. Still-unsupported fields
    (pivot, unpivot, string_replace, fill_na -- the last two need full
    schema reflection to stay type-safe, which that component deliberately
    avoids) are dropped silently; the user can re-do those in a DataFrame
    branch if they need them.
    """
    sql_attrs: dict = {}
    if transform_config.columnsToKeep:
        sql_attrs["columns_to_keep"] = ",".join(transform_config.columnsToKeep)
    if transform_config.columnsToDrop:
        sql_attrs["columns_to_drop"] = ",".join(transform_config.columnsToDrop)
    if transform_config.columnRenames:
        sql_attrs["rename_columns"] = json.dumps(transform_config.columnRenames)
    if transform_config.dropDuplicates:
        sql_attrs["drop_duplicates"] = True
    if transform_config.dropNA:
        sql_attrs["drop_na"] = True
    if transform_config.groupBy:
        sql_attrs["group_by"] = ",".join(transform_config.groupBy)
    if transform_config.aggregations:
        sql_attrs["agg_functions"] = json.dumps(transform_config.aggregations)
    if transform_config.stringOperations:
        sql_attrs["string_operations"] = json.dumps(transform_config.stringOperations)
    if transform_config.sortBy:
        sql_attrs["sort_by"] = ",".join(transform_config.sortBy)
        sql_attrs["sort_ascending"] = transform_config.sortAscending
    if transform_config.calculatedColumns:
        sql_attrs["calculated_columns"] = json.dumps(transform_config.calculatedColumns)
    if transform_config.limitRows is not None and transform_config.limitRows > 0:
        sql_attrs["limit_rows"] = transform_config.limitRows
    if transform_config.replaceOps:
        sql_attrs["replace_ops"] = json.dumps(transform_config.replaceOps)
    if transform_config.splitOps:
        sql_attrs["split_ops"] = json.dumps(transform_config.splitOps)
    if transform_config.windowOps:
        sql_attrs["window_ops"] = json.dumps(transform_config.windowOps)
    if transform_config.countMatchOps:
        sql_attrs["count_match_ops"] = json.dumps(transform_config.countMatchOps)
    if transform_config.caseWhenOps:
        sql_attrs["case_when_ops"] = json.dumps(transform_config.caseWhenOps)
    if transform_config.concatOps:
        sql_attrs["concat_ops"] = json.dumps(transform_config.concatOps)
    if transform_config.dateExtractOps:
        sql_attrs["date_extract_ops"] = json.dumps(transform_config.dateExtractOps)
    if transform_config.substringOps:
        sql_attrs["substring_ops"] = json.dumps(transform_config.substringOps)
    if transform_config.numericOps:
        sql_attrs["numeric_ops"] = json.dumps(transform_config.numericOps)
    if transform_config.sampleConfig:
        sql_attrs["sample_config"] = json.dumps(transform_config.sampleConfig)
    if transform_config.binOps:
        sql_attrs["bin_ops"] = json.dumps(transform_config.binOps)
    if transform_config.dedupeSubset:
        sql_attrs["dedupe_subset"] = json.dumps(transform_config.dedupeSubset)
    if transform_config.cumsumOps:
        sql_attrs["cumsum_ops"] = json.dumps(transform_config.cumsumOps)
    if transform_config.fillDirectionOps:
        sql_attrs["fill_direction_ops"] = json.dumps(transform_config.fillDirectionOps)
    # Filter translation: pandas query → SQL WHERE. Basic operators only;
    # anything involving `.str.contains` or method chains falls through
    # unchanged and may fail at run time.
    if transform_config.filters:
        sql_parts = []
        for f in transform_config.filters:
            col, op, val = f.column, f.operator, f.value
            if op == "equals":
                sql_parts.append(f'"{col}" = ' + (val if val.lower() in ('true', 'false') else f"'{val}'"))
            elif op == "not_equals":
                sql_parts.append(f'"{col}" != ' + (val if val.lower() in ('true', 'false') else f"'{val}'"))
            elif op == "greater_than":
                sql_parts.append(f'"{col}" > {val}')
            elif op == "less_than":
                sql_parts.append(f'"{col}" < {val}')
            elif op == "contains":
                sql_parts.append(f'"{col}" LIKE \'%{val}%\'')
            elif op == "not_contains":
                sql_parts.append(f'"{col}" NOT LIKE \'%{val}%\'')
        if sql_parts:
            sql_attrs["filter_expression"] = " AND ".join(sql_parts)
    return sql_attrs


@router.post("/{project_id}/create-sql-transformer", dependencies=[Depends(local_only)])
async def create_sql_source_transformer(project_id: str, request: CreateSqlSourceTransformerRequest):
    """Start a SQL transform straight from a resource or a bare connection
    string -- the "let me visually transform my data by a resource or
    SQLAlchemy connection" entry point, no existing Dagster asset required.
    Always SqlTransformerComponent (a raw SQL source is definitionally
    warehouse-backed, no DataFrame-vs-SQL routing decision to make).
    Mirrors create_transformer_asset's real write/regenerate/save sequence
    below, minus the custom-lineage edge (there's no source asset to link
    from -- this is a root asset)."""
    from ..services.project_service import project_service
    from ..models.project import ProjectUpdate, ComponentInstance
    from ..services.asset_introspection_service import asset_introspection_service

    if bool(request.resourceKey) == bool(request.connectionUrlEnvVar):
        raise HTTPException(status_code=400, detail="Set exactly one of resourceKey or connectionUrlEnvVar.")

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    component_id = request.newAssetName.replace('-', '_').replace(' ', '_').lower()
    src_dir = project_dir / "src" / project_service.get_project_root_module(project)
    defs_dir = src_dir / "defs" / component_id
    defs_dir.mkdir(parents=True, exist_ok=True)

    sql_attrs: dict = {
        "asset_name": component_id,
        "source_sql": request.sourceSql,
        "output_schema": "main",
    }
    if request.resourceKey:
        sql_attrs["resource_key"] = request.resourceKey
    else:
        sql_attrs["connection_url_env_var"] = request.connectionUrlEnvVar
    sql_attrs.update(_translate_transform_config_to_sql_attrs(request.transformConfig))

    transformer_component_type = f"{project_service.get_project_root_module(project)}.dagster_designer_components.SqlTransformerComponent"

    with open(defs_dir / "defs.yaml", "w") as f:
        yaml.dump({"type": transformer_component_type, "attributes": sql_attrs}, f, default_flow_style=False, sort_keys=False)

    component_exists = any(c.component_type == transformer_component_type and c.id == component_id for c in project.components)
    if not component_exists:
        project.components.append(ComponentInstance(
            id=component_id,
            component_type=transformer_component_type,
            label=request.newAssetName,
            attributes={"asset_name": component_id},
            translation=None,
            post_processing=None,
            is_asset_factory=False,
        ))

    asset_introspection_service.clear_cache(project.id)
    try:
        asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project, recalculate_layout=False)
        transformer_node = next((n for n in asset_nodes if n.id == component_id or n.data.get('asset_key') == component_id), None)
        if transformer_node:
            non_asset_nodes = [n for n in project.graph.nodes if n.node_kind != "asset"]
            project.graph.nodes = non_asset_nodes + asset_nodes
            edge_map = {edge.id: edge for edge in asset_edges}
            project.graph.edges = list(edge_map.values())
        else:
            print(f"[Create SQL Transformer] Warning: could not find node '{component_id}' in regenerated assets", flush=True)
    except Exception as e:
        print(f"[Create SQL Transformer] Warning: failed to regenerate assets, but transformer files were created: {e}", flush=True)

    updated_project = project_service.update_project(
        project_id,
        ProjectUpdate(components=project.components, graph=project.graph),
    )
    return updated_project if updated_project else project


def _dataframe_transformer_upstream_attrs(attributes: dict) -> dict:
    """Rewrite a single upstream given as `upstream_asset_keys: "a"` (the SQL
    transformer's convention) into the community DataFrameTransformerComponent's
    `upstream_asset_key: "a"`; comma-separated values become a real list."""
    attrs = dict(attributes)
    raw = attrs.pop("upstream_asset_keys", None)
    if raw is None or raw == "":
        return attrs
    keys = [k.strip() for k in str(raw).split(",") if k.strip()] if isinstance(raw, str) else list(raw)
    if len(keys) == 1:
        attrs["upstream_asset_key"] = keys[0]
    elif keys:
        attrs["upstream_asset_keys"] = keys
    return attrs


async def _community_package_importable(project_dir: Path) -> bool:
    """True if the project's own venv can import dagster_community_components."""
    from ..core.uv_binary import venv_bin_path

    py = venv_bin_path(project_dir / ".venv", "python")
    if not py.exists():
        return False
    try:
        r = await asyncio.to_thread(
            subprocess.run,
            [str(py), "-c", "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('dagster_community_components') else 1)"],
            capture_output=True, timeout=30,
        )
        return r.returncode == 0
    except Exception:
        return False


@router.post("/{project_id}/create-transformer", dependencies=[Depends(local_only)])
async def create_transformer_asset(project_id: str, request: CreateTransformerRequest):
    """Create a new transformer asset that applies transformations to a source asset.

    This endpoint creates a new DataFrameTransformerComponent instance with the
    specified transformation configuration and adds it to the project.
    """
    from ..services.project_service import project_service
    from ..models.project import ProjectUpdate
    from ..models.graph import GraphNode, GraphEdge
    import uuid
    import yaml
    from pathlib import Path

    print(f"[Create Transformer] ========== START ==========", flush=True)
    print(f"[Create Transformer] Request data: sourceAssetKey='{request.sourceAssetKey}', newAssetName='{request.newAssetName}'", flush=True)
    print(f"[Create Transformer] Transform config: {request.transformConfig}", flush=True)

    # Get project
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    # Generate component ID
    component_id = request.newAssetName.replace('-', '_').replace(' ', '_').lower()

    # Create component directory structure in the correct location
    src_dir = project_dir / "src" / project_service.get_project_root_module(project)
    defs_dir = src_dir / "defs" / component_id
    defs_dir.mkdir(parents=True, exist_ok=True)

    # Detect whether the upstream asset lives in a warehouse (dbt model / sink
    # component output, or a component instance running in a warehouse-
    # native execution mode) vs. produces a Python DataFrame in-process.
    # Warehouse upstreams get the SqlTransformerComponent (in-warehouse SQL,
    # no data movement); DataFrame upstreams get DataFrameTransformerComponent.
    #
    # Two real signals, not one heuristic:
    #  1. dbt asset keys always look like "models/<name>" / "seeds/<name>" /
    #     etc. -- these aren't tracked as project.components instances at
    #     all (they're raw dbt models), so this is the only signal
    #     available for them.
    #  2. A tracked component instance producing this asset: check its OWN
    #     config for a definitive warehouse-native signal instead of
    #     guessing from the asset name's spelling. Concretely,
    #     execution_mode='sql' (context_engineering_pipeline's pushdown
    #     mode, added this session, writes value=None -- no DataFrame
    #     exists at all, so misrouting this to DataFrameTransformerComponent
    #     would crash on a missing frame) or the source component itself
    #     being a SqlTransformerComponent both mean "no DataFrame to hand
    #     the pandas path, this lives in a table."
    upstream_is_warehouse = '/' in request.sourceAssetKey and request.sourceAssetKey.split('/', 1)[0] in {
        'models', 'seeds', 'snapshots', 'analyses'
    }
    if not upstream_is_warehouse:
        for _c in project.components:
            if (_c.attributes or {}).get('asset_name') != request.sourceAssetKey:
                continue
            if (_c.attributes or {}).get('execution_mode') == 'sql':
                upstream_is_warehouse = True
            elif 'SqlTransformer' in (_c.component_type or ''):
                upstream_is_warehouse = True
            break
    # A warehouse_pipeline upstream (Eric's component library) is a table too; this path is only reached for
    # recipes the warehouse_pipeline path can't express, so point the SqlTransformer at that table and connection.
    warehouse_pipeline_upstream: dict | None = None
    if not upstream_is_warehouse:
        from ..services.warehouse_recipe_service import resolve_warehouse_target
        _t = resolve_warehouse_target(project_dir, src_dir, request.sourceAssetKey, project.components)
        if _t.get("source_kind") == "warehouse_pipeline" and _t.get("table"):
            upstream_is_warehouse = True
            warehouse_pipeline_upstream = _t

    # Build transformation configuration for the transformer component
    # The DataFrameTransformerComponent expects specific attributes, not a transforms array
    attributes = {
        "asset_name": component_id,
        "upstream_asset_keys": request.sourceAssetKey  # Set upstream dependency immediately
    }

    # Convert columnsToKeep to filter_columns (comma-separated string)
    if request.transformConfig.columnsToKeep:
        attributes["filter_columns"] = ",".join(request.transformConfig.columnsToKeep)

    # Convert columnsToDrop to drop_columns (comma-separated string)
    if request.transformConfig.columnsToDrop:
        attributes["drop_columns"] = ",".join(request.transformConfig.columnsToDrop)

    # Convert columnRenames to rename_columns (JSON string)
    if request.transformConfig.columnRenames:
        attributes["rename_columns"] = json.dumps(request.transformConfig.columnRenames)

    # Convert filter operations to filter_expression (pandas query)
    if request.transformConfig.filters:
        filter_parts = []
        for filter_cond in request.transformConfig.filters:
            column = filter_cond.column
            operator = filter_cond.operator
            value = filter_cond.value

            # Convert operator to pandas query syntax
            if operator == "equals":
                # Properly quote string values
                if value.lower() in ['true', 'false']:
                    filter_parts.append(f"{column} == {value.capitalize()}")
                else:
                    filter_parts.append(f"{column} == '{value}'")
            elif operator == "not_equals":
                if value.lower() in ['true', 'false']:
                    filter_parts.append(f"{column} != {value.capitalize()}")
                else:
                    filter_parts.append(f"{column} != '{value}'")
            elif operator == "greater_than":
                filter_parts.append(f"{column} > {value}")
            elif operator == "less_than":
                filter_parts.append(f"{column} < {value}")
            elif operator == "contains":
                filter_parts.append(f"{column}.str.contains('{value}')")

        if filter_parts:
            attributes["filter_expression"] = " and ".join(filter_parts)

    # Add row operations
    if request.transformConfig.dropDuplicates:
        attributes["drop_duplicates"] = True

    if request.transformConfig.dropNA:
        attributes["drop_na"] = True

    if request.transformConfig.fillNAValue:
        attributes["fill_na_value"] = request.transformConfig.fillNAValue

    # Add sorting
    if request.transformConfig.sortBy:
        attributes["sort_by"] = ",".join(request.transformConfig.sortBy)
        attributes["sort_ascending"] = request.transformConfig.sortAscending

    # Add grouping/aggregation
    if request.transformConfig.groupBy:
        attributes["group_by"] = ",".join(request.transformConfig.groupBy)

    if request.transformConfig.aggregations:
        attributes["agg_functions"] = json.dumps(request.transformConfig.aggregations)

    # Add string operations
    if request.transformConfig.stringOperations:
        attributes["string_operations"] = json.dumps(request.transformConfig.stringOperations)

    if request.transformConfig.stringReplace:
        attributes["string_replace"] = json.dumps(request.transformConfig.stringReplace)

    # Add calculated columns
    if request.transformConfig.calculatedColumns:
        attributes["calculated_columns"] = json.dumps(request.transformConfig.calculatedColumns)

    # Add pivot/unpivot
    if request.transformConfig.pivotConfig:
        attributes["pivot_config"] = json.dumps(request.transformConfig.pivotConfig)

    if request.transformConfig.unpivotConfig:
        attributes["unpivot_config"] = json.dumps(request.transformConfig.unpivotConfig)

    # Add row limit
    if request.transformConfig.limitRows is not None and request.transformConfig.limitRows > 0:
        attributes["limit_rows"] = request.transformConfig.limitRows

    # Add replace / split / window ops. The community DataFrameTransformer may
    # not recognize these fields yet (its schema is external), but passing
    # them through is harmless and lets it pick them up once its schema
    # widens. Our own SqlTransformerComponent has first-class support.
    if request.transformConfig.replaceOps:
        attributes["replace_ops"] = json.dumps(request.transformConfig.replaceOps)
    if request.transformConfig.splitOps:
        attributes["split_ops"] = json.dumps(request.transformConfig.splitOps)
    if request.transformConfig.windowOps:
        attributes["window_ops"] = json.dumps(request.transformConfig.windowOps)
    if request.transformConfig.countMatchOps:
        attributes["count_match_ops"] = json.dumps(request.transformConfig.countMatchOps)
    if request.transformConfig.caseWhenOps:
        attributes["case_when_ops"] = json.dumps(request.transformConfig.caseWhenOps)
    if request.transformConfig.concatOps:
        attributes["concat_ops"] = json.dumps(request.transformConfig.concatOps)
    if request.transformConfig.dateExtractOps:
        attributes["date_extract_ops"] = json.dumps(request.transformConfig.dateExtractOps)
    if request.transformConfig.substringOps:
        attributes["substring_ops"] = json.dumps(request.transformConfig.substringOps)
    if request.transformConfig.numericOps:
        attributes["numeric_ops"] = json.dumps(request.transformConfig.numericOps)
    if request.transformConfig.sampleConfig:
        attributes["sample_config"] = json.dumps(request.transformConfig.sampleConfig)
    if request.transformConfig.binOps:
        attributes["bin_ops"] = json.dumps(request.transformConfig.binOps)
    if request.transformConfig.dedupeSubset:
        attributes["dedupe_subset"] = json.dumps(request.transformConfig.dedupeSubset)
    if request.transformConfig.cumsumOps:
        attributes["cumsum_ops"] = json.dumps(request.transformConfig.cumsumOps)
    if request.transformConfig.fillDirectionOps:
        attributes["fill_direction_ops"] = json.dumps(request.transformConfig.fillDirectionOps)

    # Pick the right transformer backend based on upstream type.
    if upstream_is_warehouse:
        # Translate the DF-style attributes we built above into SQL-style ones
        # SqlTransformerComponent expects. group_by/aggregations, drop_na, and
        # string_operations now compile to real SQL (GROUP BY + aggregate
        # functions, IS NOT NULL checks, UPPER/LOWER/TRIM/INITCAP) -- see
        # sql_transformer.py. Still-unsupported fields (pivot, unpivot,
        # string_replace, fill_na -- the last two need full schema reflection
        # to stay type-safe, which this component deliberately avoids) are
        # dropped with a warning; the user can re-do those in a DataFrame
        # branch if they need them.
        sql_attrs: dict = {
            "asset_name": attributes["asset_name"],
            "upstream_asset_keys": attributes["upstream_asset_keys"],
            # dbt models materialize under `main` in the default profile;
            # the last segment of the asset key is the table name.
            "upstream_table": f"main.{request.sourceAssetKey.rsplit('/', 1)[-1]}",
            "output_schema": "main",
        }
        if warehouse_pipeline_upstream:
            sql_attrs["upstream_table"] = warehouse_pipeline_upstream["table"]
            if "." in warehouse_pipeline_upstream["table"]:
                sql_attrs["output_schema"] = warehouse_pipeline_upstream["table"].rsplit(".", 1)[0]
            if warehouse_pipeline_upstream.get("database_url_env_var"):
                sql_attrs["connection_url_env_var"] = warehouse_pipeline_upstream["database_url_env_var"]
            elif warehouse_pipeline_upstream.get("database_url"):
                sql_attrs["connection_url"] = warehouse_pipeline_upstream["database_url"]
        sql_attrs.update(_translate_transform_config_to_sql_attrs(request.transformConfig))

        # Auto-detect a Dagster resource_key from the upstream's defs.yaml so
        # the SqlTransformer inherits warehouse credentials the same way its
        # upstream does. We look for any attribute matching *_resource_key
        # (or bare `resource_key`) on the upstream component. First match wins
        # — surfaced in the SQL transformer so users can override in the UI.
        inferred_resource_key = _infer_upstream_resource_key(src_dir, request.sourceAssetKey)
        if inferred_resource_key:
            sql_attrs["resource_key"] = inferred_resource_key
            print(f"[Create Transformer] Auto-detected resource_key='{inferred_resource_key}' from upstream {request.sourceAssetKey}", flush=True)

        attributes = sql_attrs
        transformer_component_type = f"{project_service.get_project_root_module(project)}.dagster_designer_components.SqlTransformerComponent"
        print(f"[Create Transformer] Using SqlTransformerComponent for warehouse upstream {request.sourceAssetKey}", flush=True)
    else:
        # In the default "as_package" mode (see Project.component_install_mode),
        # reference the component straight from the dagster-community-components
        # package -- nothing to vendor, and no CLI-scaffolded example instance
        # that can break the whole project's definitions load. Only fall back to
        # a vendored copy for the vendored modes, or if the package isn't there.
        install_mode = getattr(project, "component_install_mode", None) or "as_package"
        use_package = install_mode == "as_package" and await _community_package_importable(project_dir)
        # The community DataFrameTransformerComponent takes a single upstream as
        # `upstream_asset_key` (str); `upstream_asset_keys` is a LIST there (since
        # FIELD_CONVENTIONS alignment). Designer's own SqlTransformerComponent
        # keeps a comma-separated `upstream_asset_keys`, so only rename here.
        attributes = _dataframe_transformer_upstream_attrs(attributes)
        if use_package:
            transformer_component_type = "dagster_community_components.DataFrameTransformerComponent"
            print("[Create Transformer] Using DataFrameTransformerComponent from the dagster-community-components package", flush=True)
        else:
            transformer_component_type = f"{project_service.get_project_root_module(project)}.components.dataframe_transformer.DataFrameTransformerComponent"
        # DataFrameTransformerComponent is a community template. If the user
        # hasn't installed it yet, the defs.yaml we're about to write will
        # reference a module that doesn't exist and Dagster's next reload
        # will error. Install it via the CLI on demand.
        dft_dir = src_dir / "components" / "dataframe_transformer"
        if not use_package and not dft_dir.exists():
            print(f"[Create Transformer] dataframe_transformer template not installed; auto-installing via CLI…", flush=True)
            import subprocess
            try:
                # Off the event loop -- this is a real `uv add`-triggering
                # install that can take real time, and a synchronous
                # subprocess.run here would otherwise freeze the WHOLE
                # backend (every other open project's requests) for the
                # duration, not just this one.
                cli_result = await asyncio.to_thread(
                    subprocess.run,
                    [
                        find_uv_binary("uvx"), "--from", "dagster-community-components-cli",
                        "dagster-component", "add", "dataframe_transformer",
                        "--auto-install", "--manager", "uv", "--force",
                    ],
                    cwd=str(project_dir),
                    # See templates_registry.py's identical install call for
                    # why: --manager uv makes the CLI itself shell out to
                    # bare "uv" internally, which needs our bundled uv on
                    # PATH to find it -- and VIRTUAL_ENV must point at THIS
                    # project's own venv, not whatever this backend process
                    # itself runs from, since that internal `uv add` call
                    # installs the component's requirements.txt.
                    env=env_with_bundled_uv_on_path(project_subprocess_env(project_dir)),
                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300,
                )
                if cli_result.returncode != 0:
                    tail = (cli_result.stderr or cli_result.stdout or "").strip().splitlines()[-5:]
                    raise HTTPException(
                        status_code=500,
                        detail=(
                            "Couldn't install DataFrameTransformerComponent (community template). "
                            "Please install it manually via the Library tab, or use a warehouse-mode "
                            f"upstream (dbt model / sink). CLI output: {' | '.join(tail)}"
                        ),
                    )
                print(f"[Create Transformer] Installed dataframe_transformer template", flush=True)
                # dg's `add` also writes its own defs.yaml stub at
                # defs/dataframe_transformer/defs.yaml — we're about to write
                # our own instance elsewhere, so nuke the stub to avoid a
                # duplicate 0-config instance that would break validation.
                stub_defs = src_dir / "defs" / "dataframe_transformer" / "defs.yaml"
                if stub_defs.exists():
                    try:
                        import shutil as _sh
                        _sh.rmtree(stub_defs.parent)
                        print(f"[Create Transformer] Cleaned up stub defs at {stub_defs.parent}", flush=True)
                    except Exception as e:
                        print(f"[Create Transformer] Warning: couldn't remove stub defs: {e}", flush=True)
            except subprocess.TimeoutExpired:
                raise HTTPException(status_code=504, detail="Auto-install of dataframe_transformer timed out.")
            except FileNotFoundError:
                raise HTTPException(
                    status_code=500,
                    detail="uvx not found — install `uv` to enable auto-install of community components.",
                )

    defs_yaml = {
        "type": transformer_component_type,
        "attributes": attributes
    }

    print(f"[Create Transformer] About to write YAML with attributes: {attributes}", flush=True)
    print(f"[Create Transformer] upstream: {attributes.get('upstream_asset_key') or attributes.get('upstream_asset_keys')!r}", flush=True)

    with open(defs_dir / "defs.yaml", "w") as f:
        yaml.dump(defs_yaml, f, default_flow_style=False, sort_keys=False)

    print(f"[Create Transformer] Created defs.yaml with attributes: {list(attributes.keys())}", flush=True)

    # Add custom lineage edge to project model
    from ..models.project import CustomLineageEdge

    new_edge = CustomLineageEdge(
        source=request.sourceAssetKey,
        target=component_id
    )

    # Check if edge already exists
    edge_exists = any(
        e.source == new_edge.source and e.target == new_edge.target
        for e in project.custom_lineage
    )

    if not edge_exists:
        project.custom_lineage.append(new_edge)
        print(f"[Create Transformer] Added custom lineage: {request.sourceAssetKey} -> {component_id}", flush=True)

    # Add component to project's components list if not already there.
    # transformer_component_type was set correctly above based on the branch;
    # don't re-hardcode DataFrameTransformerComponent here.
    component_exists = any(
        c.component_type == transformer_component_type and c.id == component_id
        for c in project.components
    )

    if not component_exists:
        from ..models.project import ComponentInstance

        new_component = ComponentInstance(
            id=component_id,
            component_type=transformer_component_type,
            label=request.newAssetName,
            attributes={"asset_name": component_id},
            translation=None,
            post_processing=None,
            is_asset_factory=False
        )
        project.components.append(new_component)
        print(f"[Create Transformer] Added component to project", flush=True)

    # Don't update yet - we'll do one update at the end with all changes

    # Regenerate assets to get the new asset node
    from ..services.asset_introspection_service import asset_introspection_service

    print(f"[Create Transformer] Regenerating assets...", flush=True)
    asset_introspection_service.clear_cache(project.id)

    try:
        asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project, recalculate_layout=False)

        # Find the new transformer asset node
        transformer_node = None
        for node in asset_nodes:
            if node.id == component_id or node.data.get('asset_key') == component_id:
                transformer_node = node
                break

        if not transformer_node:
            print(f"[Create Transformer] Warning: Could not find transformer node '{component_id}' in regenerated assets", flush=True)
        else:
            # Update project graph with the new assets
            non_asset_nodes = [n for n in project.graph.nodes if n.node_kind != "asset"]
            project.graph.nodes = non_asset_nodes + asset_nodes

            # Merge introspected edges with custom lineage edges (same pattern as delete_component_instance)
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

            print(f"[Create Transformer] Successfully updated graph with {len(asset_nodes)} asset nodes", flush=True)

    except Exception as e:
        print(f"[Create Transformer] Warning: Failed to regenerate assets, but transformer files were created: {e}", flush=True)
        # Don't fail the request - the files were created successfully
        # The user can manually regenerate the graph later

    # Save updated project with components, graph, and custom lineage in a single update
    updated_project = project_service.update_project(
        project_id,
        ProjectUpdate(
            components=project.components,
            graph=project.graph,
            custom_lineage=project.custom_lineage
        )
    )

    print(f"[Create Transformer] Successfully created transformer asset '{component_id}'", flush=True)
    print(f"[Create Transformer] Returning project with {len(updated_project.graph.nodes)} nodes and {len(updated_project.graph.edges)} edges", flush=True)
    print(f"[Create Transformer] Node IDs: {[n.id for n in updated_project.graph.nodes if n.node_kind == 'asset']}", flush=True)
    print(f"[Create Transformer] Edge IDs: {[e.id for e in updated_project.graph.edges]}", flush=True)
    print(f"[Create Transformer] Custom lineage count: {len(updated_project.custom_lineage)}", flush=True)

    # Write custom lineage as a native defs.yaml post_processing block --
    # AFTER the graph regeneration above, not before: the writer validates
    # every target/source against project.graph.nodes (a dangling target
    # crashes loading of the ENTIRE project, confirmed directly), and the
    # component_id this edge targets has just been created in THIS same
    # request -- it isn't reflected in project.graph.nodes until the
    # regeneration above runs.
    project_service._write_post_processing_defs_yaml(updated_project or project)

    return updated_project if updated_project else project


@router.post("/{project_id}/create-join", dependencies=[Depends(local_only)])
async def create_join_asset(project_id: str, request: CreateJoinRequest):
    """Create a new asset joining two existing assets together.

    Mirrors create_transformer_asset's write/regenerate/save sequence, but
    with two upstream dependencies (left + right) instead of one. Routes to
    the warehouse-native SqlJoinComponent (in-warehouse CTAS, no data
    movement) when both sides are already warehouse-backed and share a
    connection; otherwise falls back to the community dataframe_join
    component, same as any other DataFrame consumer of a warehouse-native
    upstream would.
    """
    from ..services.project_service import project_service
    from ..models.project import ProjectUpdate, CustomLineageEdge, ComponentInstance
    from ..models.graph import GraphEdge
    import yaml

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")

    on_style_valid = bool(request.on) or (bool(request.leftOn) and bool(request.rightOn))
    if not on_style_valid or (request.on and (request.leftOn or request.rightOn)):
        raise HTTPException(status_code=400, detail="Set either `on`, or both `leftOn` and `rightOn` (not both styles).")

    component_id = request.newAssetName.replace('-', '_').replace(' ', '_').lower()
    src_dir = project_dir / "src" / project_service.get_project_root_module(project)
    defs_dir = src_dir / "defs" / component_id
    defs_dir.mkdir(parents=True, exist_ok=True)

    left_wh = _resolve_warehouse_source(src_dir, request.leftAssetKey)
    right_wh = _resolve_warehouse_source(src_dir, request.rightAssetKey)
    # Both sides warehouse-native AND either sharing a resource_key or both
    # relying on the same dbt-profile-derived connection (both None) --
    # otherwise there's no single connection a CTAS could run against.
    use_sql_join = bool(left_wh and right_wh and left_wh[1] == right_wh[1])

    if use_sql_join:
        if not request.leftColumns or not request.rightColumns:
            raise HTTPException(
                status_code=400,
                detail="leftColumns and rightColumns are required to build a warehouse-native join.",
            )
        left_table, resource_key = left_wh
        right_table, _ = right_wh
        attributes: dict = {
            "asset_name": component_id,
            "left_table": left_table,
            "right_table": right_table,
            "left_asset_keys": request.leftAssetKey,
            "right_asset_keys": request.rightAssetKey,
            "left_columns": ",".join(request.leftColumns),
            "right_columns": ",".join(request.rightColumns),
            "how": request.how,
        }
        if resource_key:
            attributes["resource_key"] = resource_key
        if request.on:
            attributes["on_columns"] = ",".join(request.on)
        if request.leftOn:
            attributes["left_on"] = ",".join(request.leftOn)
        if request.rightOn:
            attributes["right_on"] = ",".join(request.rightOn)
        if request.suffixes:
            attributes["suffixes"] = ",".join(request.suffixes)
        if request.rename:
            attributes["rename_columns"] = json.dumps(request.rename)
        if request.keepColumns:
            attributes["keep_only_columns"] = ",".join(request.keepColumns)

        join_component_type = f"{project_service.get_project_root_module(project)}.dagster_designer_components.SqlJoinComponent"
        # SqlJoinComponent is first-party, not a community template -- make
        # sure the project's copy is current (same defensive re-sync
        # _generate_definitions_with_asset_customizations already does)
        # rather than assuming whatever was copied at project-creation time
        # already has it.
        project_service._copy_component_classes_to_project(project)
        print(f"[Create Join] Using SqlJoinComponent: {left_table} {request.how} {right_table}", flush=True)
    else:
        attributes = {
            "asset_name": component_id,
            "left_asset_key": request.leftAssetKey,
            "right_asset_key": request.rightAssetKey,
            "how": request.how,
        }
        if request.on:
            attributes["on"] = request.on
        if request.leftOn:
            attributes["left_on"] = request.leftOn
        if request.rightOn:
            attributes["right_on"] = request.rightOn
        if request.suffixes:
            attributes["suffixes"] = request.suffixes
        if request.rename:
            attributes["rename"] = request.rename
        if request.keepColumns:
            attributes["keep_only_columns"] = request.keepColumns

        join_component_type = f"{project_service.get_project_root_module(project)}.components.dataframe_join.DataframeJoin"

        # dataframe_join is a community template -- install on demand the same
        # way create_transformer_asset does for dataframe_transformer.
        join_dir = src_dir / "components" / "dataframe_join"
        if not join_dir.exists():
            print(f"[Create Join] dataframe_join template not installed; auto-installing via CLI…", flush=True)
            import subprocess
            try:
                cli_result = await asyncio.to_thread(
                    subprocess.run,
                    [
                        find_uv_binary("uvx"), "--from", "dagster-community-components-cli",
                        "dagster-component", "add", "dataframe_join",
                        "--auto-install", "--manager", "uv", "--force",
                    ],
                    cwd=str(project_dir),
                    env=env_with_bundled_uv_on_path(project_subprocess_env(project_dir)),
                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300,
                )
                if cli_result.returncode != 0:
                    tail = (cli_result.stderr or cli_result.stdout or "").strip().splitlines()[-5:]
                    raise HTTPException(
                        status_code=500,
                        detail=f"Couldn't install dataframe_join (community template). CLI output: {' | '.join(tail)}",
                    )
                print(f"[Create Join] Installed dataframe_join template", flush=True)
                stub_defs = src_dir / "defs" / "dataframe_join" / "defs.yaml"
                if stub_defs.exists():
                    try:
                        import shutil as _sh
                        _sh.rmtree(stub_defs.parent)
                    except Exception as e:
                        print(f"[Create Join] Warning: couldn't remove stub defs: {e}", flush=True)
            except subprocess.TimeoutExpired:
                raise HTTPException(status_code=504, detail="Auto-install of dataframe_join timed out.")
            except FileNotFoundError:
                raise HTTPException(status_code=500, detail="uvx not found — install `uv` to enable auto-install of community components.")

    defs_yaml = {"type": join_component_type, "attributes": attributes}
    with open(defs_dir / "defs.yaml", "w") as f:
        yaml.dump(defs_yaml, f, default_flow_style=False, sort_keys=False)

    # Two upstream deps this time, not one.
    for source_key in (request.leftAssetKey, request.rightAssetKey):
        new_edge = CustomLineageEdge(source=source_key, target=component_id)
        edge_exists = any(
            e.source == new_edge.source and e.target == new_edge.target
            for e in project.custom_lineage
        )
        if not edge_exists:
            project.custom_lineage.append(new_edge)

    component_exists = any(
        c.component_type == join_component_type and c.id == component_id
        for c in project.components
    )
    if not component_exists:
        project.components.append(ComponentInstance(
            id=component_id,
            component_type=join_component_type,
            label=request.newAssetName,
            attributes={"asset_name": component_id},
            translation=None,
            post_processing=None,
            is_asset_factory=False,
        ))

    from ..services.asset_introspection_service import asset_introspection_service
    asset_introspection_service.clear_cache(project.id)

    try:
        asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project, recalculate_layout=False)

        join_node = None
        for node in asset_nodes:
            if node.id == component_id or node.data.get('asset_key') == component_id:
                join_node = node
                break

        if join_node:
            non_asset_nodes = [n for n in project.graph.nodes if n.node_kind != "asset"]
            project.graph.nodes = non_asset_nodes + asset_nodes

            edge_map = {edge.id: edge for edge in asset_edges}
            for custom_lineage in project.custom_lineage:
                edge_id = f"{custom_lineage.source}_to_{custom_lineage.target}"
                if edge_id in edge_map:
                    edge_map[edge_id].is_custom = True
                else:
                    edge_map[edge_id] = GraphEdge(id=edge_id, source=custom_lineage.source, target=custom_lineage.target, is_custom=True)
            project.graph.edges = list(edge_map.values())
        else:
            print(f"[Create Join] Warning: could not find join node '{component_id}' in regenerated assets", flush=True)
    except Exception as e:
        print(f"[Create Join] Warning: failed to regenerate assets, but join files were created: {e}", flush=True)

    updated_project = project_service.update_project(
        project_id,
        ProjectUpdate(components=project.components, graph=project.graph, custom_lineage=project.custom_lineage),
    )

    # AFTER the graph regeneration above, not before -- same reasoning as
    # create_transformer_asset: the writer validates every target/source
    # against project.graph.nodes, and this join's own asset key isn't
    # reflected there until the regeneration above runs.
    project_service._write_post_processing_defs_yaml(updated_project or project)

    return updated_project if updated_project else project


# ============================================================================
# Asset events (materialization / observation) -- powers the Activity tab
# ============================================================================


ASSET_EVENTS_QUERY = """
query AssetEvents($assetKey: AssetKeyInput!, $limit: Int!) {
  assetOrError(assetKey: $assetKey) {
    __typename
    ... on Asset {
      assetMaterializations(limit: $limit) {
        timestamp
        partition
        runId
        stepKey
        label
        description
        metadataEntries {
          __typename
          label
          description
          ... on IntMetadataEntry { intValue intRepr }
          ... on FloatMetadataEntry { floatValue }
          ... on TextMetadataEntry { text }
          ... on BoolMetadataEntry { boolValue }
          ... on UrlMetadataEntry { url }
          ... on PathMetadataEntry { path }
          ... on JsonMetadataEntry { jsonString }
          ... on MarkdownMetadataEntry { mdStr }
        }
      }
      assetObservations(limit: $limit) {
        timestamp
        partition
        runId
        stepKey
        label
        description
      }
    }
  }
}
"""


def _metadata_entries_to_dict(entries: list) -> list[dict]:
    """Flatten a Dagster GraphQL metadataEntries list into simple dicts
    with `label`, `type`, and `value` (native Python types where possible)."""
    out: list[dict] = []
    for me in (entries or []):
        tn = me.get("__typename") if isinstance(me, dict) else None
        label = me.get("label") if isinstance(me, dict) else None
        val: Any = None
        if tn == "IntMetadataEntry":
            v = me.get("intValue")
            if v is None and me.get("intRepr"):
                try: v = int(me["intRepr"])
                except Exception: v = None
            val = v
        elif tn == "FloatMetadataEntry":
            val = me.get("floatValue")
        elif tn == "TextMetadataEntry":
            val = me.get("text")
        elif tn == "BoolMetadataEntry":
            val = me.get("boolValue")
        elif tn == "UrlMetadataEntry":
            val = me.get("url")
        elif tn == "PathMetadataEntry":
            val = me.get("path")
        elif tn == "JsonMetadataEntry":
            val = me.get("jsonString")
        elif tn == "MarkdownMetadataEntry":
            val = me.get("mdStr")
        out.append({
            "label": label,
            "type": tn,
            "value": val,
            "description": me.get("description") if isinstance(me, dict) else None,
        })
    return out


class AssetEvent(BaseModel):
    ts: str                     # ISO-8601
    kind: str                   # "materialization" | "observation"
    message: str | None = None
    run_id: str | None = None
    partition: str | None = None
    step_key: str | None = None
    metadata: list[dict] = []


class AssetEventsResponse(BaseModel):
    events: list[AssetEvent]


@router.get("/{project_id}/{asset_key:path}/events", response_model=AssetEventsResponse)
async def get_asset_events(project_id: str, asset_key: str, limit: int = 200):
    """Materialization + observation history for an asset. Dispatches
    to Dagster+ (cloud) or local `dg dev` GraphQL (OSS) transparently."""
    from .projects import _run_dagster_graphql
    from datetime import datetime, timezone

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    key_path = asset_key.split("/")
    variables = {"assetKey": {"path": key_path}, "limit": max(1, min(limit, 500))}
    data = await _run_dagster_graphql(project, ASSET_EVENTS_QUERY, variables)
    if data is None:
        return AssetEventsResponse(events=[])

    node = data.get("assetOrError") or {}
    if node.get("__typename") != "Asset":
        return AssetEventsResponse(events=[])

    def _to_iso(ts_val) -> str:
        # Dagster timestamps come back as either a float epoch (Dagster+
        # convention) or a millisecond int (OSS convention). Handle both.
        if ts_val is None:
            return ""
        try:
            n = float(ts_val)
            # If it looks like ms (larger than year 2500 in seconds),
            # divide by 1000.
            if n > 1_000_000_000_000:
                n = n / 1000.0
            return datetime.fromtimestamp(n, tz=timezone.utc).isoformat()
        except Exception:
            return str(ts_val)

    events: list[AssetEvent] = []
    for m in (node.get("assetMaterializations") or []):
        events.append(AssetEvent(
            ts=_to_iso(m.get("timestamp")),
            kind="materialization",
            message=m.get("description") or m.get("label"),
            run_id=m.get("runId"),
            partition=m.get("partition"),
            step_key=m.get("stepKey"),
            metadata=_metadata_entries_to_dict(m.get("metadataEntries") or []),
        ))
    for o in (node.get("assetObservations") or []):
        events.append(AssetEvent(
            ts=_to_iso(o.get("timestamp")),
            kind="observation",
            message=o.get("description") or o.get("label"),
            run_id=o.get("runId"),
            partition=o.get("partition"),
            step_key=o.get("stepKey"),
        ))
    # Newest first for a familiar activity-log feel.
    events.sort(key=lambda e: e.ts or "", reverse=True)
    return AssetEventsResponse(events=events)


# ============================================================================
# Asset partitions -- powers the Partitions tab
# ============================================================================


ASSET_PARTITIONS_QUERY = """
query AssetPartitions($assetKey: AssetKeyInput!) {
  assetNodeOrError(assetKey: $assetKey) {
    __typename
    ... on AssetNode {
      partitionKeys
      partitionStats {
        numPartitions
        numMaterialized
        numFailed
      }
    }
  }
}
"""


ASSET_PARTITION_STATUS_QUERY = """
query AssetPartitionStatuses($assetKey: AssetKeyInput!) {
  assetNodeOrError(assetKey: $assetKey) {
    __typename
    ... on AssetNode {
      assetPartitionStatuses {
        __typename
        ... on TimePartitionStatuses {
          ranges {
            startKey
            endKey
            status
          }
        }
        ... on DefaultPartitionStatuses {
          materializedPartitions
          failedPartitions
          unmaterializedPartitions
        }
      }
    }
  }
}
"""


class AssetPartition(BaseModel):
    key: str
    status: str | None = None       # materialized | missing | failed
    last_materialization_ts: str | None = None
    run_id: str | None = None       # run that most recently materialized this partition
    step_key: str | None = None
    label: str | None = None
    description: str | None = None
    metadata: list[dict] = []       # [{label, type, value, description}]


class AssetPartitionsResponse(BaseModel):
    """Full partition list + separate counts. Frontend renders the
    health strip from `partitions` (which is capped at `limit`, newest
    first) and shows totals from `stats` -- so a 5000-partition asset
    can still show accurate "42 failed" numbers even if we only ship
    the newest 500 rows."""
    partitions: list[AssetPartition]
    total_count: int = 0
    materialized_count: int = 0
    missing_count: int = 0
    failed_count: int = 0


@router.get("/{project_id}/{asset_key:path}/partitions", response_model=AssetPartitionsResponse)
async def get_asset_partitions(project_id: str, asset_key: str, limit: int = 500):
    """List partitions with per-key status + run linkage. Two queries:
    (1) `partitionKeys` for the full set and totals, (2) recent
    `assetMaterializations` for per-partition run/timestamp enrichment.
    Works for both Dagster+ and local `dg dev`."""
    from .projects import _run_dagster_graphql
    from datetime import datetime, timezone

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    key_path = asset_key.split("/")
    variables = {"assetKey": {"path": key_path}}

    keys_data = await _run_dagster_graphql(project, ASSET_PARTITIONS_QUERY, variables)
    if keys_data is None:
        return AssetPartitionsResponse(partitions=[])
    keys_node = keys_data.get("assetNodeOrError") or {}
    partition_keys = keys_node.get("partitionKeys") or []
    if not partition_keys:
        return AssetPartitionsResponse(partitions=[])

    status_data = await _run_dagster_graphql(project, ASSET_PARTITION_STATUS_QUERY, variables)
    materialized: set[str] = set()
    failed: set[str] = set()
    if status_data is not None:
        s = (status_data.get("assetNodeOrError") or {}).get("assetPartitionStatuses") or {}
        tn = s.get("__typename")
        if tn == "DefaultPartitionStatuses":
            materialized = set(s.get("materializedPartitions") or [])
            failed = set(s.get("failedPartitions") or [])
        elif tn == "TimePartitionStatuses":
            for r in (s.get("ranges") or []):
                st = (r.get("status") or "").upper()
                start, end = r.get("startKey"), r.get("endKey")
                if start:
                    (materialized if st == "MATERIALIZED" else failed if st == "FAILED" else materialized).add(start)
                if end and end != start:
                    (materialized if st == "MATERIALIZED" else failed if st == "FAILED" else materialized).add(end)

    # Compute totals BEFORE we page down to `limit`, so hundreds-of-
    # partitions assets still get accurate stat numbers.
    total = len(partition_keys)
    matz = sum(1 for k in partition_keys if k in materialized and k not in failed)
    fld = sum(1 for k in partition_keys if k in failed)
    missing = total - matz - fld

    # Fetch recent materializations to enrich each partition with its
    # last run id + timestamp. Dagster returns materializations newest-
    # first; we keep the FIRST occurrence per partition so the "latest
    # run for this partition" wins even if the asset was rerun.
    mat_data = await _run_dagster_graphql(
        project,
        ASSET_EVENTS_QUERY,
        {"assetKey": {"path": key_path}, "limit": max(500, min(2000, limit * 4))},
    )
    per_partition_mat: dict[str, dict] = {}
    if mat_data is not None:
        node = mat_data.get("assetOrError") or {}
        if node.get("__typename") == "Asset":
            for m in (node.get("assetMaterializations") or []):
                part = m.get("partition")
                if not part or part in per_partition_mat:
                    continue
                ts_val = m.get("timestamp")
                ts_iso: str | None
                try:
                    n = float(ts_val) if ts_val is not None else None
                    if n is not None and n > 1_000_000_000_000:
                        n = n / 1000.0
                    ts_iso = datetime.fromtimestamp(n, tz=timezone.utc).isoformat() if n is not None else None
                except Exception:
                    ts_iso = None
                per_partition_mat[part] = {
                    "run_id": m.get("runId"),
                    "ts_iso": ts_iso,
                    "step_key": m.get("stepKey"),
                    "label": m.get("label"),
                    "description": m.get("description"),
                    "metadata": _metadata_entries_to_dict(m.get("metadataEntries") or []),
                }

    # Cap the visible rows -- backend still reports total_count so
    # frontend can show "500 of 3141".
    ordered = list(reversed(partition_keys))[:limit]
    partitions: list[AssetPartition] = []
    for k in ordered:
        if k in failed:
            status = "failed"
        elif k in materialized:
            status = "materialized"
        else:
            status = "missing"
        m = per_partition_mat.get(k) or {}
        partitions.append(AssetPartition(
            key=k,
            status=status,
            run_id=m.get("run_id"),
            last_materialization_ts=m.get("ts_iso"),
            step_key=m.get("step_key"),
            label=m.get("label"),
            description=m.get("description"),
            metadata=m.get("metadata") or [],
        ))
    return AssetPartitionsResponse(
        partitions=partitions,
        total_count=total,
        materialized_count=matz,
        missing_count=missing,
        failed_count=fld,
    )


# ---------------------------------------------------------------------------
# Recipes as pipeline operations (Transform editor <-> pandas_pipeline / polars_pipeline)
# ---------------------------------------------------------------------------

class PipelineOpsPreviewRequest(BaseModel):
    # Either an upstream asset to apply `operations` to, or one step of a pipeline component (its input is built
    # the way a run builds it: its own file/URL source, an upstream asset, or the earlier steps it reads).
    upstreamAssetKey: Optional[str] = None
    componentId: Optional[str] = None
    stepIndex: Optional[int] = None
    engine: str = "pandas"
    operations: list[dict] = []
    sampleLimit: int = 500


class CreatePipelineRequest(BaseModel):
    sourceAssetKey: str
    newAssetName: str
    operations: list[dict]
    # 'warehouse' when the editor wrote SQL ops for a warehouse upstream (see GET warehouse-target); else polars.
    engine: str | None = None
    # Only write it and put its box on the map; the caller has the project read again afterwards.
    check_later: bool = False


class UpdatePipelineRecipeRequest(BaseModel):
    operations: list[dict]
    stepIndex: Optional[int] = None


_LIBRARY_OPS_PROBE = r"""
import glob, importlib, importlib.util, json, os, sys
engine, root = sys.argv[1], sys.argv[2]
try:
    m = importlib.import_module(f"dagster_community_components.assets.transforms.{engine}_pipeline.component")
except Exception:
    hits = glob.glob(os.path.join(root, "src", "**", f"{engine}_pipeline", "component.py"), recursive=True)
    if not hits:
        print("null"); sys.exit(0)
    spec = importlib.util.spec_from_file_location("_probe_component", hits[0])
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
ops = getattr(m, "_VALID_OPS", None)
print(json.dumps(sorted(ops) if ops else None))
"""


def _ops_written_in(python: Path, engine: str) -> list[str] | None:
    """The ops of the installed library, read from its file: importing it to ask takes seconds on every save. None when the library
    isn't a plain install or its list isn't a plain one; then it is asked."""
    import ast
    venv = python.parent.parent
    for lib in (venv / "Lib" / "site-packages", *venv.glob("lib/python*/site-packages")):
        file = lib / "dagster_community_components" / "assets" / "transforms" / f"{engine}_pipeline" / "component.py"
        if not file.is_file():
            continue
        text = file.read_text(encoding="utf-8")
        at = text.find("\n_VALID_OPS = {")
        if at < 0 or text.count("_VALID_OPS =") != 1 or "_VALID_OPS |=" in text or "_VALID_OPS.update" in text:
            return None
        try:
            return sorted(ast.literal_eval(text[text.index("{", at):text.index("}", at) + 1]))
        except (ValueError, SyntaxError):
            return None
    return None


class OpsNotInLibrary(Exception):
    def __init__(self, missing: list[str], engine: str):
        self.missing, self.engine = missing, engine
        names = ", ".join(f"`{m}`" for m in missing)
        super().__init__(
            f"This project's copy of Eric's component library has no {names} op in {engine}_pipeline yet. "
            "Upgrade the component library for this project, then save again."
        )


def _check_ops_in_library(project, engine: str, operations: list) -> None:
    """Raise OpsNotInLibrary if the project's installed {engine}_pipeline doesn't know an op being saved, so a save
    can't leave a project that fails to load. Can't tell (probe failed, no op list) -> don't block."""
    names = sorted({str(o.get("op", "")).lower() for o in operations if isinstance(o, dict) and o.get("op")})
    if not names:
        return
    project_dir = project_service._get_project_dir(project)
    try:
        python = Path(project_service._get_project_python_path(project))
        known = _ops_written_in(python, engine)
        if known is None:
            out = subprocess.run(
                [str(python), "-c", _LIBRARY_OPS_PROBE, engine, str(project_dir)],
                cwd=str(project_dir), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
            )
            known = json.loads(out.stdout.strip().splitlines()[-1]) if out.stdout.strip() else None
    except Exception as e:  # noqa: BLE001
        print(f"[pipeline] library op check skipped: {e}")
        return
    if not known:
        return
    missing = [n for n in names if n not in set(known)]
    if missing:
        raise OpsNotInLibrary(missing, engine)


def _pipeline_defs_yaml(project, component_id: str) -> Path:
    from ..services.pipeline_recipe_service import find_defs_yaml

    project_dir = project_service._get_project_dir(project)
    path = find_defs_yaml(project_dir, component_id)
    if path is None:
        raise HTTPException(status_code=404, detail=f"No component '{component_id}' in this project.")
    return path


def preview_env(project_dir: Path) -> dict[str, str]:
    """What a preview runs with: the project's `.env` the way `dg` applies it, since a step may read `${FOLDER}/orders.csv`."""
    from ..services.warehouse_recipe_service import read_env_file

    env = project_subprocess_env(project_dir, fast_load=True)
    return {**read_env_file(project_dir), **env}


async def _run_warehouse_preview(project, attrs: dict, source: dict, dialect: str, operations: list[dict],
                                 sample_limit: int, before: list[dict] | None = None, step: str = "_default") -> dict:
    """warehouse_pipeline ops compiled by the library and run (SELECT ... LIMIT) in the warehouse, in the project's
    Python, with the project's .env applied the way `dg` applies it. Writes nothing."""
    from ..services.warehouse_recipe_service import connection_url

    project_dir = project_service._get_project_dir(project)
    env = preview_env(project_dir)
    payload = json.dumps({
        "url": connection_url(project_dir, attrs), "dialect": dialect, "source": source,
        "operations": operations, "sample_limit": max(1, min(sample_limit, 5000)),
        "before": before or [], "step": step, "resource_key": attrs.get("resource_key"), "project_dir": str(project_dir),
    }, default=str)
    try:
        result = await asyncio.to_thread(
            subprocess.run,
            [str(project_service._get_project_python_path(project)), "-m", "scripts.preview_warehouse_ops"],
            input=payload, cwd=Path.cwd(), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=90,
            **isolated_console_kwargs(),
        )
    except subprocess.TimeoutExpired:
        return {"success": False, "error": "The warehouse took longer than 90 seconds to answer."}
    try:
        last = (result.stdout or "").strip().splitlines()[-1:] or [""]
        out = json.loads(last[0] or "{}")
    except json.JSONDecodeError:
        return {"success": False, "error": f"Couldn't preview the steps: {(result.stderr or result.stdout or '')[-400:]}"}
    if not out.get("success"):
        return {"success": False, "error": out.get("error") or "Couldn't preview the steps.", "failed_step": out.get("failed_step")}
    return out


@router.get("/{project_id}/warehouse-target")
async def get_warehouse_target(project_id: str, asset_key: str):
    """Whether an upstream asset lives in a warehouse, and if so the table, SQL dialect and connection a new
    warehouse_pipeline on it would use. `warehouse` with a `reason` means the editor keeps the SqlTransformer path."""
    from ..services.warehouse_recipe_service import resolve_warehouse_target

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    src_dir = project_dir / "src" / project_service.get_project_root_module(project)
    t = resolve_warehouse_target(project_dir, src_dir, asset_key, project.components)
    # Never send a derived URL (it can hold a password) to the browser.
    return {
        "warehouse": bool(t.get("warehouse")),
        "table": t.get("table"),
        "dialect": t.get("dialect"),
        "database_url_env_var": t.get("database_url_env_var"),
        "supported": bool(t.get("warehouse")) and not t.get("reason") and bool(t.get("dialect")),
        "reason": t.get("reason"),
    }


async def _run_pipeline_ops_script(project, payload: dict) -> dict:
    project_dir = project_service._get_project_dir(project)
    env = preview_env(project_dir)
    try:
        result = await asyncio.to_thread(
            subprocess.run,
            [str(project_service._get_project_python_path(project)), "-m", "scripts.preview_pipeline_ops"],
            input=json.dumps(payload, default=str), cwd=Path.cwd(), env=env,
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, **isolated_console_kwargs(),
        )
    except subprocess.TimeoutExpired:
        return {"success": False, "error": "Previewing the steps took longer than 60 seconds."}
    try:
        last = (result.stdout or "").strip().splitlines()[-1:] or [""]
        out = json.loads(last[0] or "{}")
    except json.JSONDecodeError:
        return {"success": False, "error": f"Couldn't preview the steps: {(result.stderr or result.stdout or '')[-400:]}"}
    if not out.get("success"):
        return {"success": False, "error": out.get("error") or "Couldn't preview the steps.", "failed_step": out.get("failed_step")}
    return out


def _reads_its_own_file(project, asset_key: str) -> Optional[tuple[str, list]]:
    """(component id, its operations) when this asset has never run and comes from a one-step pipeline that starts from a
    file or a URL."""
    import yaml as _yaml
    from ..services.pipeline_recipe_service import describe_steps, engine_for_type, pipeline_steps

    if (project_service._get_project_dir(project) / ".designer_dagster_home" / "storage").joinpath(*asset_key.split("/")).exists():
        return None
    for comp in project.components:
        if (comp.attributes or {}).get("asset_name") != asset_key or not engine_for_type(comp.component_type):
            continue
        try:
            parsed = _yaml.safe_load(_pipeline_defs_yaml(project, comp.id).read_text(encoding="utf-8")) or {}
            engine = engine_for_type(parsed.get("type"))
            _, steps = pipeline_steps(parsed.get("attributes") or {})
            if engine and len(steps) == 1 and (steps[0].get("source") or {}).get("kind") in ("file", "url") and describe_steps(engine, steps)[0]["editable"]:
                return comp.id, steps[0].get("operations") or []
        except (HTTPException, OSError, ValueError, _yaml.YAMLError):
            pass
    return None


async def _preview_pipeline_step(project_id: str, project, request: PipelineOpsPreviewRequest):
    """One step of a pipeline component, previewed the way a run computes it: the earlier steps it reads run in
    full, then its own source is loaded and `operations` applied."""
    import yaml as _yaml
    from ..services.pipeline_recipe_service import describe_steps, engine_for_type, pipeline_steps, steps_needed

    path = _pipeline_defs_yaml(project, request.componentId)
    parsed = _yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    engine = engine_for_type(parsed.get("type"))
    if engine is None:
        return {"success": False, "error": f"{request.componentId} isn't a pandas or polars pipeline."}
    _, steps = pipeline_steps(parsed.get("attributes") or {})
    index = request.stepIndex if request.stepIndex is not None else len(steps) - 1
    if not 0 <= index < len(steps):
        return {"success": False, "error": f"{request.componentId} has no step {index + 1}."}
    described = describe_steps(engine, steps)[index]
    if not described["editable"]:
        return {"success": False, "error": described["reason"]}
    run = steps_needed([*steps[:index], {**steps[index], "operations": request.operations}], index)
    sample_limit = max(1, min(request.sampleLimit, 5000))
    upstreams: dict[str, dict] = {}
    sources = [steps[i].get("source") or {} for i in [*run, index]]
    keys = list(dict.fromkeys(s["upstream_asset_key"] for s in sources if s.get("kind", "upstream") in ("upstream", "upstream_asset") and s.get("upstream_asset_key")))
    # Each is a process of its own that takes seconds: a few at a time, so five inputs don't take five times as long.
    at_once = asyncio.Semaphore(3)

    async def rows_of(key: str):
        async with at_once:
            return await preview_asset_data(project_id, key, sample_limit=sample_limit)

    its_own_file = {k: _reads_its_own_file(project, k) for k in keys}
    to_run = [k for k in keys if not its_own_file[k]]
    made = dict(zip(to_run, await asyncio.gather(*(rows_of(k) for k in to_run))))
    for key in keys:
        if key in made:
            up = made[key]
            if not up.success:
                return up
            upstreams[key] = {"rows": up.data or [], "columns": up.columns or [], "dtypes": up.dtypes or {}}
            continue
        # Not run yet, and it only reads a file: show that file's rows now instead of asking for a run first.
        component_id, operations = its_own_file[key]
        first = await _preview_pipeline_step(project_id, project, PipelineOpsPreviewRequest(
            componentId=component_id, engine=engine, operations=operations, sampleLimit=sample_limit))
        if not first.get("success"):
            return first
        upstreams[key] = {"rows": first.get("data") or [], "columns": first.get("columns") or [], "dtypes": first.get("dtypes") or {}}
    return await _run_pipeline_ops_script(project, {
        "engine": engine,
        "operations": request.operations,
        "sample_limit": request.sampleLimit,
        "project_dir": str(project_service._get_project_dir(project)),
        "pipeline": {"steps": steps, "target": index, "run": run, "upstreams": upstreams, "source_row_cap": 5000,
                     **{k: (parsed.get("attributes") or {}).get(k) for k in ("parameters", "variables")}},
    })


@router.post("/{project_id}/pipeline-preview")
async def preview_pipeline_operations(project_id: str, request: PipelineOpsPreviewRequest):
    """Preview pipeline ops, run by the library component's own code in the project's Python: on an upstream asset
    (`upstreamAssetKey`), or on one step of a pipeline component (`componentId` + `stepIndex`), whose input can be its
    own file or URL, an upstream asset, or earlier steps. The Transform editor uses it for a pipeline component's
    existing steps (its own new steps it previews in the browser, on top of this). A warehouse_pipeline's ops run in
    its warehouse instead."""
    await project_service.wait_until_installed(project_id)
    if request.engine == "warehouse":
        import yaml as _yaml
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        if not request.componentId:
            raise HTTPException(status_code=400, detail="componentId is required to preview warehouse steps.")
        path = _pipeline_defs_yaml(project, request.componentId)
        parsed = _yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        from ..services.pipeline_recipe_service import pipeline_steps, read_recipe, step_id, steps_needed
        try:
            info = read_recipe(parsed, request.stepIndex)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not info.get("upstream_table") and info["editable"]:
            index, steps = info["step_index"], pipeline_steps(parsed["attributes"])[1]
            if not info["steps"][index]["editable"]:
                return {"success": False, "error": info["reason"]}
            steps = [{"id": step_id(s, i), "source": s.get("source"), "operations": request.operations if i == index else s.get("operations") or []}
                     for i, s in enumerate(steps)]
            return await _run_warehouse_preview(project, parsed["attributes"], steps[index]["source"], info.get("dialect") or "", request.operations,
                                                request.sampleLimit, [steps[i] for i in steps_needed(steps, index)], steps[index]["id"])
        if not info.get("upstream_table"):
            return {"success": False, "error": info.get("reason") or "This warehouse pipeline has no table to preview."}
        return await _run_warehouse_preview(project, parsed.get("attributes") or {}, {"upstream_table": info["upstream_table"]},
                                            info.get("dialect") or "", request.operations, request.sampleLimit)

    if request.componentId:
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")
        return await _preview_pipeline_step(project_id, project, request)
    if not request.upstreamAssetKey:
        raise HTTPException(status_code=400, detail="Give an upstream asset or a pipeline component to preview.")
    upstream = await preview_asset_data(project_id, request.upstreamAssetKey, sample_limit=max(1, min(request.sampleLimit, 5000)))
    if not upstream.success or not request.operations:
        return upstream
    project = project_service.get_project(project_id)
    return await _run_pipeline_ops_script(project, {
        "engine": "polars" if request.engine == "polars" else "pandas",
        "rows": upstream.data or [],
        "columns": upstream.columns or [],
        "dtypes": upstream.dtypes or {},
        "operations": request.operations,
        "sample_limit": request.sampleLimit,
    })


@router.get("/{project_id}/map-ideas")
async def get_map_ideas(project_id: str):
    """What could be simpler in this project, from its files and its last runs. Changes nothing."""
    import yaml as _yaml
    from ..services.map_ideas import SLOW_QUERY, ideas, slowest
    from ..services.pipeline_recipe_service import engine_for_type
    from .projects import _run_dagster_graphql

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    pipelines: dict[str, dict] = {}
    for comp in project.components:
        if engine_for_type(comp.component_type) in ("pandas", "polars"):
            try:
                attrs = (_yaml.safe_load(_pipeline_defs_yaml(project, comp.id).read_text(encoding="utf-8")) or {}).get("attributes")
            except Exception:  # one that can't be read has nothing to say
                continue
            if isinstance(attrs, dict):
                pipelines[comp.id] = attrs
    key_of = {n.id: str((n.data or {}).get("asset_key") or n.id) for n in project.graph.nodes}
    read = {key_of.get(e.source, e.source) for e in project.graph.edges}
    try:
        slow = slowest(await asyncio.wait_for(_run_dagster_graphql(project, SLOW_QUERY, {}), 8))
    except Exception:  # its runs are only there while Dagster is
        slow = None
    return {"ideas": await asyncio.to_thread(ideas, pipelines, read) + ([slow] if slow else [])}


@router.delete("/{project_id}/pipeline-recipe/{component_id}/steps/{step}", dependencies=[Depends(local_only)])
async def remove_unused_step(project_id: str, component_id: str, step: str):
    """Take out one step whose rows nothing uses. The rest of the file stays as it was written."""
    import yaml as _yaml
    from ..models.project import ProjectUpdate
    from ..services.asset_introspection_service import asset_introspection_service
    from ..services.map_ideas import text_without_step

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    path = _pipeline_defs_yaml(project, component_id)
    try:
        text = text_without_step(path.read_text(encoding="utf-8"), step)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    path.write_text(text, encoding="utf-8")
    for comp in project.components:
        if comp.id == component_id:
            comp.attributes = (_yaml.safe_load(text) or {}).get("attributes") or {}
    for key in [k for k in _PREVIEW_CACHE if k[0] == project_id]:
        _PREVIEW_CACHE.pop(key, None)
    asset_introspection_service.clear_cache(project.id)
    return project_service.update_project(project_id, ProjectUpdate(components=project.components)) or project


@router.get("/{project_id}/pipeline-recipe/{component_id}")
async def get_pipeline_recipe(project_id: str, component_id: str, step: Optional[int] = None):
    """A pandas_pipeline / polars_pipeline / warehouse_pipeline component's steps, for the Transform editor's "Edit steps": every step
    (for the step picker, with whether it can be edited) and the ops of one (`step`, by default the last editable)."""
    import yaml as _yaml
    from ..services.pipeline_recipe_service import read_recipe

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    path = _pipeline_defs_yaml(project, component_id)
    try:
        parsed = _yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Couldn't read {path.name}: {e}")
    try:
        return {"component_id": component_id, **read_recipe(parsed, step)}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class StepConnection(BaseModel):
    stepIndex: int
    connection: str


@router.put("/{project_id}/pipeline-recipe/{component_id}/connection", dependencies=[Depends(local_only)])
async def update_step_connection(project_id: str, component_id: str, request: StepConnection):
    """Have one step read its rows through another of the project's connections. Nothing else in the file changes."""
    from ..models.project import ProjectUpdate
    from ..services.asset_introspection_service import asset_introspection_service
    from ..services.pipeline_recipe_service import connection_text, use_connection
    from ..services.warehouse_recipe_service import dialect_of_connection

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    connection = request.connection.strip()
    if not any((c.attributes or {}).get("resource_key") == connection and "Resource" in c.component_type for c in project.components):
        raise HTTPException(status_code=404, detail=f"This project has no connection named {connection}.")
    path = _pipeline_defs_yaml(project, component_id)
    kind = next(c.component_type for c in project.components if (c.attributes or {}).get("resource_key") == connection and "Resource" in c.component_type)
    dialect = dialect_of_connection(kind)
    try:
        text = connection_text(path.read_text(encoding="utf-8"), connection, request.stepIndex, dialect)
        for comp in project.components:
            if comp.id == component_id:
                comp.attributes = use_connection({"type": comp.component_type, "attributes": comp.attributes or {}}, connection, request.stepIndex, dialect)["attributes"]
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    path.write_text(text, encoding="utf-8")
    for key in [k for k in _PREVIEW_CACHE if k[0] == project_id]:
        _PREVIEW_CACHE.pop(key, None)
    asset_introspection_service.clear_cache(project.id)
    return project_service.update_project(project_id, ProjectUpdate(components=project.components)) or project


@router.put("/{project_id}/pipeline-recipe/{component_id}", dependencies=[Depends(local_only)])
async def update_pipeline_recipe(project_id: str, component_id: str, request: UpdatePipelineRecipeRequest):
    """Save edited steps into the component's own defs.yaml, in place: same type, same shape, every other attribute
    kept. The project's copy of the component's attributes follows, so a later save doesn't write the old steps back."""
    import yaml as _yaml
    from ..models.project import ProjectUpdate
    from ..services.pipeline_recipe_service import recipe_text, write_recipe, engine_for_type
    from ..services.asset_introspection_service import asset_introspection_service

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    path = _pipeline_defs_yaml(project, component_id)
    original = path.read_text(encoding="utf-8")
    parsed = _yaml.safe_load(original) or {}
    try:
        await asyncio.to_thread(_check_ops_in_library, project, engine_for_type(parsed.get("type")) or "pandas",
                                request.operations)
    except OpsNotInLibrary as e:
        raise HTTPException(status_code=409, detail={"code": "ops_not_in_library", "missing": e.missing, "message": str(e)})
    try:
        updated = write_recipe(parsed, request.operations, request.stepIndex)
        text = recipe_text(original, request.operations, request.stepIndex)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    path.write_text(text, encoding="utf-8")

    for comp in project.components:
        if comp.id == component_id:
            # Swap only the operations in the project's own copy: it can hold fields defs.yaml doesn't (e.g. the
            # description), and those must survive the regeneration below.
            try:
                comp.attributes = write_recipe({"type": comp.component_type, "attributes": comp.attributes or {}},
                                               request.operations, request.stepIndex)["attributes"]
            except ValueError:
                comp.attributes = {**(comp.attributes or {}), **(updated.get("attributes") or {})}
            break
    for key in list(_PREVIEW_CACHE):
        if key[0] == project_id:
            _PREVIEW_CACHE.pop(key, None)
    asset_introspection_service.clear_cache(project.id)
    updated_project = project_service.update_project(project_id, ProjectUpdate(components=project.components))
    return updated_project or project


def _put_on_the_map(project, name: str, component_type: str, attributes: dict, reads: str) -> None:
    """The new step's box and line, before the project has been read again (which loads all of it). Reading it replaces them."""
    from ..models.graph import GraphEdge, GraphNode
    source = next((n.id for n in project.graph.nodes if n.node_kind == "asset" and ((n.data or {}).get("asset_key") or n.id) == reads), None)
    project.graph.nodes.append(GraphNode(id=name, type="asset", node_kind="asset", position={"x": 0, "y": 0}, data={
        "label": name, "asset_key": name, "name": name, "provisional": True, "description": attributes.get("description") or "",
        "group_name": attributes.get("group_name") or "default", "owners": [], "kinds": [], "tags": [], "checks": [], "deps": [reads],
        "is_executable": True, "component_id": name, "component_type": component_type, "component_attributes": attributes,
    }))
    if source:
        project.graph.edges.append(GraphEdge(id=f"{source}_to_{name}", source=source, target=name))


@router.post("/{project_id}/create-pipeline", dependencies=[Depends(local_only)])
async def create_pipeline_asset(project_id: str, request: CreatePipelineRequest):
    """Save a recipe as a new asset from Eric's component library.

    * A DataFrame upstream: a polars_pipeline with `upstream_asset_key` + `operations`.
    * A warehouse upstream (dbt model, SqlTransformer / SqlJoin output, another warehouse_pipeline): a
      warehouse_pipeline with the upstream's table as `source`, the upstream asset in `deps`, the SQL `operations`
      (the editor writes them for the dialect GET warehouse-target reported) and `database_url_env_var`.
    Its packages are installed the way every library component's are (plus the warehouse's SQLAlchemy driver)."""
    import yaml as _yaml
    from ..models.project import ProjectUpdate, ComponentInstance
    from ..services.pipeline_recipe_service import (
        POLARS_PIPELINE_TYPE, WAREHOUSE_PIPELINE_TYPE, new_polars_pipeline_attributes,
        new_warehouse_pipeline_attributes, find_defs_yaml,
    )
    from ..services.warehouse_recipe_service import (
        DRIVER_PACKAGES, output_table_for, resolve_warehouse_target, save_target_connection,
    )
    from ..services.component_dependencies import (
        ensure_package_provides, ensure_dependencies, missing_requirements, install_requirements,
    )
    from ..services.asset_introspection_service import asset_introspection_service

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail="Project directory not found")
    component_id = request.newAssetName.strip().replace('-', '_').replace(' ', '_').lower()
    if not component_id:
        raise HTTPException(status_code=400, detail="Give the new asset a name.")
    if find_defs_yaml(project_dir, component_id) is not None or any(c.id == component_id for c in project.components):
        raise HTTPException(status_code=409, detail=f"There's already a component named '{component_id}'. Pick another name.")
    src_dir = project_dir / "src" / project_service.get_project_root_module(project)

    target = resolve_warehouse_target(project_dir, src_dir, request.sourceAssetKey, project.components)
    warehouse = bool(target.get("warehouse"))
    if warehouse and (target.get("reason") or not target.get("dialect")):
        raise HTTPException(status_code=409, detail=(
            f"{request.sourceAssetKey} lives in a warehouse, but its steps can't be saved as a warehouse_pipeline: "
            f"{target.get('reason') or 'unknown SQL dialect.'}"))
    if warehouse and request.engine != "warehouse":
        raise HTTPException(status_code=400, detail=(
            f"{request.sourceAssetKey} lives in a warehouse, so its steps must be SQL. Reopen the editor and save again."))
    if not warehouse and request.engine == "warehouse":
        raise HTTPException(status_code=400, detail=f"{request.sourceAssetKey} doesn't live in a warehouse Designer can name.")
    library_id = "warehouse_pipeline" if warehouse else "polars_pipeline"

    install_mode = getattr(project, "component_install_mode", None) or "as_package"
    provided = await asyncio.to_thread(ensure_package_provides, project_dir, library_id, install_mode=install_mode)
    if provided.get("blocked") or provided.get("failed"):
        raise HTTPException(status_code=409, detail=provided.get("blocked") or f"Couldn't install {library_id}: {provided['failed']}")
    deps = await asyncio.to_thread(ensure_dependencies, project_dir, {library_id})
    if deps.get("failed"):
        raise HTTPException(status_code=500, detail=f"Couldn't install {library_id}'s packages: {deps['failed']}")
    try:
        await asyncio.to_thread(_check_ops_in_library, project, "warehouse" if warehouse else "polars", request.operations)
    except OpsNotInLibrary as e:
        raise HTTPException(status_code=409, detail={"code": "ops_not_in_library", "missing": e.missing, "message": str(e)})
    if warehouse:
        # The SQLAlchemy driver for the warehouse. Best effort: the upstream already running usually means it's there.
        drivers = await asyncio.to_thread(missing_requirements, project_dir, DRIVER_PACKAGES.get(target["dialect"], []))
        if drivers:
            ok, msg = await asyncio.to_thread(install_requirements, project_dir, drivers)
            if not ok:
                print(f"[Create Pipeline] Warning: couldn't install {drivers}: {msg}", flush=True)

    # Same group as the upstream, so the new asset lands next to it.
    group_name = None
    upstream_yaml = find_defs_yaml(project_dir, request.sourceAssetKey.split("/")[-1])
    if upstream_yaml is not None:
        try:
            group_name = ((_yaml.safe_load(upstream_yaml.read_text(encoding="utf-8")) or {}).get("attributes") or {}).get("group_name")
        except Exception:
            group_name = None
    if warehouse:
        component_type = WAREHOUSE_PIPELINE_TYPE
        attributes = new_warehouse_pipeline_attributes(
            component_id, request.sourceAssetKey, target["table"], target["dialect"], request.operations,
            save_target_connection(project_dir, target), output_table_for(target["table"], component_id), group_name,
        )
    else:
        component_type = POLARS_PIPELINE_TYPE
        attributes = new_polars_pipeline_attributes(component_id, request.sourceAssetKey, request.operations, group_name)

    defs_dir = src_dir / "defs" / component_id
    defs_dir.mkdir(parents=True, exist_ok=True)
    (defs_dir / "defs.yaml").write_text(
        _yaml.safe_dump({"type": component_type, "attributes": attributes}, sort_keys=False, allow_unicode=True, width=120),
        encoding="utf-8",
    )
    project.components.append(ComponentInstance(
        id=component_id, component_type=component_type, label=request.newAssetName.strip(),
        attributes=attributes, translation=None, post_processing=None, is_asset_factory=False,
    ))

    asset_introspection_service.clear_cache(project.id)
    try:
        asset_nodes, asset_edges = [], []
        if not request.check_later:
            asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project, recalculate_layout=False)
        if request.check_later:
            _put_on_the_map(project, component_id, component_type, attributes, request.sourceAssetKey)
        elif any(n.id == component_id or n.data.get('asset_key') == component_id for n in asset_nodes):
            project.graph.nodes = [n for n in project.graph.nodes if n.node_kind != "asset"] + asset_nodes
            project.graph.edges = list({e.id: e for e in asset_edges}.values())
        else:
            print(f"[Create Pipeline] Warning: '{component_id}' not among the regenerated assets", flush=True)
    except Exception as e:  # noqa: BLE001
        print(f"[Create Pipeline] Warning: couldn't regenerate assets (the files were written): {e}", flush=True)

    updated_project = project_service.update_project(project_id, ProjectUpdate(components=project.components, graph=project.graph))
    return updated_project or project
