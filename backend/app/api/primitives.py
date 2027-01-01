"""API endpoints for managing Dagster primitives."""

import asyncio
import os
import subprocess
import json
import time
import yaml
from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException
from typing import Dict, Tuple, Any, List

from app.services.primitives_service import PrimitivesService, PrimitiveCategory
from app.core.uv_binary import venv_bin_path
from app.core.config import settings
from app.services import late_rules
from app.services.local_only import local_only

router = APIRouter(prefix="/primitives", tags=["primitives"])
primitives_service = PrimitivesService(str(settings.projects_dir))

# Directory names never worth descending into while scanning a project for
# defs.yaml files -- a real project's .venv alone commonly holds tens of
# thousands of files. `Path.rglob` has no way to skip a subtree once it
# decides to enter it (a plain `if part not in skip_parts` filter on the
# yielded results, used elsewhere in this codebase, still pays the full
# walk cost even though it discards most of what it finds) -- `os.walk`'s
# `dirs[:] = ...` prune, done here, actually stops the walk from
# descending into these directories in the first place.
_DEFS_SCAN_SKIP_DIRS = {'.venv', 'venv', 'node_modules', '.git', '__pycache__'}


def _iter_defs_yaml_files(project_dir: Path):
    """Yields every defs.yaml under project_dir, without descending into
    .venv/node_modules/etc. Shared by attach/detach-asset below, which
    previously each had their own unguarded `project_dir.rglob("defs.yaml")`
    -- confirmed live against a real project whose .venv alone contains
    40,000+ files that this was walking through on every attach/detach
    call just to find one small defs.yaml."""
    for root, dirs, files in os.walk(project_dir):
        dirs[:] = [d for d in dirs if d not in _DEFS_SCAN_SKIP_DIRS]
        if "defs.yaml" in files:
            yield Path(root) / "defs.yaml"

# Simple in-memory cache for definitions to avoid re-running slow dg list defs
# Cache structure: {project_id: (timestamp, definitions_data)}
_definitions_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
CACHE_TTL_SECONDS = 10  # Cache results for 10 seconds


def _format_duration(seconds: int | None) -> str:
    """Human-readable duration for freshness-policy windows (Dagster+ gives
    these in raw seconds; a 604800s window read as-is is meaningless)."""
    if not seconds:
        return "0m"
    days, rem = divmod(seconds, 86400)
    hours, rem = divmod(rem, 3600)
    minutes = rem // 60
    parts = []
    if days:
        parts.append(f"{days}d")
    if hours:
        parts.append(f"{hours}h")
    if minutes and not days:
        parts.append(f"{minutes}m")
    return " ".join(parts) or "0m"


def _normalize_primitive_file(p: Dict[str, Any], project_dir: Path | None = None, category: str | None = None) -> Dict[str, Any]:
    """`dg list defs --json`'s own schedule/sensor/job dicts (and the
    `project.discovered_primitives` snapshot saved straight from them) use
    the key `source`, e.g. "src/my_project/defs/my_schedule/defs.yaml:1" --
    confirmed live. Everything else in this file (and the frontend's
    PrimitiveItem type) expects `file`. Without this rename, any primitive
    served from the fast asset-introspection cache or the stored snapshot
    came through with `file` simply undefined -- which the frontend reads
    as "no source location", hiding both the View/Edit button (gated on a
    real `file`) and the "find source" fallback button (gated on NOT being
    one of these -- it assumed only hand-authored/managed primitives ever
    reached this list), leaving only Delete. The one real fix, in one
    place, rather than threading `source` through every call site that
    builds a primitive dict by hand (asset checks/freshness policies
    already set `file` themselves).

    Also attaches `component_type`/`attributes` by reading the defs.yaml
    directly, when `file` points at one and a `project_dir` was given --
    dg's own list-defs output never carries these (confirmed live: its raw
    schedule/sensor/job dicts only have name/cron_schedule/job_name/source,
    nothing about the component that produced it), but the frontend needs
    them to open the SAME generic ComponentConfigModal used everywhere else
    for editing a component instance, instead of a one-off read-only
    viewer.

    Always attaches the REAL type found there, with no category-keyword
    filtering -- every component has its own real, built-in type, and
    that's what should drive which editor opens, regardless of which
    Automations sub-tab (schedule/job/sensor) happens to be listing it. A
    schedule component implicitly defining the job it targets (no separate
    file/component of its own -- confirmed live: `dg list defs` reports
    that job's `source` as the SCHEDULE's own defs.yaml) is exactly this
    case: that schedule genuinely IS the real, editable thing controlling
    the job, so clicking the job correctly opens the same schedule editor
    too, rather than a dead end. `category` is accepted but intentionally
    unused for gating -- kept so callers don't need to change, in case a
    future narrower case needs it. A missing/unreadable file is a silent
    no-op here either way -- this is a best-effort enrichment, not the
    primary thing this function fixes."""
    if "file" not in p or not p["file"]:
        p = {**p, "file": p.get("source") or "N/A"}
    file_path = str(p.get("file") or "")
    file_path_no_line = file_path.split(":")[0]
    if project_dir and file_path_no_line.endswith("defs.yaml") and not p.get("component_type"):
        yaml_path = project_dir / file_path_no_line
        try:
            if yaml_path.exists():
                config = yaml.safe_load(yaml_path.read_text())
                component_type = config.get("type") if config else None
                if component_type:
                    p = {**p, "component_type": component_type, "attributes": config.get("attributes", {})}
        except Exception:
            pass
    return p


def _build_cloud_primitives(project) -> Dict[str, List[Dict[str, Any]]]:
    """All primitive categories for a Dagster+ (cloud) project, built from
    `project.discovered_primitives` (schedules/sensors/jobs, populated by
    `_hydrate_cloud_graph`) plus a scan of `project.graph.nodes` for
    per-asset checks and freshness policies. Shared by the list-all,
    list-one-category, and details endpoints so cloud primitives always
    look the same everywhere instead of drifting per endpoint (a category
    missing from one call site's cat_map used to mean it silently returned
    nothing there, even though it showed up in the main tab view)."""
    dp = project.discovered_primitives or {}
    asset_checks: List[Dict[str, Any]] = []
    freshness_policies: List[Dict[str, Any]] = []
    for node in (project.graph.nodes if project.graph else []):
        if node.node_kind != "asset":
            continue
        for check in (node.data.get("checks") or []):
            asset_checks.append({
                "name": check.get("name", ""),
                "key": check.get("key", ""),
                "description": check.get("description", ""),
                "asset_key": node.data.get("asset_key", ""),
                "file": check.get("source", ""),
                "code_location": node.data.get("code_location"),
            })
        policy = node.data.get("freshness_policy")
        if not policy:
            continue
        asset_key = node.data.get("asset_key", "")
        if policy.get("type") == "time_window":
            fail_s = policy.get("fail_window_seconds")
            warn_s = policy.get("warn_window_seconds")
            description = f"Fails if more than {_format_duration(fail_s)} stale"
            if warn_s:
                description += f", warns after {_format_duration(warn_s)}"
        else:
            description = f"Must materialize by {policy.get('deadline_cron', '?')} ({policy.get('timezone', 'UTC')})"
        freshness_policies.append({
            "name": asset_key or node.id,
            "file": "N/A",
            "description": description,
            "asset_key": asset_key,
            "status": node.data.get("freshness_status"),
            "policy": policy,
            "group": node.data.get("group_name"),
            "last_updated": node.data.get("freshness_last_materialized"),
            "code_location": node.data.get("code_location"),
        })
    return {
        "schedules": list(dp.get("schedules", [])),
        "sensors": list(dp.get("sensors", [])),
        "jobs": list(dp.get("jobs", [])),
        "asset_checks": asset_checks,
        "freshness_policies": freshness_policies,
    }


