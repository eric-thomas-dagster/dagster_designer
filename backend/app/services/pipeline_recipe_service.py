"""Recipes are pipeline operations: the Transform editor reads and writes the `operations:` list of a
pandas_pipeline / polars_pipeline / warehouse_pipeline component from Eric's component library.

The editor used to save a Designer-only DataFrameTransformerComponent (~33 flat fields applied in a fixed order) that
could never be reopened. A recipe is now the same thing the AI planners and the starter projects already produce: an
ordered list of ops such as `{op: filter, predicate: ...}` or `{op: sort, by: [...]}`. This module only knows the
YAML shapes; the endpoints live in api/assets.py.

Shapes a recipe can be edited in (one upstream, one chain of ops):
  * flat:  `upstream_asset_key: x` + `operations: [...]`
  * flat with `source: {kind: upstream, upstream_asset_key: x}` + `operations: [...]`
  * steps: exactly one step whose `source` is `{kind: upstream, upstream_asset_key: x}`
Anything else (several steps, a file/url source, joins across steps) is reported as not editable, with the reason.

warehouse_pipeline (SQL ops run in the warehouse) reads a table instead of an asset, so its upstream is
`source: {upstream_table: t}` / `{kind: table, table: t}` (flat, or the one step of a one-sink steps/sinks shape), and
the asset it waits on is its single `deps` entry. Its ops are the SQL vocabulary (filter, select, group_by, sort,
dedup, top_n, rank, sql, ...); see services/warehouse_recipe_service.py for where its table and connection come from.
"""
from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

PANDAS_PIPELINE_TYPE = "dagster_community_components.PandasPipelineComponent"
POLARS_PIPELINE_TYPE = "dagster_community_components.PolarsPipelineComponent"
WAREHOUSE_PIPELINE_TYPE = "dagster_community_components.WarehousePipelineComponent"

# Class name (the last segment of `type:`) -> engine. Matches package-mode and vendored types alike
# (`<module>.components.polars_pipeline.PolarsPipelineComponent`).
_ENGINES = {"PandasPipelineComponent": "pandas", "PolarsPipelineComponent": "polars",
            "WarehousePipelineComponent": "warehouse"}


def engine_for_type(component_type: str | None) -> str | None:
    """'pandas' / 'polars' / 'warehouse' for a pipeline component type, else None."""
    if not component_type:
        return None
    return _ENGINES.get(str(component_type).rsplit(".", 1)[-1])


def find_defs_yaml(project_dir: Path, component_id: str) -> Path | None:
    for pattern in (f"src/*/defs/{component_id}/defs.yaml", f"*/defs/{component_id}/defs.yaml"):
        for p in project_dir.glob(pattern):
            return p
    return None


def _upstream_of(source: Any) -> str | None:
    if isinstance(source, dict) and source.get("kind", "upstream") in ("upstream", "upstream_asset"):
        key = source.get("upstream_asset_key")
        return key if isinstance(key, str) and key else None
    return None


def _table_of(source: Any) -> str | None:
    """A warehouse_pipeline source's table: {upstream_table: t} or {kind: table, table: t}. None for kind sql/ref."""
    if not isinstance(source, dict):
        return None
    if "kind" not in source and source.get("upstream_table"):
        return str(source["upstream_table"])
    if source.get("kind", "table") == "table":
        t = source.get("table") or source.get("upstream_table")
        return str(t) if t else None
    return None


def _read_warehouse(attrs: dict, out: dict) -> dict:
    out.update(dialect=(str(attrs.get("dialect")).lower() if attrs.get("dialect") else None),
               database_url_env_var=attrs.get("database_url_env_var"), upstream_table=None)
    steps = attrs.get("steps")
    if steps:
        sinks = attrs.get("sinks") or []
        if not isinstance(steps, list) or len(steps) != 1 or not isinstance(steps[0], dict) or len(sinks) > 1:
            out["reason"] = ("This warehouse pipeline has several steps or outputs; the editor opens pipelines with one "
                             "chain of steps on one table. Edit it in its settings or YAML.")
            return out
        source, ops, shape = steps[0].get("source"), steps[0].get("operations"), "steps"
    else:
        source, ops, shape = attrs.get("source"), attrs.get("operations"), "flat"
    table = _table_of(source)
    deps = attrs.get("deps") or []
    if isinstance(deps, str):
        deps = [d.strip() for d in deps.split(",") if d.strip()]
    out.update(shape=shape, operations=list(ops or []), upstream_table=table,
               upstream_asset_key=deps[0] if len(deps) == 1 else None)
    if not table:
        out["reason"] = ("This warehouse pipeline starts from inline SQL rather than a table, so there's no table to "
                         "open the editor on. Edit its steps in its settings or YAML.")
        return out
    out["editable"] = True
    return out


