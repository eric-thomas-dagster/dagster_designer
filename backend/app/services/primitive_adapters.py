"""Designer's palette primitives (job, schedule, sensor, asset check) as community components.

The palette forms and the older template builder speak Designer's own field names (`asset_selection`, `timezone`, a
schedule that points at a job by name). The community catalog covers the same ground -- AssetJobComponent,
CronScheduleComponent, the sensor monitors, EnhancedDataQualityChecks -- without a copy of
`dagster_designer_components` in the project, so every writer converts through `to_community` and only falls back to
Designer's component for what the catalog can't express.
"""
from __future__ import annotations

import posixpath
from pathlib import Path
from typing import Any

PREFIX = "dagster_community_components."


def _drop_none(d: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None and v != ""}


def _job_selection(defs_dir: Path | None, job_name: str) -> list[str] | None:
    """The asset keys of an existing job component named `job_name` (community or Designer), if any."""
    if not defs_dir or not defs_dir.is_dir():
        return None
    import yaml

    for f in defs_dir.glob("**/defs.yaml"):
        try:
            docs = list(yaml.safe_load_all(f.read_text()))
        except Exception:
            continue
        for doc in docs:
            if not isinstance(doc, dict) or "JobComponent" not in str(doc.get("type", "")):
                continue
            attrs = doc.get("attributes") or doc.get("params") or {}
            if attrs.get("job_name") == job_name:
                return attrs.get("asset_keys") or attrs.get("asset_selection")
    return None


def to_community(primitive: str, attrs: dict[str, Any], defs_dir: Path | None = None) -> tuple[str, dict[str, Any]] | None:
    """(community component type, attributes) for a Designer primitive, or None when the catalog has no equivalent
    (the caller then writes Designer's own component)."""
    if primitive == "job":
        return PREFIX + "AssetJobComponent", _drop_none({
            "job_name": attrs.get("job_name"),
            "description": attrs.get("description"),
            "tags": attrs.get("tags") or None,
            "asset_keys": list(attrs.get("asset_selection") or attrs.get("asset_keys") or []),
        })

    if primitive == "schedule":
        keys = attrs.get("asset_selection") or attrs.get("asset_keys")
        job_name = attrs.get("job_name")
        if not keys and job_name:
            # CronScheduleComponent defines its own job, so it needs the selection a Designer schedule only
            # referenced by job name.
            keys = _job_selection(defs_dir, job_name)
            if not keys:
                return None
        if not keys:
            return None
        out = {
            "schedule_name": attrs.get("schedule_name"),
            "cron_expression": attrs.get("cron_expression"),
            "execution_timezone": attrs.get("timezone") if attrs.get("timezone") not in (None, "UTC") else None,
            "default_status": attrs.get("default_status"),
            "asset_keys": list(keys),
        }
        # An existing job keeps its own name only if the schedule is what owns it; otherwise a second job with the
        # same name would be defined, so the schedule gets its default `<schedule>_job`.
        if attrs.get("asset_selection") and job_name:
            out["job_name"] = job_name
        return PREFIX + "CronScheduleComponent", _drop_none(out)

    if primitive == "sensor":
        stype = attrs.get("sensor_type")
        base = {"sensor_name": attrs.get("sensor_name"), "job_name": attrs.get("job_name"),
                "minimum_interval_seconds": attrs.get("minimum_interval_seconds"), "default_status": attrs.get("default_status")}
        if stype == "file" and attrs.get("file_path"):
            fp = attrs["file_path"]
            return PREFIX + "FilesystemMonitorSensorComponent", _drop_none({
                **base, "directory_path": posixpath.dirname(fp) or ".", "file_pattern": posixpath.basename(fp)})
        if stype == "asset" and attrs.get("asset_key"):
            return PREFIX + "AssetToJobTriggerSensorComponent", _drop_none({
                "sensor_name": base["sensor_name"], "job_name": base["job_name"], "monitored_selection": attrs["asset_key"],
                "minimum_interval_seconds": base["minimum_interval_seconds"], "default_status": base["default_status"]})
        return None

    if primitive == "asset_check":
        asset, name = attrs.get("asset_name"), attrs.get("check_name")
        if attrs.get("check_type") == "row_count" and asset and name:
            entry: dict[str, Any] = {"name": name, "min_rows": int(attrs.get("threshold") or 0), "severity": "ERROR"}
            return PREFIX + "EnhancedDataQualityChecks", {"assets": {asset: {"row_count_check": [entry]}}}
        return None

    return None


_DESIGNER_CLASS_PRIMITIVE = {
    "JobComponent": "job", "ScheduleComponent": "schedule", "SensorComponent": "sensor", "AssetCheckComponent": "asset_check",
}


def convert_designer_yaml(doc: dict[str, Any], defs_dir: Path | None = None) -> dict[str, Any] | None:
    """A generated Designer-typed component document (`{type, attributes}`) as the community equivalent, or None."""
    cls = str(doc.get("type", "")).split(".")[-1]
    attrs = dict(doc.get("attributes") or {})
    if cls == "S3SensorComponent" and attrs.get("bucket_name") and attrs.get("job_name"):
        out = {"sensor_name": attrs.get("sensor_name"), "bucket_name": attrs["bucket_name"], "job_name": attrs["job_name"],
               "prefix": attrs.get("prefix"), "key_pattern": attrs.get("pattern"), "region_name": attrs.get("aws_region"),
               "minimum_interval_seconds": attrs.get("minimum_interval_seconds")}
        return {"type": PREFIX + "S3MonitorSensorComponent", "attributes": _drop_none(out)}
    if cls == "FileSystemSensorComponent" and attrs.get("directory_path") and attrs.get("job_name"):
        out = {k: attrs.get(k) for k in ("sensor_name", "directory_path", "file_pattern", "job_name", "recursive", "minimum_interval_seconds")}
        return {"type": PREFIX + "FilesystemMonitorSensorComponent", "attributes": _drop_none(out)}
    prim = _DESIGNER_CLASS_PRIMITIVE.get(cls)
    if not prim:
        return None
    drop = {"description"} if prim == "sensor" else set()
    got = to_community(prim, {k: v for k, v in attrs.items() if k not in drop}, defs_dir)
    return {"type": got[0], "attributes": got[1]} if got else None