def _packages_changed_at(project_path: Path) -> float:
    """When something was last installed in the project's environment, or taken out of it."""
    places = [*project_path.glob(".venv/lib/python*/site-packages"), project_path / ".venv" / "Lib" / "site-packages"]
    return max((p.stat().st_mtime for p in places if p.exists()), default=0.0)


def _parse_automations_from_yaml(project_path: Path) -> Dict[str, List[Dict[str, Any]]]:
    """
    Parse jobs, schedules, sensors, and asset checks directly from YAML files
    in the defs/ directory.

    This provides a fallback when dg list defs is stale or unavailable — the
    user's newly-created primitives show up immediately after save (which
    writes defs/<name>/defs.yaml).

    Args:
        project_path: Path to the project directory

    Returns:
        Dictionary with 'jobs', 'schedules', 'sensors', 'asset_checks' lists
    """
    import sys
    jobs = []
    schedules = []
    sensors = []
    asset_checks = []

    # Find the defs directory
    defs_dir = None
    for subdir in project_path.glob("src/*/defs"):
        if subdir.is_dir():
            defs_dir = subdir
            break

    if not defs_dir or not defs_dir.exists():
        print(f"[YAML Fallback] No defs directory found in {project_path}", file=sys.stderr, flush=True)
        return {"jobs": [], "schedules": [], "sensors": [], "asset_checks": []}

    print(f"[YAML Fallback] Parsing automations from {defs_dir}", file=sys.stderr, flush=True)

    # Iterate through all subdirectories in defs/
    # A monitor and the schedule made with it sit one folder down, in defs/monitors.
    for item in [*defs_dir.iterdir(), *(defs_dir / 'monitors').glob('*')]:
        if not item.is_dir() or item.name.startswith('.') or item.name == '__pycache__':
            continue

        yaml_file = item / "defs.yaml"
        if not yaml_file.exists():
            continue

        try:
            with open(yaml_file, 'r') as f:
                config = yaml.safe_load(f)

            if not config or 'type' not in config:
                continue

            component_type = config['type']
            attributes = config.get('attributes', {})

            # Determine if it's a job, schedule, or sensor based on type
            if 'JobComponent' in component_type:
                job_data = {
                    "name": attributes.get('job_name', item.name),
                    "component_type": component_type,
                    "attributes": attributes,
                    "description": attributes.get('description'),
                    "tags": attributes.get('tags', {}),
                    "config": attributes.get('config'),
                    "asset_selection": attributes.get('asset_selection', []),
                    # Relative + named "file" (not "source") -- matches
                    # every other call site and the frontend's
                    # PrimitiveItem type, which is what actually drives the
                    # Edit/Open Code button. An absolute "source" path was
                    # silently invisible to it.
                    "file": str(yaml_file.relative_to(project_path)),
                    "_from_yaml": True  # Mark as parsed from YAML
                }
                jobs.append(job_data)
                print(f"[YAML Fallback] Found job: {job_data['name']}", file=sys.stderr, flush=True)

            elif 'ScheduleComponent' in component_type:
                schedule_data = {
                    "name": attributes.get('schedule_name', item.name),
                    "component_type": component_type,
                    "attributes": attributes,
                    "cron_schedule": attributes.get('cron_expression'),
                    "job_name": attributes.get('job_name'),
                    "timezone": attributes.get('execution_timezone') or attributes.get('timezone', 'UTC'),
                    "default_status": attributes.get('default_status', 'STOPPED'),
                    "description": attributes.get('description'),
                    # Relative + named "file" (not "source") -- matches
                    # every other call site and the frontend's
                    # PrimitiveItem type, which is what actually drives the
                    # Edit/Open Code button. An absolute "source" path was
                    # silently invisible to it.
                    "file": str(yaml_file.relative_to(project_path)),
                    "_from_yaml": True
                }
                schedules.append(schedule_data)
                print(f"[YAML Fallback] Found schedule: {schedule_data['name']}", file=sys.stderr, flush=True)

            elif 'SensorComponent' in component_type:
                sensor_data = {
                    "name": attributes.get('sensor_name', item.name),
                    "component_type": component_type,
                    "attributes": attributes,
                    "job_name": attributes.get('job_name'),
                    "minimum_interval_seconds": attributes.get('minimum_interval_seconds', 30),
                    "description": attributes.get('description'),
                    "default_status": attributes.get('default_status', 'STOPPED'),
                    # Relative + named "file" (not "source") -- matches
                    # every other call site and the frontend's
                    # PrimitiveItem type, which is what actually drives the
                    # Edit/Open Code button. An absolute "source" path was
                    # silently invisible to it.
                    "file": str(yaml_file.relative_to(project_path)),
                    "_from_yaml": True
                }
                sensors.append(sensor_data)
                print(f"[YAML Fallback] Found sensor: {sensor_data['name']}", file=sys.stderr, flush=True)

            elif 'AssetCheckComponent' in component_type:
                check_data = {
                    "name": attributes.get('check_name', item.name),
                    "asset_key": attributes.get('asset_name') or attributes.get('asset_key'),
                    "check_type": attributes.get('check_type'),
                    "description": attributes.get('description'),
                    # Relative + named "file" (not "source") -- matches
                    # every other call site and the frontend's
                    # PrimitiveItem type, which is what actually drives the
                    # Edit/Open Code button. An absolute "source" path was
                    # silently invisible to it.
                    "file": str(yaml_file.relative_to(project_path)),
                    "_from_yaml": True,
                }
                asset_checks.append(check_data)
                print(f"[YAML Fallback] Found asset_check: {check_data['name']}", file=sys.stderr, flush=True)

        except Exception as e:
            print(f"[YAML Fallback] Error parsing {yaml_file}: {e}", file=sys.stderr, flush=True)
            continue

    print(f"[YAML Fallback] Parsed {len(jobs)} jobs, {len(schedules)} schedules, "
          f"{len(sensors)} sensors, {len(asset_checks)} asset_checks",
          file=sys.stderr, flush=True)
    return {"jobs": jobs, "schedules": schedules, "sensors": sensors, "asset_checks": asset_checks}


