"""Lightweight ingestion event log.

Every materialize + successful preview appends a JSON-line to
`<project>/data/ingestion_events.jsonl`. Cheap to write, cheap to read
(one file per project, capped by rotation in the reader), and doesn't
introduce a new DB dependency. The frontend computes KPIs and trend
charts client-side from the returned events.

Event shape (one line per event):
    {
        "ts":         "2026-07-10T14:22:31.123456+00:00",  # ISO-8601 UTC
        "type":       "materialize" | "preview",
        "asset_key":  "seeds/raw_customers",
        "component":  "raw_customers_ingest",              # instance id
        "rows":       12345,                                # optional
        "bytes":      987654,                               # optional, best-effort
        "duration_ms": 4210,                                # optional
        "status":     "success" | "failure" | "running",
        "run_id":     "a1b2c3d4-...",                       # optional -- see below
        "metadata":   [{"label": "cost_usd", "value": 0.0012, "type": "FloatMetadataValue"}, ...],  # optional
    }

`run_id` lets the Ingestions tab's "Recent runs" list open the real run
detail view (RunsPanel's RunDetailPage) instead of being a dead end --
previously only Dagster+ (cloud) events carried one; local materializes
now get it too, pulled from the same fetch_materializations() call
extract_run_metadata.py already makes for metadata (event_log_entry.run_id
is always present on a real materialization event, no extra query needed).

`metadata` is real Dagster metadata pulled from the local instance right
after a materialize (see extract_run_metadata.py + the DAGSTER_HOME
pinning in projects.py's materialize_assets) -- this is the same shape
the frontend's IngestionEvent.metadata already expects (previously
populated for Dagster+ cloud projects only; local projects had no
capture path for it at all until this field was added here).
"""
from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable


# Cap so a chatty project can't run us out of memory when the frontend
# fetches history — 5000 events is ~1MB and covers weeks of activity.
_MAX_EVENTS_PER_PROJECT = 5000


def _log_path(project_dir: Path) -> Path:
    p = project_dir / "data"
    p.mkdir(parents=True, exist_ok=True)
    return p / "ingestion_events.jsonl"


def record_event(
    project_dir: Path,
    *,
    event_type: str,
    asset_key: str,
    component: str | None = None,
    rows: int | None = None,
    bytes_ingested: int | None = None,
    duration_ms: int | None = None,
    status: str = "success",
    run_id: str | None = None,
    metadata: list[dict[str, Any]] | None = None,
    settings: str | None = None,
) -> None:
    """Append a single event. Non-fatal on any error — the primary flow
    (materialize / preview) must never fail because logging can't."""
    try:
        path = _log_path(project_dir)
        event: dict[str, Any] = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "type": event_type,
            "asset_key": asset_key,
            "status": status,
        }
        if component is not None:
            event["component"] = component
        if rows is not None:
            event["rows"] = rows
        if bytes_ingested is not None:
            event["bytes"] = bytes_ingested
        if duration_ms is not None:
            event["duration_ms"] = duration_ms
        if run_id is not None:
            event["run_id"] = run_id
        if metadata:
            event["metadata"] = metadata
        if settings:
            event["settings"] = settings  # see step_settings.fingerprint
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(event) + "\n")
    except Exception as e:
        # Deliberately swallow — logging must never break the caller.
        print(f"[ingestion_history] Failed to record event: {e}", flush=True)


# Dagster's own name for it first. Many of the library's steps use one of the others, and only that.
_ROW_COUNTS = ("dagster/row_count", "row_count", "num_rows")


def row_count_from_metadata(metadata: list[dict[str, Any]] | None) -> int | None:
    """How many rows a run says it made. `metadata`: a list of {label, type, value}, as extract_run_metadata.py and
    dagster_plus_client.normalize_metadata_entries give it."""
    found = {e.get("label"): e["value"] for e in metadata or [] if isinstance(e.get("value"), (int, float)) and not isinstance(e.get("value"), bool)}
    return next((int(found[name]) for name in _ROW_COUNTS if name in found), None)


def read_events(project_dir: Path, limit: int = 1000) -> list[dict[str, Any]]:
    """Read the last N events for a project. Malformed lines are silently
    dropped so a truncated write doesn't take down the endpoint."""
    path = _log_path(project_dir)
    if not path.exists():
        return []
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except Exception:
        return []
    # Keep only the tail. If we're above the cap, also rewrite the file
    # to trim it so it doesn't grow unbounded across sessions.
    if len(lines) > _MAX_EVENTS_PER_PROJECT:
        try:
            with open(path, "w", encoding="utf-8") as f:
                f.writelines(lines[-_MAX_EVENTS_PER_PROJECT:])
        except Exception:
            pass
        lines = lines[-_MAX_EVENTS_PER_PROJECT:]

    lines = lines[-limit:]
    out: list[dict[str, Any]] = []
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except Exception:
            continue
        if isinstance(event, dict) and event.get("rows") is None and event.get("metadata"):
            event["rows"] = row_count_from_metadata(event["metadata"])
        # Runs of a step with the ones before it used to be filed under "+step".
        if isinstance(event, dict) and isinstance(event.get("asset_key"), str):
            event["asset_key"] = event["asset_key"].lstrip("+")
        out.append(event)
    return out


class MaterializeTimer:
    """Context manager that measures wall-clock duration and records an
    ingestion event when it exits. Failures record status='failure' with
    the exception message in the outer flow if the caller cares."""

    def __init__(self, project_dir: Path, asset_key: str, component: str | None = None):
        self.project_dir = project_dir
        self.asset_key = asset_key
        self.component = component
        self._start = 0.0
        self.status = "success"
        self.rows: int | None = None
        self.bytes: int | None = None

    def __enter__(self) -> "MaterializeTimer":
        self._start = time.time()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        duration_ms = int((time.time() - self._start) * 1000)
        if exc_type is not None:
            self.status = "failure"
        record_event(
            self.project_dir,
            event_type="materialize",
            asset_key=self.asset_key,
            component=self.component,
            rows=self.rows,
            bytes_ingested=self.bytes,
            duration_ms=duration_ms,
            status=self.status,
        )


def iter_kpis(events: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Helper used mostly by tests — the real UI computes these client-side."""
    materializes = [e for e in events if e.get("type") == "materialize"]
    successes = [e for e in materializes if e.get("status") == "success"]
    total_rows = sum(e.get("rows") or 0 for e in successes)
    total_bytes = sum(e.get("bytes") or 0 for e in successes)
    return {
        "materialize_count": len(materializes),
        "success_count": len(successes),
        "failure_count": len(materializes) - len(successes),
        "total_rows_ingested": total_rows,
        "total_bytes_ingested": total_bytes,
    }
