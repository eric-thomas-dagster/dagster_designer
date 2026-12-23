"""Recipes are pipeline operations: the Transform editor reads and writes the `operations:` list of a
pandas_pipeline / polars_pipeline component from Eric's component library.

The editor used to save a Designer-only DataFrameTransformerComponent (~33 flat fields applied in a fixed order) that
could never be reopened. A recipe is now the same thing the AI planners and the starter projects already produce: an
ordered list of ops such as `{op: filter, predicate: ...}` or `{op: sort, by: [...]}`. This module only knows the
YAML shapes; the endpoints live in api/assets.py.

Shapes a recipe can be edited in (one upstream, one chain of ops):
  * flat:  `upstream_asset_key: x` + `operations: [...]`
  * flat with `source: {kind: upstream, upstream_asset_key: x}` + `operations: [...]`
  * steps: exactly one step whose `source` is `{kind: upstream, upstream_asset_key: x}`
Anything else (several steps, a file/url source, joins across steps) is reported as not editable, with the reason.
"""
from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

PANDAS_PIPELINE_TYPE = "dagster_community_components.PandasPipelineComponent"
POLARS_PIPELINE_TYPE = "dagster_community_components.PolarsPipelineComponent"

# Class name (the last segment of `type:`) -> engine. Matches package-mode and vendored types alike
# (`<module>.components.polars_pipeline.PolarsPipelineComponent`).
_ENGINES = {"PandasPipelineComponent": "pandas", "PolarsPipelineComponent": "polars"}


def engine_for_type(component_type: str | None) -> str | None:
    """'pandas' / 'polars' for a pipeline component type, else None."""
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
        out["reason"] = "Only pandas_pipeline and polars_pipeline components have editable steps."
        return out
    if not isinstance(attrs, dict):
        out["reason"] = "This component has no attributes."
        return out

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