@router.get("/list/{project_id}/{category}")
async def list_primitives(project_id: str, category: PrimitiveCategory):
    """
    List primitives of a specific category.

    Args:
        project_id: Project ID
        category: Type of primitive (schedule, job, sensor, asset_check)

    Returns:
        List of primitives
    """
    try:
        # First, try to use the shared asset introspection cache
        # This cache is populated when the Assets UI loads and includes dbt tests as asset checks
        from ..services.asset_introspection_service import _assets_cache
        from ..services.project_service import project_service
        import sys

        # Dagster+ (cloud) short-circuit: mirror the list-all endpoint.
        _cloud_project = project_service.get_project(project_id)
        if _cloud_project and getattr(_cloud_project, "is_dagster_plus", False):
            cat_map = {
                "schedule": "schedules", "sensor": "sensors", "job": "jobs",
                "asset_check": "asset_checks", "freshness_policy": "freshness_policies",
            }
            items = _build_cloud_primitives(_cloud_project).get(cat_map.get(category, ""), [])
            return {
                "project_id": project_id,
                "category": category,
                "primitives": items,
                "total": len(items),
            }

        current_time = time.time()
        if project_id in _assets_cache:
            cache_time, cached_defs = _assets_cache[project_id]
            age = current_time - cache_time
            if age < 60:  # 60 second cache from asset introspection
                print(f"[Primitives/{category}] Using shared asset cache for project {project_id} (age: {age:.1f}s)", file=sys.stderr, flush=True)

                # Map category to cache key
                cache_key_map = {
                    "schedule": "schedules",
                    "job": "jobs",
                    "sensor": "sensors",
                    "asset_check": "asset_checks",
                }
                cache_key = cache_key_map.get(category)

                if cache_key and cache_key in cached_defs:
                    project_dir = project_service._get_project_dir(_cloud_project) if _cloud_project else None
                    primitives = [_normalize_primitive_file(p, project_dir, category) for p in cached_defs[cache_key]]
                    return {
                        "project_id": project_id,
                        "category": category,
                        "primitives": primitives,
                        "total": len(primitives),
                    }

        # Second fallback: Read from stored project data (instant, no dg list defs)
        print(f"[Primitives/{category}] Cache miss, reading from stored project for {project_id}", file=sys.stderr, flush=True)

        project = project_service.get_project(project_id)

        if category == "asset_check":
            # Extract asset checks from stored graph
            if project and project.graph and project.graph.nodes:
                asset_checks = []
                for node in project.graph.nodes:
                    if node.node_kind == "asset":
                        checks = node.data.get("checks", [])
                        for check in checks:
                            check_data = {
                                "name": check.get("name", ""),
                                "key": check.get("key", ""),
                                "description": check.get("description", ""),
                                "asset_key": node.data.get("asset_key", ""),
                                "file": check.get("source", ""),
                            }
                            asset_checks.append(check_data)

                if asset_checks:
                    print(f"[Primitives/asset_check] Found {len(asset_checks)} checks in stored graph", file=sys.stderr, flush=True)
                    return {
                        "project_id": project_id,
                        "category": category,
                        "primitives": asset_checks,
                        "total": len(asset_checks),
                        "source": "stored_graph"
                    }
        elif category in ["schedule", "sensor", "job"]:
            # Extract schedules/sensors/jobs from discovered_primitives
            if project and project.discovered_primitives:
                category_map = {
                    "schedule": "schedules",
                    "sensor": "sensors",
                    "job": "jobs",
                }
                primitives_key = category_map[category]
                project_dir = project_service._get_project_dir(project)
                primitives = [_normalize_primitive_file(p, project_dir, category) for p in project.discovered_primitives.get(primitives_key, [])]

                if primitives:
                    print(f"[Primitives/{category}] Found {len(primitives)} {category}s in stored project", file=sys.stderr, flush=True)
                    return {
                        "project_id": project_id,
                        "category": category,
                        "primitives": primitives,
                        "total": len(primitives),
                        "source": "stored_primitives"
                    }

        # Final fallback: YAML file discovery (for template-created primitives)
        print(f"[Primitives/{category}] Using YAML fallback for project {project_id}", file=sys.stderr, flush=True)
        primitives = primitives_service.list_primitives(project_id, category)
        return {
            "project_id": project_id,
            "category": category,
            "primitives": primitives,
            "total": len(primitives),
        }
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to list primitives: {str(e)}"
        )


