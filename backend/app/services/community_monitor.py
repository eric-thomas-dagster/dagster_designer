"""Monitors as community components.

The Add-monitor wizard used to write Designer's own EnhancedAssetCheckComponent, which only exists inside a copy of
`dagster_designer_components` in the project (a project that never got that copy failed to load on its first
monitor). Every check kind the wizard offers, bar freshness, maps onto the community `EnhancedDataQualityChecks`
component, which ships in `dagster-community-components` and needs no copy.

`build_attributes` returns the component's `attributes` for one monitor, or None for a kind the community
component has no equivalent for (the caller then falls back to the Designer component).
"""
from __future__ import annotations

import json
import re
from typing import Any

COMMUNITY_TYPE = "dagster_community_components.EnhancedDataQualityChecks"


def _entry(name: str, severity: str, extra: dict[str, Any]) -> dict[str, Any]:
    return {"name": name, **extra, "severity": "ERROR" if severity == "error" else "WARN"}


SCHEDULE_TYPE = "dagster_community_components.CronScheduleComponent"


def own_time(name: str, asset: str, cron: str, timezone: str | None = None) -> dict[str, Any]:
    """Settings of a schedule that runs this check by itself. The table or file isn't made again."""
    return {"schedule_name": f"{name}_schedule", "cron_expression": cron, "asset_check_keys": [f"{asset}:{name}"], "default_status": "RUNNING",
            **({"execution_timezone": timezone} if timezone else {}), "description": f"Runs the check {name} on {asset}."}


# The checks that take their settings as JSON, in the library's words: what it measures, then (the setting, the library's).
_MEASURED = {
    "stddev_check": ("static_threshold", "std", {"min_stddev": "min_value", "max_stddev": "max_value"}),
    "sum_check": ("static_threshold", "sum", {"min_sum": "min_value", "max_sum": "max_value"}),
    "mean_shift": ("percent_delta", "mean", {"max_delta_pct": "max_delta", "baseline_window": "history"}),
}
_METHODS = {"zscore": "z_score", "z_score": "z_score", "iqr": "iqr"}


def advanced(kind: str, params: dict[str, Any], *, name: str, asset: str, severity: str) -> dict[str, Any] | None:
    """`build_attributes` for every other kind the library can do, where there is no component of Designer's to fall back to."""
    plain = build_attributes(kind, params, name=name, asset=asset, severity=severity)
    column, entry, check_type = params.get("column"), {}, ""
    if plain:
        return plain
    if kind in _MEASURED and column:
        check_type, metric, words = _MEASURED[kind]
        entry = {"metric": f"{metric}:{column}", **{theirs: params[ours] for ours, theirs in words.items() if params.get(ours) is not None}}
        if len(entry) == 1 or (kind == "mean_shift" and "max_delta" not in entry):
            return None
    elif kind == "min_max_check" and column and (params.get("min_of_min") is not None or params.get("max_of_max") is not None):
        ends = {"min_value": params.get("min_of_min"), "max_value": params.get("max_of_max")}
        check_type, entry = "range_check", {"columns": [{"column": column, **{k: v for k, v in ends.items() if v is not None}}]}
    elif kind == "regex_match" and column and params.get("pattern"):
        check_type, entry = "pattern_matching", {"column": column, "regex_pattern": params["pattern"]}
    elif kind == "duplicate_count" and (params.get("columns") or column):
        columns = params.get("columns") or [column]
        check_type, entry = "uniqueness_check", {"columns": [{**({"column": columns[0]} if len(columns) == 1 else {"columns": list(columns)}), "max_duplicates": params.get("max_duplicates") or 0}]}
    elif kind == "zero_count" and column:
        at = f"df[{json.dumps(column)}]"
        check_type, entry = "custom_dataframe_check", {"python_code": f"int(({at}.isna() | ({at} == 0)).sum())", "expected_result": params.get("max_zeros") or 0, "comparison": "less_than_or_equal"}
    elif kind == "quantile_check" and column and params.get("max_value") is not None and 0 <= float(params.get("quantile", 0.95)) <= 1:
        check_type, entry = "custom_dataframe_check", {"python_code": f"float(df[{json.dumps(column)}].quantile({float(params.get('quantile', 0.95))}))", "expected_result": params["max_value"], "comparison": "less_than_or_equal"}
    elif kind == "anomaly_detection" and params.get("metric") and params.get("method", "zscore") in _METHODS:
        metric = "num_rows" if params["metric"] == "row_count" else params["metric"]
        check_type, entry = "anomaly_detection", {"metric": metric, "method": _METHODS[params.get("method", "zscore")], "threshold": params.get("threshold", 3.0), "history": params.get("window", 30)}
    else:
        return None
    return {"assets": {asset: {check_type: [_entry(name, severity, entry)]}}}


def build_attributes(kind: str, params: dict[str, Any], *, name: str, asset: str, severity: str) -> dict[str, Any] | None:
    """`{assets: {<asset>: {<check_type>: [entry]}}}` for a wizard monitor, or None if it has no community equivalent."""
    column = params.get("column")
    check_type: str
    entry: dict[str, Any]
    if kind == "row_count":
        if params.get("z_score_threshold") is not None and params.get("min_row_count") is None and params.get("max_row_count") is None:
            check_type, entry = "anomaly_detection", {"metric": "num_rows", "method": "z_score", "threshold": params["z_score_threshold"]}
        else:
            check_type = "row_count_check"
            entry = {"min_rows": int(params.get("min_row_count") if params.get("min_row_count") is not None else 0)}
            if params.get("max_row_count") is not None:
                entry["max_rows"] = int(params["max_row_count"])
    elif kind == "not_null" and column:
        check_type, entry = "null_check", {"columns": [column]}
    elif kind == "null_ratio" and column and params.get("max_null_ratio") is not None:
        # The wizard's ratio is 0-1; the community metric null_pct is 0-100.
        check_type, entry = "static_threshold", {"metric": f"null_pct:{column}", "max_value": round(float(params["max_null_ratio"]) * 100, 6)}
    elif kind == "uniqueness" and column:
        check_type, entry = "uniqueness_check", {"columns": [{"column": column}]}
    elif kind == "accepted_values" and column and params.get("values"):
        check_type, entry = "value_set_validation", {"column": column, "allowed_values": list(params["values"])}
    elif kind == "accepted_range" and column and (params.get("min_value") is not None or params.get("max_value") is not None):
        spec: dict[str, Any] = {"column": column}
        if params.get("min_value") is not None:
            spec["min_value"] = params["min_value"]
        if params.get("max_value") is not None:
            spec["max_value"] = params["max_value"]
        check_type, entry = "range_check", {"columns": [spec]}
    elif kind == "custom" and params.get("python"):
        # The library reads the last line's value, so a `return` there is left out. (Your own SQL needs a database connection
        # there, which the wizard doesn't ask for: that stays with the component in the project.)
        code = re.sub(r"(?:^|(?<=\n))return\s+(?=[^\n]*\s*$)", "", params["python"].strip())
        check_type, entry = "custom_dataframe_check", {"python_code": code, "expected_result": True, "comparison": "equals"}
    else:
        return None
    return {"assets": {asset: {check_type: [_entry(name, severity, entry)]}}}