def read_recipe(parsed: dict) -> dict:
    """What the editor needs to open a pipeline component: engine, upstream, ops and where they live.

    Returns {engine, upstream_asset_key, operations, shape, editable, reason}. `operations` is always the list as
    written (unknown ops included) so nothing is lost on a round trip."""
    component_type = parsed.get("type")
    engine = engine_for_type(component_type)
    attrs = parsed.get("attributes") or {}
    out: dict = {
        "component_type": component_type,
        "engine": engine,
        "asset_name": attrs.get("asset_name") if isinstance(attrs, dict) else None,
        "upstream_asset_key": None,
        "operations": [],
        "shape": None,
        "editable": False,
        "reason": None,
    }
    if engine is None:
        out["reason"] = "Only pandas_pipeline, polars_pipeline and warehouse_pipeline components have editable steps."
        return out
    if not isinstance(attrs, dict):
        out["reason"] = "This component has no attributes."
        return out
    if engine == "warehouse":
        return _read_warehouse(attrs, out)

    steps = attrs.get("steps")
    if steps:
        if not isinstance(steps, list) or len(steps) != 1 or not isinstance(steps[0], dict):
            out["reason"] = (f"This pipeline has {len(steps) if isinstance(steps, list) else 'several'} steps; the editor "
                             "opens pipelines with one chain of steps on one upstream asset. Edit it in its settings or YAML.")
            return out
        step = steps[0]
        upstream = _upstream_of(step.get("source"))
        out.update(shape="steps", operations=list(step.get("operations") or []), upstream_asset_key=upstream)
    else:
        upstream = attrs.get("upstream_asset_key")
        if isinstance(upstream, list):
            upstream = upstream[0] if len(upstream) == 1 else None
        if not upstream:
            upstream = _upstream_of(attrs.get("source"))
        out.update(shape="flat", operations=list(attrs.get("operations") or []), upstream_asset_key=upstream or None)

    if not out["upstream_asset_key"]:
        out["reason"] = ("This pipeline reads a file, URL or table directly rather than another asset, so there's no "
                         "upstream data to open the editor on. Edit its steps in its settings or YAML.")
        return out
    out["editable"] = True
    return out


def write_recipe(parsed: dict, operations: list[dict]) -> dict:
    """A copy of `parsed` with its ops replaced where read_recipe found them. Everything else is kept as is."""
    info = read_recipe(parsed)
    if not info["editable"]:
        raise ValueError(info["reason"] or "This component's steps can't be edited here.")
    new = copy.deepcopy(parsed)
    attrs = new["attributes"]
    if info["shape"] == "steps":
        attrs["steps"][0]["operations"] = list(operations)
    else:
        attrs["operations"] = list(operations)
    return new


def new_polars_pipeline_attributes(asset_name: str, upstream_asset_key: str, operations: list[dict],
                                   group_name: str | None = None) -> dict:
    """Attributes for a recipe saved as a new asset: flat shape, one upstream, the ops in order."""
    attrs: dict = {"asset_name": asset_name, "upstream_asset_key": upstream_asset_key, "operations": list(operations)}
    if group_name:
        attrs["group_name"] = group_name
    attrs["include_preview_metadata"] = True
    attrs["kinds"] = ["polars"]
    return attrs


def new_warehouse_pipeline_attributes(asset_name: str, upstream_asset_key: str, upstream_table: str, dialect: str,
                                      operations: list[dict], connection: dict, output_table: str,
                                      group_name: str | None = None) -> dict:
    """Attributes for a recipe on a warehouse upstream saved as a new asset: flat shape, the upstream's table as the
    source, the upstream asset as the one dep (so lineage and run order hold), the result written next to it."""
    attrs: dict = {"asset_name": asset_name, "dialect": dialect, **connection,
                   "source": {"upstream_table": upstream_table}, "operations": list(operations),
                   "output_table": output_table, "mode": "replace", "deps": [upstream_asset_key]}
    if group_name:
        attrs["group_name"] = group_name
    attrs["include_preview_metadata"] = True
    attrs["kinds"] = [dialect, "sql"]
    return attrs