@router.get("/list/{project_id}")
async def list_all_primitives(project_id: str):
    """
    List all primitives in a project.

    Args:
        project_id: Project ID

    Returns:
        Dictionary with all primitive categories
    """
    try:
        # First, try to use the shared asset introspection cache
        # This cache is populated when the Assets UI loads and includes dbt tests as asset checks
        from ..services.asset_introspection_service import _assets_cache
        from ..services.project_service import project_service
        import sys

        # Dagster+ (cloud) short-circuit: never touch the local FS or
        # dg CLI. Everything is populated by _hydrate_cloud_graph via
        # GraphQL and stored on project.discovered_primitives + graph.
        _cloud_project = project_service.get_project(project_id)
        if _cloud_project and getattr(_cloud_project, "is_dagster_plus", False):
            return {
                "project_id": project_id,
                "primitives": _build_cloud_primitives(_cloud_project),
                "source": "dagster_plus",
            }

        current_time = time.time()
        if project_id in _assets_cache:
            cache_time, cached_defs = _assets_cache[project_id]
            age = current_time - cache_time
            if age < 60:  # 60 second cache from asset introspection
                print(f"[Primitives/all] Using shared asset cache for project {project_id} (age: {age:.1f}s)", file=sys.stderr, flush=True)

                project_dir = project_service._get_project_dir(_cloud_project) if _cloud_project else None
                primitives = {
                    "schedules": [_normalize_primitive_file(p, project_dir, "schedule") for p in cached_defs.get("schedules", [])],
                    "jobs": [_normalize_primitive_file(p, project_dir, "job") for p in cached_defs.get("jobs", [])],
                    "sensors": [_normalize_primitive_file(p, project_dir, "sensor") for p in cached_defs.get("sensors", [])],
                    "asset_checks": [_normalize_primitive_file(p, project_dir, "asset_check") for p in cached_defs.get("asset_checks", [])],
                    "freshness_policies": [*(late_rules.listed(_cloud_project) if _cloud_project else []), *cached_defs.get("freshness_policies", [])],
                }

                # Merge freshly-parsed YAML so post-save primitives always show
                # up, even during the 60s asset-cache window.
                try:
                    project = project_service.get_project(project_id)
                    if project:
                        project_dir = project_service._get_project_dir(project)
                        yaml_parsed = _parse_automations_from_yaml(project_dir)
                        for category in ("schedules", "jobs", "sensors", "asset_checks"):
                            existing_names = {p.get("name") for p in primitives[category] if p.get("name")}
                            for p in yaml_parsed.get(category, []):
                                if p.get("name") and p["name"] not in existing_names:
                                    primitives[category].append(p)
                except Exception as e:
                    print(f"[Primitives/all] Fresh YAML merge failed: {e}", file=sys.stderr, flush=True)

                return {
                    "project_id": project_id,
                    "primitives": primitives,
                }

        # Second fallback: Read from stored project data (instant)
        # This includes schedules/sensors/jobs from discovered_primitives and asset checks from graph
        print(f"[Primitives/all] Cache miss, reading from stored project for {project_id}", file=sys.stderr, flush=True)

        project = project_service.get_project(project_id)
        project_dir = project_service._get_project_dir(project) if project else None

        # Start with discovered primitives (from dg list defs — may be stale).
        primitives = {
            "schedules": [_normalize_primitive_file(p, project_dir, "schedule") for p in (project.discovered_primitives.get("schedules", []) if project and project.discovered_primitives else [])],
            "sensors": [_normalize_primitive_file(p, project_dir, "sensor") for p in (project.discovered_primitives.get("sensors", []) if project and project.discovered_primitives else [])],
            "jobs": [_normalize_primitive_file(p, project_dir, "job") for p in (project.discovered_primitives.get("jobs", []) if project and project.discovered_primitives else [])],
            "asset_checks": [],
            "freshness_policies": [*(late_rules.listed(project) if project else []), *primitives_service.list_primitives(project_id, "freshness_policy")],
        }

        # Merge in freshly-parsed YAML so newly-saved schedules/jobs/sensors/checks
        # show up immediately (before dg list defs re-runs and refreshes the
        # discovered_primitives snapshot).
        if project:
            project_dir = project_service._get_project_dir(project)
            yaml_parsed = _parse_automations_from_yaml(project_dir)
            for category in ("schedules", "jobs", "sensors", "asset_checks"):
                existing_names = {p.get("name") for p in primitives.get(category, []) if p.get("name")}
                for p in yaml_parsed.get(category, []):
                    if p.get("name") and p["name"] not in existing_names:
                        primitives.setdefault(category, []).append(p)

        # Add asset checks from stored graph
        if project and project.graph and project.graph.nodes:
            asset_checks = []
            for node in project.graph.nodes:
                if node.node_kind == "asset":
                    checks = node.data.get("checks", [])
                    for check in checks:
                        check_data = {
                            "name": check.get("name", ""),
                            "key": check.get("key", ""),
                            "description": check.get("description", ""),
                            "asset_key": node.data.get("asset_key", ""),
                            "file": check.get("source", ""),
                        }
                        asset_checks.append(check_data)

            primitives["asset_checks"] = asset_checks

        print(f"[Primitives/all] Found {len(primitives['schedules'])} schedules, "
              f"{len(primitives['sensors'])} sensors, {len(primitives['jobs'])} jobs, "
              f"{len(primitives['asset_checks'])} asset checks, "
              f"{len(primitives['freshness_policies'])} freshness policies from stored project", file=sys.stderr, flush=True)

        return {
            "project_id": project_id,
            "primitives": primitives,
            "source": "stored_graph"
        }
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to list primitives: {str(e)}"
        )


@router.get("/details/{project_id}/{category}/{name:path}")
async def get_primitive_details(project_id: str, category: PrimitiveCategory, name: str, asset_key: str | None = None):
    """
    Get detailed information about a specific primitive.

    Args:
        project_id: Project ID
        category: Type of primitive
        name: Name of the primitive

    Returns:
        Primitive details including code
    """
    try:
        from ..services.project_service import project_service

        # Dagster+ (cloud) short-circuit: there's no local file to read
        # code from -- return whatever the live hydration captured
        # (cron/status/sensor_type/linked assets/freshness policy config)
        # so the details view has something real to show instead of 404ing.
        _cloud_project = project_service.get_project(project_id)
        if _cloud_project and getattr(_cloud_project, "is_dagster_plus", False):
            cat_map = {
                "schedule": "schedules", "sensor": "sensors", "job": "jobs",
                "asset_check": "asset_checks", "freshness_policy": "freshness_policies",
            }
            items = _build_cloud_primitives(_cloud_project).get(cat_map.get(category, ""), [])
            primitive = next((p for p in items if p.get("name") == name), None)
            if not primitive:
                raise HTTPException(
                    status_code=404,
                    detail=f"Primitive {name} not found in category {category}",
                )
            return {
                "project_id": project_id,
                "category": category,
                "primitive": primitive,
            }

        primitive = primitives_service.get_primitive_details(project_id, category, name)

        if not primitive and category == "asset_check":
            # Checks a library step adds (column_schema_change, freshness...) aren't Designer-managed files, so the
            # lookup above misses them, yet the list shows them from the stored graph. Answer from that same list;
            # many assets share a check name, so asset_key picks the right one.
            listed = (await list_all_primitives(project_id)).get("primitives", {}).get("asset_checks", [])
            same_name = [c for c in listed if c.get("name") == name]
            primitive = next((c for c in same_name if asset_key and c.get("asset_key") == asset_key), None) or (
                same_name[0] if same_name else None
            )

        if not primitive:
            raise HTTPException(
                status_code=404,
                detail=f"Primitive {name} not found in category {category}",
            )

        return {
            "project_id": project_id,
            "category": category,
            "primitive": primitive,
        }
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to get primitive details: {str(e)}"
        )


def _target_of(project_id: str, category: str, name: str, request: dict):
    """(asset key, project, defs.yaml, its content, the field naming its assets) of a schedule or job, for the two below."""
    asset_key = (request or {}).get("asset_key")
    if not asset_key:
        raise HTTPException(status_code=400, detail="asset_key is required")
    if category not in ("schedule", "job"):
        raise HTTPException(status_code=400, detail=f"Only a schedule or a job can get another asset; got '{category}'")

    from app.services.project_service import project_service
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    for defs_yaml in _iter_defs_yaml_files(project_service._get_project_dir(project)):
        try:
            data = yaml.safe_load(defs_yaml.read_text(encoding="utf-8")) or {}
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        attrs = data.get("attributes") or {}
        comp_type = str(data.get("type") or "")
        if category.capitalize() in comp_type and name in (attrs.get(f"{category}_name"), defs_yaml.parent.name):
            data["attributes"] = attrs
            # The library's schedules and jobs say asset_keys, Designer's own say asset_selection; each refuses the other's.
            library = comp_type.startswith("dagster_community_components.")
            return asset_key, project, defs_yaml, data, "asset_keys" if library or "asset_keys" in attrs else "asset_selection"
    raise HTTPException(status_code=404, detail=f"{category} '{name}' not found")


