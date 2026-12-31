"""The settings of a library step while a new project's packages are still being installed.

A first project takes a minute or more to install, and nobody should wait for that to say which file they mean. What the
library publishes about each step (its `schema.json`) is enough for the form. Saving still waits for the packages.
"""
import httpx

from ..core import offline_bundle
from ..models.component import ComponentSchema

PREFIX = "dagster_community_components."
_published: dict[str, dict] = {}


async def _entry(**wanted):
    from ..api.templates_registry import get_manifest
    [(field, value)] = wanted.items()
    return next((c for c in (await get_manifest()).components if getattr(c, field, None) == value), None)


async def _read(url: str) -> dict | None:
    if url not in _published:
        try:
            async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
                found = (await client.get(url)).raise_for_status().json()
        except (httpx.HTTPError, ValueError):
            found = offline_bundle.snapshot_json(url)
        if not isinstance(found, dict) or not isinstance(found.get("attributes"), dict):
            return None
        _published[url] = found
    return _published[url]


async def type_of(component_id: str) -> str | None:
    """The step's type, when its form can be shown before it is installed."""
    entry = await _entry(id=component_id)
    kind = getattr(entry, "component_type", None) if entry else None
    if not isinstance(kind, str) or not kind.startswith(PREFIX):
        return None
    return kind if await _read(entry.schema_url) else None


async def form_of(component_type: str) -> ComponentSchema | None:
    entry = await _entry(component_type=component_type) if component_type.startswith(PREFIX) else None
    said = await _read(entry.schema_url) if entry else None
    if not said:
        return None
    from ..api.components import _normalize_json_schema_for_ui
    settings = {name: _normalize_json_schema_for_ui(dict(field), {}) for name, field in said["attributes"].items()}
    schema = {k: v for k, v in said.items() if k.startswith("x-")}
    schema.update(type="object", properties=settings, required=[n for n, f in said["attributes"].items() if f.get("required") is True])
    return ComponentSchema(name=component_type.split(".")[-1], type=component_type, module="project", category="custom",
                           description=said.get("description"), icon="package", schema=schema)
