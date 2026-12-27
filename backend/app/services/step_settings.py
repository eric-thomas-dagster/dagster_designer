"""Tells whether a step's settings are still the ones its last run used."""
import hashlib
import json

# What a step is called and filed under doesn't change what it makes.
_LOOKS_ONLY = {"description", "group_name", "owners", "tags", "kinds", "label", "asset_tags"}


def fingerprint(project, asset_key: str) -> str | None:
    """Changes with the settings of the step that makes `asset_key`. None when no step of the project's list makes it."""
    node = next((n for n in project.graph.nodes if (n.data or {}).get("asset_key", n.id) == asset_key), None)
    step = next((c for c in project.components if node and c.id == (node.data or {}).get("component_id")), None)
    if step is None:
        return None
    used = {k: v for k, v in (step.attributes or {}).items() if k not in _LOOKS_ONLY and v not in (None, "", [], {})}
    return hashlib.sha256(json.dumps(used, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]