def _named_assets(attrs: dict, field: str) -> list[str]:
    value = attrs.get(field) or []
    return [s.strip() for s in value.split(",") if s.strip()] if isinstance(value, str) else list(value)


def _save_target(project, defs_yaml: Path, data: dict, field: str, keys: list[str]) -> None:
    """Write the assets a schedule or job runs, to its file and to the project, which writes the file again when it is saved."""
    from app.services.project_service import project_service

    def change(attrs: dict) -> None:
        if keys:
            attrs[field] = keys
        else:
            attrs.pop(field, None)
    change(data["attributes"])
    with open(defs_yaml, "w", encoding="utf-8") as f:
        yaml.dump(data, f, default_flow_style=False, sort_keys=False, allow_unicode=True)
    for component in project.components:
        if component.id == defs_yaml.parent.name and component.component_type == data["type"]:
            change(component.attributes)
            project_service._save_project(project)


@router.post("/attach-asset/{project_id}/{category}/{name:path}", dependencies=[Depends(local_only)])
async def attach_asset_to_primitive(project_id: str, category: PrimitiveCategory, name: str, request: dict):
    """Add an asset to the ones an existing schedule or job runs.

    Body: { "asset_key": str }
    """
    asset_key, project, defs_yaml, data, field = _target_of(project_id, category, name, request)
    attrs = data["attributes"]
    existing = _named_assets(attrs, field)
    if asset_key in existing:
        return {"message": f"Asset already in {category}", "updated": False}
    job = attrs.get("existing_job_name") or (attrs.get("job_name") if field == "asset_selection" else None)
    if category == "schedule" and not existing and job:
        raise HTTPException(status_code=400, detail=f"The schedule '{name}' runs the job '{job}'. Add the asset to that job instead.")
    existing.append(asset_key)
    _save_target(project, defs_yaml, data, field, existing)
    return {"message": f"Added to {category} '{name}'", "updated": True, "asset_selection": existing}


@router.post("/detach-asset/{project_id}/{category}/{name:path}", dependencies=[Depends(local_only)])
async def detach_asset_from_primitive(project_id: str, category: PrimitiveCategory, name: str, request: dict):
    """Inverse of attach-asset. Exists specifically so a caller that
    attached an asset and then found the resulting project fails to
    validate (Dagster's all-or-nothing definitions load) can cleanly
    undo that exact change, the same way applyGeniePicks rolls back a
    newly-added component instance.

    Body: { "asset_key": str }
    """
    asset_key, project, defs_yaml, data, field = _target_of(project_id, category, name, request)
    existing = _named_assets(data["attributes"], field)
    if asset_key not in existing:
        return {"message": f"Asset not in {category}", "updated": False}
    existing = [k for k in existing if k != asset_key]
    _save_target(project, defs_yaml, data, field, existing)
    return {"message": f"Removed from {category} '{name}'", "updated": True, "asset_selection": existing}


@router.delete("/delete/{project_id}/{category}/{name:path}")
async def delete_primitive(project_id: str, category: PrimitiveCategory, name: str):
    """
    Delete a primitive from the project.

    Args:
        project_id: Project ID
        category: Type of primitive
        name: Name of the primitive

    Returns:
        Success message
    """
    try:
        from ..services.project_service import project_service

        # Cloud primitives are defined in the user's Dagster+-deployed
        # code (or built into the deployment itself) -- there's no local
        # file for Designer to remove. The frontend hides the delete
        # action for cloud projects; this is a defensive backstop so
        # hitting the endpoint directly fails with a clear reason instead
        # of a confusing "not found" from the local-file lookup below.
        _cloud_project = project_service.get_project(project_id)
        if _cloud_project and getattr(_cloud_project, "is_dagster_plus", False):
            raise HTTPException(
                status_code=400,
                detail="Can't delete this from Designer -- it's defined in your Dagster+ deployment's code. Remove it from source and redeploy, or disable it from Dagster+ directly.",
            )

        success = primitives_service.delete_primitive(project_id, category, name)

        if not success:
            raise HTTPException(
                status_code=404,
                detail=f"Primitive {name} not found in category {category}",
            )

        return {
            "message": f"Successfully deleted {category} '{name}'",
            "project_id": project_id,
            "category": category,
            "name": name,
        }
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to delete primitive: {str(e)}"
        )


@router.get("/statistics/{project_id}")
async def get_statistics(project_id: str):
    """
    Get statistics about primitives in the project.

    Args:
        project_id: Project ID

    Returns:
        Statistics about primitive counts
    """
    try:
        stats = primitives_service.get_statistics(project_id)
        return {
            "project_id": project_id,
            "statistics": stats,
        }
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to get statistics: {str(e)}"
        )


