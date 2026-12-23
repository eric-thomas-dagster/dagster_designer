"""Facts put straight into the planner's prompt so it doesn't spend turns looking them up.

Every lookup is a full model turn (a few seconds each, plus the CLI run). Profiling the AI bar showed most plans doing
the same ones: `schema` for the likely components, and reading the defs.yaml of the steps already on the canvas.
"""
import asyncio
import json
import re
from pathlib import Path
from typing import Any

# Used by most plans whatever the wording, and often missed by keyword search ("every weekday at 7" doesn't say cron).
CORE_COMPONENTS = (
    "polars_pipeline", "data_cleansing", "dataframe_from_csv", "cron_schedule", "metric_threshold_alert",
    "enhanced_data_quality_checks",
)
MAX_SCHEMAS = 14
FIELD_DESC_CHARS = 150
NESTED_DESC_CHARS = 900  # lists/objects: the description is the only place their shape is written down
CONFIG_CHARS = 4000
# Shapes the schema doesn't spell out, where plans went wrong.
HINTS = {
    "enhanced_data_quality_checks": "put every check under the asset it is for: assets: {<asset name>: {null_check: [{columns: [c]}], "
                                    "uniqueness_check: [{columns: [c], max_duplicates: 0}]}}",
}
_SECRET_KEY = re.compile(r"password|passwd|secret|token|api_?key|private_?key|connection_string|credential", re.IGNORECASE)


def search_text(task: str, existing_assets: list[dict[str, Any]] | None) -> str:
    """The request without the names of existing assets: "sales_2024" otherwise fills the candidates with Salesforce."""
    text = task
    for name in sorted({str(a.get("name") or "") for a in existing_assets or []}, key=len, reverse=True):
        if len(name) > 2:
            text = re.sub(rf"(?<![A-Za-z0-9]){re.escape(name)}(?![A-Za-z0-9])", " ", text, flags=re.IGNORECASE)
    return text if text.strip() else task


def _nested(spec: dict[str, Any]) -> str:
    """The fields inside an object (or a list of objects), e.g. an email target's to / from_addr / smtp_host."""
    items = spec.get("items")
    props = spec.get("properties") or (items.get("properties") if isinstance(items, dict) else None)
    if not isinstance(props, dict) or not props:
        return ""
    bits = []
    for n, p in props.items():
        p = p if isinstance(p, dict) else {}
        enum = p.get("enum")
        kind = "|".join(map(str, enum[:8])) if isinstance(enum, list) and enum else str(p.get("type") or "any")
        bits.append(f"{n}: {kind}{' required' if p.get('required') else ''}")
    return " {" + ", ".join(bits) + "}"


def _field_line(name: str, spec: dict[str, Any]) -> str:
    kind = spec.get("type") or "any"
    bits = [str(kind)]
    if spec.get("required"):
        bits.append("required")
    enum = spec.get("enum")
    if isinstance(enum, list) and enum:
        bits.append("one of " + "|".join(str(v) for v in enum[:12]))
    desc = " ".join(str(spec.get("description") or "").split())
    limit = FIELD_DESC_CHARS if kind in ("string", "boolean", "number", "integer") else NESTED_DESC_CHARS
    if len(desc) > limit:
        desc = desc[:limit].rstrip() + "…"
    return f"  {name} ({', '.join(bits)}){_nested(spec)}{': ' + desc if desc else ''}"


def render_schemas(schemas: dict[str, dict[str, Any]]) -> str:
    """Compact field lists, with fields most components share (owners, tags, partitions, ...) given once by name."""
    from .genie_service import _compute_common_schema_fields

    common = set(_compute_common_schema_fields({k: {"attributes": v} for k, v in schemas.items()}, min_frequency=0.5))
    common -= {"asset_name", "upstream_asset_key", "upstream_asset_keys", "description"}
    out = []
    if common:
        out.append("Optional fields most of these also accept: " + ", ".join(sorted(common)))
    for cid, props in schemas.items():
        lines = [_field_line(n, s) for n, s in props.items() if isinstance(s, dict) and (n not in common or s.get("required"))]
        hint = f"  NOTE: {HINTS[cid]}\n" if cid in HINTS else ""
        out.append(f"{cid}\n{hint}" + "\n".join(lines))
    return "\n".join(out)


async def load_schemas(ids: list[str], by_id: dict[str, dict[str, Any]], project_dir: Path | None) -> dict[str, dict[str, Any]]:
    """{component id: {field: spec}}, from the project's installed library (what the install checks against), else online."""
    found: dict[str, dict[str, Any]] = {}

    def installed() -> None:
        from ..api.templates_registry import installed_component_schema_props

        for cid in ids:
            props = installed_component_schema_props(project_dir, cid, None) if project_dir else None
            if props:
                found[cid] = props

    try:
        await asyncio.to_thread(installed)
    except Exception as e:  # best effort: the planner can still run `schema` itself
        print(f"[planner facts] couldn't read installed schemas: {e}")
    urls = {c: by_id[c]["schema_url"] for c in ids if c not in found and by_id.get(c, {}).get("schema_url")}
    if urls:
        from .genie_service import _fetch_schemas_bulk

        try:
            for cid, schema in (await asyncio.wait_for(_fetch_schemas_bulk(urls), 6)).items():
                props = (schema or {}).get("properties") or (schema or {}).get("attributes")
                if isinstance(props, dict) and props:
                    found[cid] = props
        except Exception as e:
            print(f"[planner facts] couldn't fetch schemas: {e}")
    return {c: found[c] for c in ids if c in found}


def _masked(value: Any, key: str = "") -> Any:
    if isinstance(value, dict):
        return {k: _masked(v, str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [_masked(v, key) for v in value]
    if isinstance(value, str) and _SECRET_KEY.search(key) and not key.endswith(("env_var", "env")) and "env" not in value.lower():
        return "(hidden)"
    return value


def current_config(components: list[Any]) -> str:
    """What each step on the canvas is set to now, so an edit doesn't start with reading its defs.yaml."""
    lines = []
    for c in components:
        attrs = _masked(dict(getattr(c, "attributes", None) or {}))
        lines.append(f"- {attrs.get('asset_name') or getattr(c, 'id', '')} ({getattr(c, 'component_type', '')}): "
                     + json.dumps(attrs, ensure_ascii=False, default=str))
        if sum(map(len, lines)) > CONFIG_CHARS:
            lines[-1] = lines[-1][:600] + "…"
            lines.append("(more steps not shown; read their defs.yaml if you need them)")
            break
    return "\n".join(lines)


async def facts_block(candidate_ids: list[str], by_id: dict[str, dict[str, Any]], pool_ids: set[str],
                      project_dir: Path | None, project_id: str | None) -> str:
    from .genie_plan_fixes import _components

    ids = [i for i in dict.fromkeys([*CORE_COMPONENTS, *candidate_ids]) if i in pool_ids][:MAX_SCHEMAS]
    schemas = await load_schemas(ids, by_id, project_dir)
    parts = []
    config = current_config(_components(project_id))
    if config:
        parts.append(f"CURRENT SETTINGS of the steps already in the project:\n{config}")
    if schemas:
        parts.append("COMPONENT FIELDS (read from the real schemas; do NOT run `schema` or `info` for these):\n" + render_schemas(schemas))
    return "\n\n".join(parts)
