"""Monitors as community components.

The Add-monitor wizard used to write Designer's own EnhancedAssetCheckComponent, which only exists inside a copy of
`dagster_designer_components` in the project (a project that never got that copy failed to load on its first
monitor). Every check kind the wizard offers, bar freshness, maps onto the community `EnhancedDataQualityChecks`
component, which ships in `dagster-community-components` and needs no copy.

`build_attributes` returns the component's `attributes` for one monitor, or None for a kind the community
component has no equivalent for (the caller then falls back to the Designer component).
"""
from __future__ import annotations

from typing import Any

COMMUNITY_TYPE = "dagster_community_components.EnhancedDataQualityChecks"


def _entry(name: str, severity: str, extra: dict[str, Any]) -> dict[str, Any]:
    return {"name": name, **extra, "severity": "ERROR" if severity == "error" else "WARN"}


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
    elif kind == "custom" and params.get("sql"):
        # The wizard's SQL counts offending rows; zero passes.
        check_type, entry = "custom_sql_check", {"sql_query": params["sql"], "expected_result": 0, "comparison": "equals"}
    elif kind == "custom" and params.get("python"):
        check_type, entry = "custom_dataframe_check", {"python_code": params["python"], "expected_result": True, "comparison": "equals"}
    else:
        return None
    return {"assets": {asset: {check_type: [_entry(name, severity, entry)]}}}