def _search_primitive_definition_internal(project_id: str, primitive_type: str, name: str) -> dict:
    """Internal helper for searching primitive definitions."""
    try:
        # Get project path
        project_file = (settings.projects_dir / f"{project_id}.json").resolve()
        if not project_file.exists():
            raise HTTPException(status_code=404, detail=f"Project {project_id} not found")

        # Read project metadata to get directory name
        with open(project_file, 'r') as f:
            project_data = json.load(f)

        directory_name = project_data.get("directory_name", project_id)
        project_path = (settings.projects_dir / directory_name).resolve()

        if not project_path.exists():
            raise HTTPException(status_code=404, detail=f"Project directory not found")

        # Search patterns based on primitive type
        search_patterns = []
        if primitive_type == "job":
            search_patterns = [
                f'name="{name}"',
                f"name='{name}'",
                f"@job\\(name=\"{name}\"",
                f"@job\\(name='{name}'",
                f"define_asset_job\\([^)]*name=\"{name}\"",
            ]
        elif primitive_type == "schedule":
            search_patterns = [
                f'name="{name}"',
                f"name='{name}'",
                f"@schedule\\([^)]*name=\"{name}\"",
                f"@schedule\\([^)]*name='{name}'",
            ]
        elif primitive_type == "sensor":
            search_patterns = [
                f'name="{name}"',
                f"name='{name}'",
                f"@sensor\\([^)]*name=\"{name}\"",
                f"@sensor\\([^)]*name='{name}'",
                f"def {name}\\(",  # Function definition
            ]
        elif primitive_type == "asset_check":
            # First, check if this is a community component check defined in defs.yaml
            # Search for "name: {check_name}" in defs.yaml files
            find_result = subprocess.run(
                ["find", ".", "-name", "defs.yaml", "-type", "f", "-not", "-path", "*/.venv/*"],
                cwd=str(project_path),
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=10,
            )

            if find_result.returncode == 0 and find_result.stdout:
                yaml_files = find_result.stdout.strip().split('\n')

                for yaml_file in yaml_files:
                    if not yaml_file:
                        continue

                    # Search for "name: {check_name}" in the YAML file
                    grep_result = subprocess.run(
                        ["grep", "-n", "--", f"name: {name}", yaml_file],
                        cwd=str(project_path),
                        capture_output=True,
                        text=True, encoding="utf-8", errors="replace",
                        timeout=5,
                    )

                    if grep_result.returncode == 0:
                        # Found the check in this file
                        line_match = grep_result.stdout.strip().split(':')
                        if len(line_match) >= 1:
                            line_number = int(line_match[0])
                            yaml_path = yaml_file.lstrip('./')
                            return {
                                "found": True,
                                "file_path": yaml_path,
                                "line_number": line_number,
                                "primitive_type": primitive_type,
                                "name": name,
                            }

            # Special handling for dbt tests
            # dbt test names follow patterns like:
            # - not_null_customer_metrics_total_orders
            # - unique_customer_metrics_customer_key
            # - accepted_values_customer_metrics_...
            # - dbt_utils_accepted_range_customer_metrics_...

            # Try to extract the model name from the test name
            # Common patterns: {test_type}_{model_name}_{column_name}
            model_name = None

            # Remove common test prefixes
            test_prefixes = [
                'not_null_', 'unique_', 'accepted_values_', 'relationships_',
                'dbt_utils_accepted_range_', 'dbt_utils_expression_is_true_',
                'dbt_utils_recency_', 'dbt_utils_'
            ]

            name_without_prefix = name
            for prefix in test_prefixes:
                if name.startswith(prefix):
                    name_without_prefix = name[len(prefix):]
                    break

            # The model name is typically the first part after removing the prefix
            # e.g., "customer_metrics_total_orders" -> "customer_metrics"
            parts = name_without_prefix.split('_')

            # Try different lengths to find the model
            # Start with 2 words, then 3, then 1
            for num_parts in [2, 3, 1]:
                if len(parts) >= num_parts:
                    potential_model = '_'.join(parts[:num_parts])

                    # Search for schema.yml files containing this model
                    # Use find + grep to search for the model in yml files
                    find_result = subprocess.run(
                        ["find", ".", "-name", "*.yml", "-type", "f", "-not", "-path", "*/.venv/*", "-not", "-path", "*/dbt_packages/*"],
                        cwd=str(project_path),
                        capture_output=True,
                        text=True, encoding="utf-8", errors="replace",
                        timeout=10,
                    )

                    if find_result.returncode != 0:
                        continue

                    yml_files = find_result.stdout.strip().split('\n')

                    # Search each yml file for the model definition
                    for yml_file in yml_files:
                        if not yml_file:
                            continue

                        grep_result = subprocess.run(
                            ["grep", "-n", "--", f"- name: {potential_model}", yml_file],
                            cwd=str(project_path),
                            capture_output=True,
                            text=True, encoding="utf-8", errors="replace",
                            timeout=5,
                        )

                        if grep_result.returncode == 0:
                            # Found the model in this file
                            line_match = grep_result.stdout.strip().split(':')
                            if len(line_match) >= 1:
                                line_number = int(line_match[0])
                                schema_file = yml_file.lstrip('./')
                                return {
                                    "found": True,
                                    "file_path": schema_file,
                                    "line_number": line_number,
                                    "primitive_type": primitive_type,
                                    "name": name,
                                }

            # Fallback: search for custom asset check definitions in Python
            search_patterns = [
                f'name="{name}"',
                f"name='{name}'",
                f"@asset_check\\([^)]*name=\"{name}\"",
                f"@asset_check\\([^)]*name='{name}'",
                f"def {name}\\(",  # Function definition
            ]
        else:
            search_patterns = []

        # Search for the patterns in Python files
        for pattern in search_patterns:
            result = subprocess.run(
                ["grep", "-rn", "-E", pattern, "--include=*.py", "."],
                cwd=str(project_path),
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=10,
            )

            if result.returncode == 0 and result.stdout:
                # Parse the first match
                lines = result.stdout.strip().split('\n')
                for line in lines:
                    # Skip venv and build directories
                    if '/.venv/' in line or '/__pycache__/' in line or '/build/' in line:
                        continue

                    # Format: ./path/to/file.py:123:code
                    parts = line.split(':', 2)
                    if len(parts) >= 2:
                        file_path = parts[0].lstrip('./')
                        line_number = int(parts[1])

                        return {
                            "found": True,
                            "file_path": file_path,
                            "line_number": line_number,
                            "primitive_type": primitive_type,
                            "name": name,
                        }

        # Not found
        return {
            "found": False,
            "primitive_type": primitive_type,
            "name": name,
        }

    except subprocess.TimeoutExpired:
        raise HTTPException(
            status_code=500,
            detail="Search timed out"
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to search for primitive: {str(e)}"
        )


