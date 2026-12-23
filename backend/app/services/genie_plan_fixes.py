"""Corrections applied to every AI plan before Designer shows it, plus real column names for the planner.

Found by stress-testing the AI bar with ~20 varied requests:
- A pipeline step (polars/pandas/warehouse/pyspark/snowpark) without `asset_name` failed to install ("Field required").
- A rename came back as an edit whose asset_name was the NEW name, so apply couldn't find the step to change.
- Refining a plan that wasn't applied yet ("actually make it by product") came back as an edit of a step that
  doesn't exist; it is a revised add.
- With no known columns the planner guessed them ("Date", "Revenue") for a file whose columns are order_date, units,
  unit_price. A local file source is cheap to peek at, so the planner gets its real header.
"""
from pathlib import Path
from typing import Any

from .claude_code_planner import resolve_component_id
from .genie_service import fetch_manifest

# Pipeline components whose output name is the required `asset_name` (agentic_pipeline / ml_pipeline use a prefix).
NAMED_PIPELINES = {"polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "pyspark_pipeline", "snowpark_pipeline"}

_FILE_SUFFIXES = {".csv", ".tsv", ".txt", ".parquet", ".xlsx", ".xls", ".json", ".jsonl"}


async def fix_picks(plan: Any, existing_assets: list[dict[str, Any]], project_id: str | None = None) -> Any:
    """Fix the plan's picks in place (see the module docstring) and return the plan. Never raises."""
    try:
        await _fix_picks(plan, existing_assets, project_id)
    except Exception as e:
        print(f"[genie] plan fix-ups skipped: {e}")
    return plan


async def _fix_picks(plan: Any, existing_assets: list[dict[str, Any]], project_id: str | None) -> None:
    try:
        manifest = await fetch_manifest()
        by_id = {c["id"]: c for c in manifest.get("components", []) if c.get("id")}
    except Exception:
        by_id = {}
    comps = _components(project_id)
    existing_names = {a.get("name") for a in existing_assets if a.get("name")} | _component_names(comps)

    def kind(component_type: Any) -> str:
        return resolve_component_id(str(component_type or ""), by_id) if by_id else str(component_type or "")

    for pick in plan.picks:
        action = pick.action or "add"
        pick.component_type = kind(pick.component_type)
        if action == "edit" and pick.asset_name not in existing_names:
            same_kind = [a["name"] for a in existing_assets
                         if a.get("name") and kind(a.get("component_type") or _type_of(a, comps)) == pick.component_type]
            if len(same_kind) == 1:
                # A rename: the new name is in config.asset_name; point the edit at the step that exists.
                pick.config = {**(pick.config or {}), "asset_name": (pick.config or {}).get("asset_name") or pick.asset_name}
                pick.asset_name = same_kind[0]
            else:
                pick.action = action = "add"
        if action == "add" and pick.component_type in NAMED_PIPELINES and not (pick.config or {}).get("asset_name"):
            pick.config = {**(pick.config or {}), "asset_name": pick.asset_name}


_NAME_FIELDS = ("asset_name", "schedule_name", "sensor_name", "job_name", "name")


def _components(project_id: str | None) -> list[Any]:
    if not project_id:
        return []
    try:
        from .project_service import project_service

        project = project_service.get_project(project_id)
    except Exception:
        return []
    return list(getattr(project, "components", None) or [])


def _component_for(asset: dict[str, Any], comps: list[Any]) -> Any:
    """The component behind an asset. Graph nodes often carry neither component_id nor component_type (the
    frontend then sends the asset name as component_id), so also match on the asset_name attribute."""
    ids = {asset.get("component_id"), asset.get("name")}
    for c in comps:
        if getattr(c, "id", None) in ids:
            return c
    for c in comps:
        if (getattr(c, "attributes", None) or {}).get("asset_name") == asset.get("name"):
            return c
    return None


def _type_of(asset: dict[str, Any], comps: list[Any]) -> str:
    return str(getattr(_component_for(asset, comps), "component_type", "") or "")


def _component_names(comps: list[Any]) -> set[str]:
    """Instance ids and name attributes of every component: an edit may target a schedule or sensor, not an asset."""
    names: set[str] = set()
    for c in comps:
        if getattr(c, "id", None):
            names.add(c.id)
        attrs = getattr(c, "attributes", None) or {}
        names.update(v for k, v in attrs.items() if k in _NAME_FIELDS and isinstance(v, str))
    return names


def fill_columns_from_files(project_id: str | None, existing_assets: list[dict[str, Any]]) -> None:
    """Give assets with no known columns the header of their local source file (a few rows, read in-process)."""
    if not project_id:
        return
    missing = [a for a in existing_assets if not a.get("columns") and a.get("name")]
    if not missing:
        return
    comps = _components(project_id)
    for asset in missing:
        comp = _component_for(asset, comps)
        path = _local_source_file(getattr(comp, "attributes", None) if comp else None)
        if not path:
            continue
        cols = _peek_columns(path)
        if cols:
            asset["columns"], asset["dtypes"] = cols
            try:
                from ..api.assets import remember_schema

                remember_schema(project_id, asset["name"], cols[0], cols[1])
            except Exception:
                pass


def _local_source_file(attrs: dict[str, Any] | None) -> Path | None:
    for key, value in (attrs or {}).items():
        if not isinstance(value, str) or not (key.endswith("path") or key.endswith("file") or key == "source"):
            continue
        p = Path(value)
        if p.suffix.lower() in _FILE_SUFFIXES and p.is_file():
            return p
    return None


def _peek_columns(path: Path) -> tuple[list[str], dict[str, str]] | None:
    try:
        import pandas as pd

        suffix = path.suffix.lower()
        if suffix in (".csv", ".txt"):
            df = pd.read_csv(path, nrows=50, encoding="utf-8", encoding_errors="replace")
        elif suffix == ".tsv":
            df = pd.read_csv(path, nrows=50, sep="\t", encoding="utf-8", encoding_errors="replace")
        elif suffix == ".parquet":
            df = pd.read_parquet(path).head(50)
        elif suffix in (".xlsx", ".xls"):
            df = pd.read_excel(path, nrows=50)
        elif suffix == ".jsonl":
            df = pd.read_json(path, lines=True, nrows=50)
        else:
            df = pd.read_json(path).head(50)
        return [str(c) for c in df.columns], {str(c): str(t) for c, t in df.dtypes.items()}
    except Exception:
        return None