def _build_asset_check_index(project_path: Path) -> Dict[str, Tuple[str, int]]:
    """
    Build an index of asset check names to their file locations.
    This is much faster than running find/grep for each check individually.

    Returns:
        Dict mapping check names to (file_path, line_number) tuples
    """
    import sys
    check_index = {}

    try:
        # Find all defs.yaml files (for community components)
        find_result = subprocess.run(
            ["find", ".", "-name", "defs.yaml", "-type", "f", "-not", "-path", "*/.venv/*"],
            cwd=str(project_path),
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            timeout=10,
        )

        if find_result.returncode == 0 and find_result.stdout:
            yaml_files = [f for f in find_result.stdout.strip().split('\n') if f]

            # Read each yaml file and index check names
            for yaml_file in yaml_files:
                try:
                    full_path = project_path / yaml_file.lstrip('./')
                    with open(full_path, 'r') as f:
                        for line_num, line in enumerate(f, 1):
                            # Look for "name: check_name" pattern
                            if 'name:' in line:
                                parts = line.split('name:', 1)
                                if len(parts) == 2:
                                    check_name = parts[1].strip().strip('"').strip("'")
                                    if check_name and check_name not in check_index:
                                        check_index[check_name] = (yaml_file.lstrip('./'), line_num)
                except Exception as e:
                    continue

        # Find all schema.yml files (for dbt tests)
        find_result = subprocess.run(
            ["find", ".", "-name", "*.yml", "-type", "f", "-not", "-path", "*/.venv/*", "-not", "-path", "*/dbt_packages/*"],
            cwd=str(project_path),
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            timeout=10,
        )

        if find_result.returncode == 0 and find_result.stdout:
            yml_files = [f for f in find_result.stdout.strip().split('\n') if f]

            # For yml files, we need to extract model names and potential test patterns
            # This is a heuristic - we index model names that could match test name patterns
            for yml_file in yml_files:
                try:
                    full_path = project_path / yml_file.lstrip('./')
                    with open(full_path, 'r') as f:
                        content = f.read()
                        # Use yaml to parse and find model names
                        import yaml
                        data = yaml.safe_load(content)
                        if data and isinstance(data, dict):
                            models = data.get('models', [])
                            for model in models:
                                if isinstance(model, dict) and 'name' in model:
                                    model_name = model['name']
                                    # Store yml file for this model - tests will reference it
                                    # We'll use this as a fallback when exact check name isn't found
                                    check_index[f"_model_{model_name}"] = (yml_file.lstrip('./'), 1)
                except Exception as e:
                    continue

        print(f"[Check Index] Built index with {len(check_index)} entries", file=sys.stderr, flush=True)
        return check_index

    except Exception as e:
        print(f"[Check Index] Error building index: {e}", file=sys.stderr, flush=True)
        return {}


@router.get("/definitions/{project_id}/search/{primitive_type}/{name}")
async def search_primitive_definition(project_id: str, primitive_type: str, name: str):
    """
    Search for a primitive's definition in the project codebase.

    Args:
        project_id: Project ID
        primitive_type: Type of primitive (job, schedule, sensor, asset_check)
        name: Name of the primitive to search for

    Returns:
        File path and line number if found
    """
    # Off the event loop -- this runs a chain of several sequential
    # find/grep subprocess calls (up to 5+, several seconds each
    # timeout), and a direct synchronous call here would freeze the
    # WHOLE backend (every other open project's requests) for the
    # entire chain, not just this one "jump to source" lookup.
    return await asyncio.to_thread(_search_primitive_definition_internal, project_id, primitive_type, name)


@router.delete("/definitions/cache/{project_id}")
async def clear_definitions_cache(project_id: str):
    """
    Clear all backend caches for a specific project so the next fetch is fresh.

    Historically only cleared _definitions_cache (10s TTL). The 60s asset_cache
    (populated by asset introspection) was leaking stale data after saves — a
    newly-created schedule wouldn't appear on the Automation page or in the
    per-asset "Add to existing" dropdown until the cache expired. This now
    wipes both so post-save refetches immediately reflect on-disk state.
    """
    cleared: list[str] = []
    if project_id in _definitions_cache:
        del _definitions_cache[project_id]
        cleared.append("definitions")
    try:
        from ..services.asset_introspection_service import _assets_cache
        if project_id in _assets_cache:
            del _assets_cache[project_id]
            cleared.append("assets")
    except Exception:
        pass
    if not cleared:
        return {"message": f"No cache found for project {project_id}"}
    return {"message": f"Cleared caches ({', '.join(cleared)}) for {project_id}"}


@router.get("/definitions/{project_id}")
async def list_all_definitions(project_id: str):
    """
    List all definitions (jobs, schedules, sensors) from the project using dg list defs.

    This endpoint discovers ALL primitives in the project, not just those created
    through the template system.

    Results are cached and shared with asset introspection for optimal performance.
    Uses a lock to prevent multiple simultaneous dg list defs calls.

    Args:
        project_id: Project ID

    Returns:
        All definitions discovered in the project
    """
    try:
        # First, try to use the shared asset introspection service
        # This service uses locking to prevent multiple simultaneous dg list defs calls
        from ..services.asset_introspection_service import asset_introspection_service, _assets_cache
        from ..services.project_service import project_service
        import sys

        # Dagster+ (cloud) short-circuit: no local codebase to introspect
        # with `dg list defs`. Return primitives already hydrated from
        # GraphQL by _hydrate_cloud_graph.
        _cloud_project = project_service.get_project(project_id)
        if _cloud_project and getattr(_cloud_project, "is_dagster_plus", False):
            dp = _cloud_project.discovered_primitives or {}
            asset_checks: list[dict] = []
            for node in (_cloud_project.graph.nodes if _cloud_project.graph else []):
                if node.node_kind != "asset":
                    continue
                for check in (node.data.get("checks") or []):
                    asset_checks.append({
                        "name": check.get("name", ""),
                        "key": check.get("key", ""),
                        "description": check.get("description", ""),
                        "asset_key": node.data.get("asset_key", ""),
                        "file": check.get("source", ""),
                    })
            return {
                "project_id": project_id,
                "jobs": list(dp.get("jobs", [])),
                "schedules": list(dp.get("schedules", [])),
                "sensors": list(dp.get("sensors", [])),
                "asset_checks": asset_checks,
            }

        current_time = time.time()

        # Check if cache exists and is fresh
        if project_id in _assets_cache:
            cache_time, cached_defs = _assets_cache[project_id]
            age = current_time - cache_time
            if age < 60:  # 60 second cache from asset introspection
                print(f"[Definitions] Using shared asset cache for project {project_id} (age: {age:.1f}s)", file=sys.stderr, flush=True)

                # Extract definitions from cached data
                result_data = {
                    "project_id": project_id,
                    "jobs": cached_defs.get("jobs", []),
                    "schedules": cached_defs.get("schedules", []),
                    "sensors": cached_defs.get("sensors", []),
                    "asset_checks": cached_defs.get("asset_checks", []),
                }

                # Also cache in local definitions cache for consistency
                _definitions_cache[project_id] = (cache_time, result_data)
                return result_data

        # Check local cache if not in shared cache
        if project_id in _definitions_cache:
            cache_time, cached_data = _definitions_cache[project_id]
            age = current_time - cache_time
            if age < CACHE_TTL_SECONDS:
                print(f"[Definitions] Returning cached data for project {project_id} (age: {age:.1f}s)", file=sys.stderr, flush=True)
                return cached_data

        # No cache found - need to run dg list defs
        # Use the asset introspection service which has locking to prevent simultaneous calls
        print(f"[Definitions] Cache miss for project {project_id}, using asset introspection service with locking", file=sys.stderr, flush=True)

        # Get project to pass to asset introspection service
        from ..services.project_service import project_service
        project = project_service.get_project(project_id)

        if not project:
            raise HTTPException(status_code=404, detail=f"Project {project_id} not found")

        # Get project path
        project_path = settings.projects_dir / project.directory_name if project.directory_name else settings.projects_dir / project_id

        if not project_path.exists():
            raise HTTPException(status_code=404, detail=f"Project directory not found")

        # Check for venv
        venv_dg = venv_bin_path(project_path / ".venv", "dg")
        if not venv_dg.exists():
            # FALLBACK: Parse YAML files directly
            print(f"[Definitions] No venv found, using YAML fallback", file=sys.stderr, flush=True)
            yaml_data = _parse_automations_from_yaml(project_path)

            result_data = {
                "project_id": project_id,
                "jobs": yaml_data.get("jobs", []),
                "schedules": yaml_data.get("schedules", []),
                "sensors": yaml_data.get("sensors", []),
                "asset_checks": [],
                "validation_error": "Project virtual environment not found",
                "using_fallback": True,
                # Not a failure: the project's Python environment is still being created (a new project, or a step
                # being added). The UI must not say "validation failed" for this, and it isn't cached, so the next
                # check sees the real answer as soon as the install finishes.
                "not_ready": True,
            }
            return result_data

        # Use the asset introspection service's async method with locking
        packages, installing = _packages_changed_at(project_path), project_service.still_installing(project_id)
        try:
            print(f"[Definitions] Calling asset_introspection_service._run_dg_list_defs_async for project {project_id}...", file=sys.stderr, flush=True)
            # A save loads the project once it's written. A load begun halfway through one holds the save up and has to be
            # done again, so wait for it: the files are then the ones it read, and its answer is used.
            from .templates_registry import _install_endpoint_locks
            saving = _install_endpoint_locks.get(project_id)
            if saving and saving.locked():
                async with saving:
                    pass
            defs = await asset_introspection_service._run_dg_list_defs_async(project, project_path)
            print(f"[Definitions] Successfully got definitions from asset introspection service", file=sys.stderr, flush=True)
        except Exception as e:
            # FALLBACK: Parse YAML files directly to show what user created
            print(f"[Definitions] dg list defs failed, using YAML fallback: {e}", file=sys.stderr, flush=True)
            yaml_data = _parse_automations_from_yaml(project_path)

            result_data = {
                "project_id": project_id,
                "jobs": yaml_data.get("jobs", []),
                "schedules": yaml_data.get("schedules", []),
                "sensors": yaml_data.get("sensors", []),
                "asset_checks": [],
                "validation_error": str(e),
                "using_fallback": True
            }
            if installing or project_service.still_installing(project_id) or _packages_changed_at(project_path) != packages:
                # Its packages were being put in place while it was read, such as right after an update. That says nothing
                # about the project: not kept, and not shown as a failure, so the next check gives the real answer.
                return {**result_data, "not_ready": True}

            # Cache the fallback results too
            _definitions_cache[project_id] = (time.time(), result_data)
            return result_data

        # Resolve sources to actual file locations for checks that point to defs.yaml
        # This includes both dbt tests and community component checks
        # OPTIMIZED: Build index once, then lookup each check (much faster than individual find/grep)
        asset_checks = defs.get("asset_checks", [])

        # Build the check index once for all checks
        checks_to_resolve = [c for c in asset_checks if c.get("source", "") and "defs.yaml" in c.get("source", "")]

        if checks_to_resolve:
            print(f"[Definitions] Building check index for {len(checks_to_resolve)} checks...", file=sys.stderr, flush=True)
            start_time = time.time()

            check_index = _build_asset_check_index(project_path)

            elapsed = time.time() - start_time
            print(f"[Definitions] Check index built in {elapsed:.2f}s, resolving sources...", file=sys.stderr, flush=True)

            # Now resolve each check using the index (fast lookup)
            resolved_count = 0
            for check in checks_to_resolve:
                check_name = check["name"]

                # Direct lookup in index
                if check_name in check_index:
                    file_path, line_number = check_index[check_name]
                    check["source"] = f"{file_path}:{line_number}"
                    resolved_count += 1
                else:
                    # Try to find model name from test name pattern (for dbt tests)
                    # e.g., "not_null_customer_metrics_total_orders" -> look for model "customer_metrics"
                    test_prefixes = [
                        'not_null_', 'unique_', 'accepted_values_', 'relationships_',
                        'dbt_utils_accepted_range_', 'dbt_utils_expression_is_true_',
                        'dbt_utils_recency_', 'dbt_utils_'
                    ]

                    name_without_prefix = check_name
                    for prefix in test_prefixes:
                        if check_name.startswith(prefix):
                            name_without_prefix = check_name[len(prefix):]
                            break

                    # Try to extract model name (first 1-3 words)
                    parts = name_without_prefix.split('_')
                    for num_parts in [2, 3, 1]:
                        if len(parts) >= num_parts:
                            potential_model = '_'.join(parts[:num_parts])
                            model_key = f"_model_{potential_model}"

                            if model_key in check_index:
                                file_path, _ = check_index[model_key]
                                check["source"] = f"{file_path}:1"
                                resolved_count += 1
                                break

            elapsed_total = time.time() - start_time
            print(f"[Definitions] Resolved {resolved_count}/{len(checks_to_resolve)} check sources in {elapsed_total:.2f}s total", file=sys.stderr, flush=True)

        result_data = {
            "project_id": project_id,
            "jobs": defs.get("jobs", []),
            "schedules": defs.get("schedules", []),
            "sensors": defs.get("sensors", []),
            "asset_checks": asset_checks,
        }

        # Cache the results
        _definitions_cache[project_id] = (time.time(), result_data)
        print(f"[Definitions] Cached results for project {project_id}", file=sys.stderr, flush=True)

        return result_data

    except HTTPException:
        # Re-raise HTTP exceptions
        raise
    except Exception as e:
        # FALLBACK: For any other error, try YAML parsing
        print(f"[Definitions] Unexpected error: {e}, attempting YAML fallback...", file=sys.stderr, flush=True)
        try:
            # Get project path for fallback
            from ..services.project_service import project_service
            project = project_service.get_project(project_id)
            if project:
                project_path = settings.projects_dir / project.directory_name if project.directory_name else settings.projects_dir / project_id
                if project_path.exists():
                    yaml_data = _parse_automations_from_yaml(project_path)
                    return {
                        "project_id": project_id,
                        "jobs": yaml_data.get("jobs", []),
                        "schedules": yaml_data.get("schedules", []),
                        "sensors": yaml_data.get("sensors", []),
                        "asset_checks": [],
                        "validation_error": f"Error listing definitions: {str(e)}",
                        "using_fallback": True
                    }
        except Exception as fallback_error:
            print(f"[Definitions] Fallback also failed: {fallback_error}", file=sys.stderr, flush=True)

        raise HTTPException(
            status_code=500,
            detail=f"Failed to list definitions: {str(e)}"
        )
