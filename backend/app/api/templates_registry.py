"""API endpoints for community component templates."""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
import asyncio
import httpx
import yaml
import json
import re
import subprocess
import os
import time
from pathlib import Path
from typing import Any, List, Optional

from ..services.project_service import project_service
from ..core.uv_binary import find_uv_binary, env_with_bundled_uv_on_path, project_subprocess_env
from ..services.genie_service import fetch_manifest
from ..core import offline_bundle
from ..services import branding, system_tools
from ..services.local_only import local_only

router = APIRouter(prefix="/templates", tags=["templates"])

MANIFEST_URL = "https://raw.githubusercontent.com/eric-thomas-dagster/dagster-component-templates/main/manifest.json"

# Per-project lock serializing install_component_via_cli's uv-add-
# triggering steps (the CLI's own internal `uv add` for the component's
# requirements.txt, plus this endpoint's own safety-net requirements.txt
# install below). Both mutate the SAME shared pyproject.toml/uv.lock for
# the whole project -- two installs for the same project landing
# concurrently (e.g. applyGeniePicks.ts applying a multi-pick Agent
# Builder plan, now fired in parallel instead of one at a time) would
# otherwise race on that file with no coordination at all. Mirrors the
# same per-project-lock pattern designer_loc_service.py already uses for
# its own concurrent-write hazards.
_install_locks: dict[str, "asyncio.Lock"] = {}


def _install_lock_for(project_id: str) -> "asyncio.Lock":
    return _install_locks.setdefault(project_id, asyncio.Lock())

# Common attribute-name-variant aliases we can rewrite silently instead of
# dropping -- LLMs love to guess plausible-but-wrong field names (`path`
# instead of `file_path`, plural `upstream_asset_keys` instead of singular
# `upstream_asset_key`). Shared by install_component_via_cli (create) and
# update_component_instance_attributes (edit) -- was duplicated verbatim in
# both until a fix to one silently stopped applying to the other.
ATTRIBUTE_ALIAS_MAP = {
    'path': 'file_path',
    'upstream_asset_keys': 'upstream_asset_key',
    'upstream_asset_key': 'upstream_asset_keys',  # reverse direction
    'output_path': 'file_path',
    'input_asset': 'upstream_asset_key',
}


def merge_plan_attributes(component_id: str, attributes: dict, allowed_keys: "set | None", schema_props: dict,
                          base: "dict | None" = None) -> "tuple[dict, list]":
    """Fit a caller's (usually an AI plan's) attributes to the component's schema: keep known keys (reshaped to the
    declared type), rewrite common wrong names via ATTRIBUTE_ALIAS_MAP, drop the rest. With no schema
    (allowed_keys None) the caller is trusted. Returns (merged, dropped keys)."""
    merged: dict = dict(base or {})
    dropped: list = []
    for k, v in attributes.items():
        if allowed_keys is None:
            merged[k] = v
            continue
        if k == "defs_state" and k in allowed_keys and isinstance(v, dict):  # Dagster's own setting; the schemas call it text
            merged[k] = v
            continue
        if k in allowed_keys:
            if k == "assets" and component_id == "enhanced_data_quality_checks":
                v = normalize_data_quality_assets(v)
            v, type_ok = coerce_to_schema(schema_props.get(k), v)
            if not type_ok:
                print(f"[CLI Install] '{k}'={v!r} doesn't fit the schema type for {component_id}; dropping it", flush=True)
                dropped.append(k)
                continue
            merged[k] = v
            continue
        aliased = ATTRIBUTE_ALIAS_MAP.get(k)
        if aliased and aliased in allowed_keys:
            v, shape_ok = coerce_alias_value(aliased, v)
            if shape_ok:
                v, shape_ok = coerce_to_schema(schema_props.get(aliased), v)
            if not shape_ok:
                dropped.append(k)
                continue
            merged[aliased] = v
            print(f"[CLI Install] Aliased attribute '{k}' → '{aliased}' for {component_id}")
            continue
        dropped.append(k)
    # File steps default to "no such file: carry on with an empty table", so a mistyped path gave a green run with no rows.
    # The add-a-step form makes the same choice (ComponentConfigModal.tsx).
    if "fail" in ((schema_props.get("on_missing_file") or {}).get("enum") or []):
        merged.setdefault("on_missing_file", "fail")
    # A few rows are kept with each run, so a result can be looked at where it can't be read again (a warehouse, Dagster+).
    if "include_preview_metadata" in schema_props:
        merged.setdefault("include_preview_metadata", True)
    # A copy that doesn't open the files has no rows to show, and versions of the library up to 0.10.346 refuse to load with it.
    if component_id == "object_store_copy_asset" and not (merged.get("dest_format") or merged.get("dest_table")):
        merged.pop("include_preview_metadata", None)
    return merged, dropped


def installed_component_schema_props(project_dir: Path, component_id: str, component_type: "str | None") -> "dict | None":
    """The attribute schema of a community component from the project's own installed package (or a vendored copy):
    {field: spec}. No `dg` run -- the schema.json ships next to the component. None when it can't be found."""
    candidates: list[Path] = []
    for pattern in (".venv/lib/python*/site-packages", ".venv/Lib/site-packages"):
        for sp in project_dir.glob(pattern):
            pkg = sp / "dagster_community_components"
            candidates += sorted(pkg.glob(f"assets/*/{component_id}/schema.json"))
            candidates += sorted(pkg.glob(f"*/{component_id}/schema.json"))
    candidates += list(project_dir.glob(f"src/*/components/{component_id}/schema.json"))
    if not candidates and component_type:
        from ..services.asset_introspection_service import find_installed_component_schema
        found = find_installed_component_schema(project_dir, component_type)
        if found:
            candidates.append(found)
    for c in candidates:
        try:
            schema = json.loads(c.read_text(encoding="utf-8"))
        except Exception:
            continue
        props = schema.get("properties") or schema.get("attributes")
        if isinstance(props, dict) and props:
            return props
    return None


def package_requirements_path(project_dir: Path, component_id: str) -> Path | None:
    """The requirements.txt a community component ships inside the installed dagster_community_components package."""
    for pattern in (".venv/lib/python*/site-packages", ".venv/Lib/site-packages"):
        for sp in project_dir.glob(pattern):
            pkg = sp / "dagster_community_components"
            # assets/<category>/<id>/, but checks/sensors/jobs sit directly under their own folder.
            hits = sorted(pkg.glob(f"assets/*/{component_id}/requirements.txt")) + sorted(pkg.glob(f"*/{component_id}/requirements.txt"))
            if hits:
                return hits[0]
    return None


def normalize_data_quality_assets(value):
    """Reshape the `assets` attribute of enhanced_data_quality_checks the way its models require. An AI plan
    writes the natural flat shape (`uniqueness_check: [{column: id}]`, `null_check: [{column: id}]`,
    `range_check: [{column: price, min_value: 0}]`), which fails the component's validation (it wants
    `columns: [...]` lists) and takes the whole project down on load."""
    if not isinstance(value, dict):
        return value
    per_column_keys = {"uniqueness_check": ("max_duplicates", "max_duplicate_pct"),
                       "range_check": ("min_value", "max_value", "target_value", "tolerance_pct", "tolerance_check_type")}
    out: dict = {}
    for asset, checks in value.items():
        if not isinstance(checks, dict):
            out[asset] = checks
            continue
        new_checks: dict = {}
        for ctype, entries in checks.items():
            if not isinstance(entries, list) or ctype not in ("uniqueness_check", "null_check", "range_check"):
                new_checks[ctype] = entries
                continue
            fixed = []
            for e in entries:
                if not isinstance(e, dict):
                    fixed.append(e)
                    continue
                e = dict(e)
                col = e.pop("column", None)
                cols = e.get("columns")
                if ctype == "null_check":
                    if cols is None and col is not None:
                        e["columns"] = [col]
                elif cols is None and col is not None:
                    spec = {"column": col}
                    for k in per_column_keys[ctype]:
                        if k in e:
                            spec[k] = e.pop(k)
                    e["columns"] = [spec]
                elif isinstance(cols, list):
                    e["columns"] = [{"column": c} if isinstance(c, str) else c for c in cols]
                    if col is not None:
                        e["columns"].insert(0, {"column": col})
                fixed.append(e)
            new_checks[ctype] = fixed
        out[asset] = new_checks
    return out


def coerce_alias_value(target_key: str, value):
    """Reshape a value being moved to an aliased key. The singular/plural upstream aliases differ in
    SHAPE, not just name: an AI plan's `upstream_asset_keys: ['generated_orders']` landed on
    `upstream_asset_key` (a string field) as a list, which failed validation and took the whole
    project down. Returns (value, ok); ok is False when the value can't be expressed in the target
    (a multi-element list for a single-key field)."""
    if target_key.endswith('_keys'):
        return ([value] if isinstance(value, str) else value), True
    if target_key.endswith('_key') and isinstance(value, (list, tuple)):
        return (value[0], True) if len(value) == 1 else (value, False)
    return value, True


def coerce_to_schema(prop: dict | None, value):
    """Reshape `value` to the declared JSON-schema type of `prop` where that is unambiguous, so an AI plan
    or a hand-built request can't write a shape the component's own validation rejects (which takes the
    WHOLE project down on load). Returns (value, ok); ok=False means it can't be expressed in that type
    (the caller drops the field and reports it instead of writing something broken)."""
    if not isinstance(prop, dict) or value is None:
        return value, True
    t = prop.get('type')
    types = [x for x in (t if isinstance(t, list) else [t]) if x and x != 'null']
    if not types or any(x == 'object' and isinstance(value, dict) for x in types):
        return value, True
    enum = [e for e in (prop.get('enum') or []) if e is not None]
    if enum and isinstance(value, str) and value not in enum:
        return value, False
    t = types[0]
    if t == 'string':
        if isinstance(value, str): return value, True
        if isinstance(value, (list, dict)) and 'JSON' in (prop.get('description') or ''):
            # the component takes the JSON TEXT of a structure (e.g. a list of ops) -- serialize it
            import json as _json
            return _json.dumps(value), True
        if isinstance(value, (list, tuple)) and 'explicit key list' in (prop.get('description') or ''):
            return list(value), True  # it also takes a list of assets, which says exactly which ones
        if isinstance(value, (list, tuple)):
            return (str(value[0]), True) if len(value) == 1 and not isinstance(value[0], (dict, list)) else (value, False)
        if isinstance(value, bool): return ('true' if value else 'false'), True
        if isinstance(value, (int, float)): return str(value), True
        return value, False
    if t == 'array':
        if isinstance(value, (list, tuple)): return list(value), True
        if isinstance(value, str): return ([value] if value.strip() else []), True
        return value, False
    if t == 'integer':
        if isinstance(value, bool): return value, False
        if isinstance(value, int): return value, True
        if isinstance(value, float) and value.is_integer(): return int(value), True
        if isinstance(value, str):
            try: return int(value.strip()), True
            except ValueError: return value, False
        return value, False
    if t == 'number':
        if isinstance(value, bool): return value, False
        if isinstance(value, (int, float)): return value, True
        if isinstance(value, str):
            try: return float(value.strip()), True
            except ValueError: return value, False
        return value, False
    if t == 'boolean':
        if isinstance(value, bool): return value, True
        if isinstance(value, str) and value.strip().lower() in ('true', 'false'):
            return value.strip().lower() == 'true', True
        return value, False
    if t == 'object':
        return value, isinstance(value, dict)
    return value, True


def detect_project_structure(project_dir: Path, project_name_sanitized: str):
    """
    Detect the actual project structure and return paths to key directories.

    Returns:
        tuple: (base_dir, actual_module_name, use_src_layout, defs_dir, components_dir)
    """
    use_src_layout = False
    base_dir = None
    actual_module_name = None

    # First, check for src/ layout (preferred for dg-scaffolded projects)
    src_root = project_dir / "src"
    if src_root.exists() and src_root.is_dir():
        # Find Python modules in src/ (directories with __init__.py and definitions.py)
        for item in src_root.iterdir():
            if item.is_dir() and not item.name.startswith('.') and not item.name.startswith('__'):
                init_file = item / "__init__.py"
                defs_file = item / "definitions.py"
                defs_dir = item / "defs"

                # This is a valid Dagster module if it has __init__.py and either definitions.py or defs/ directory
                if init_file.exists() and (defs_file.exists() or defs_dir.exists()):
                    base_dir = item
                    actual_module_name = item.name
                    use_src_layout = True
                    break

    # If no src/ layout found, check for flat layout
    if not base_dir:
        # Try the sanitized project name first
        flat_dir = project_dir / project_name_sanitized
        if flat_dir.exists() and (flat_dir / "defs").exists():
            base_dir = flat_dir
            actual_module_name = project_name_sanitized
            use_src_layout = False
        else:
            # Scan project root for any directory with defs/ subdirectory
            for item in project_dir.iterdir():
                if item.is_dir() and not item.name.startswith('.') and item.name not in ['src', 'tests', '.venv', '__pycache__']:
                    defs_dir = item / "defs"
                    init_file = item / "__init__.py"
                    if defs_dir.exists() and init_file.exists():
                        base_dir = item
                        actual_module_name = item.name
                        use_src_layout = False
                        break

    # If still no base directory found, raise an error
    if not base_dir or not actual_module_name:
        raise ValueError(f"Could not detect project structure in {project_dir}")

    defs_dir = base_dir / "defs"
    components_dir = base_dir / "components"

    return base_dir, actual_module_name, use_src_layout, defs_dir, components_dir


class ComponentTemplate(BaseModel):
    """Community component template metadata."""
    id: str
    name: str
    category: str
    component_type: Optional[str] = None  # what defs.yaml says; tells a step's form which entry is its connection
    summary: Optional[str] = None  # the plain one-line text for its card
    description: str
    version: str = "0.0.0"  # Manifest drifted — many entries no longer publish a version
    author: str = "community"
    path: str
    tags: List[str] = []
    dependencies: Any = {}  # Manifest drifted: sometimes dict, sometimes list
    readme_url: str
    component_url: str
    schema_url: Optional[str] = None  # Optional - not all components have schema.json
    example_url: str
    requirements_url: Optional[str] = None
    manifest_url: Optional[str] = None
    icon: Optional[str] = "Package"  # Lucide icon name for visual identification
    supports_partitions: Optional[bool] = False  # Whether the component supports partitioned assets
    validation: Optional[dict] = None  # New: validation rules from manifest
    agent_hints: Optional[dict] = None  # New: hints for LLM agents
    # Dagster primitives the component creates when loaded. Optional
    # per-manifest — Designer degrades to schema-field heuristics when
    # absent. Values: asset | multi_asset | asset_check | job |
    # schedule | sensor | resource | io_manager | partitions_def | other.
    produces: Optional[List[str]] = None
    # New: business-domain grouping for ingestion/source/security
    # components (e.g. "crm-sales", "finance-hr", "security",
    # "cloud-storage") — lets the Add Data picker group by what the
    # source actually IS to a business user, instead of guessing from an
    # id/name regex. Only ~150 of 1044 components have this so far
    # (the ingestion-shaped categories); everything else is None and
    # falls back to the existing heuristic bins. Same silent-drop risk
    # as every other Pydantic-modeled manifest field here — omitting it
    # from this model would mean the field arrives from GitHub but never
    # reaches the frontend, with no error to notice by.
    vertical: Optional[str] = None
    vendor: Optional[str] = None  # the app it works with ("Slack"); the Library page filters by it
    deprecated: Any = None


class TemplateManifest(BaseModel):
    """Manifest of all available templates."""
    version: str
    repository: str
    last_updated: str
    components: List[ComponentTemplate]


class InstallComponentRequest(BaseModel):
    """Request model for installing a component."""
    project_id: str
    config: dict = {}
    # When provided, these get merged into the stub defs.yaml the CLI writes so
    # the caller (e.g. Dagster AI) can install + configure in one shot instead
    # of installing and then leaving the user to hand-edit placeholder values.
    attributes: Optional[dict] = None
    # Optional override for the defs.yaml directory name — useful when a single
    # component_id is being installed multiple times (each instance needs its
    # own defs/<name>/ directory).
    instance_name: Optional[str] = None
    # Explicit "template-only" flag from callers like the Add Data dialog and
    # the Library palette that want to install the component TEMPLATE without
    # dropping a demo instance on the graph. The existing no-attributes
    # heuristic covers this too, but the flag is unambiguous and future-proof
    # against callers that pass attributes={} for other reasons.
    template_only: bool = False
    # Only write the settings and answer at once. The caller then reads the project, and calls /undo-save with the
    # answer's `undo` when it doesn't load with them.
    check_later: bool = False
    # With template_only: answer as soon as the step's form can open, without installing the packages it needs (which can take
    # half a minute). The answer says `packages_pending`, and the caller asks again without this to have them installed.
    packages_later: bool = False
    # Set by the UI after the user agrees to upgrade a deliberately pinned dagster-community-components so a component
    # newer than the pin can be used (without it, such an install is refused with a 409 -- see ensure_package_provides).
    upgrade_package: bool = False
    # Fields whose null is a deliberate choice and must be written as `field: null` rather than dropped (the save step
    # otherwise drops None so the component's default applies). Only honoured for fields whose schema type allows
    # null, e.g. the monitor sites' `expected_band: null` = no band, where leaving it out would mean the default band.
    keep_null: List[str] = []
    # False only writes the settings, for a caller saving several components that belong together: the last one loads the
    # project, which checks them all.
    refresh: bool = True


def validate_component_config(component_dir: Path, attributes: dict, keep_null=()) -> tuple[dict, list[str]]:
    """Validate component configuration against its schema.

    Args:
        component_dir: Path to the component directory containing schema.json
        attributes: Dictionary of attribute values to validate
        keep_null: Field names whose None is intentional: written as null when the schema allows null for that
            field, instead of being dropped like other empty values.

    Returns:
        Tuple of (cleaned_attributes, validation_errors)
    """
    schema_file = component_dir / "schema.json"
    validation_errors = []
    cleaned_attributes = {}

    # If no schema file exists, return attributes as-is
    if not schema_file.exists():
        return attributes, []

    try:
        with open(schema_file, 'r') as f:
            schema = json.load(f)
    except Exception as e:
        return attributes, [f"Failed to load schema: {str(e)}"]

    # Get properties and required fields from schema
    # Support both JSON Schema format ('properties') and custom format ('attributes')
    properties = schema.get('properties', schema.get('attributes', {}))
    required_fields = schema.get('required', [])

    print(f"[Validation] Found {len(properties)} properties in schema")
    print(f"[Validation] Validating {len(attributes)} attributes")

    # Check if attributes is empty when component has required fields
    if required_fields and not attributes:
        validation_errors.append(f"Component requires configuration for fields: {', '.join(required_fields)}")
        return cleaned_attributes, validation_errors

    # Validate each attribute
    for key, value in attributes.items():
        if key not in properties:
            # Unknown field - include it but warn
            print(f"[Validation] Unknown field '{key}' - including as-is")
            cleaned_attributes[key] = value
            continue

        prop = properties[key]
        prop_type = prop.get('type')
        print(f"[Validation] Validating field '{key}' of type '{prop_type}'")

        # Handle None values (but preserve empty strings as valid values)
        if value is None:
            # Check if field is required
            if key in required_fields:
                validation_errors.append(f"Required field '{key}' cannot be None")
                continue

            # A deliberate null (e.g. expected_band: null = band off) on a field that accepts null is kept.
            if key in keep_null and _schema_allows_null(prop):
                cleaned_attributes[key] = None
                continue

            # For optional fields, check if there's a default
            if 'default' in prop:
                # Skip field to use default value
                continue

            # For optional fields without defaults, skip None values
            continue

        # An optional enum field left on the blank "Select..." option arrives as '' -- treat it as unset
        # (writing `field: ''` would fail the component's Literal[...] validation on load).
        if value == '' and prop.get('enum') and key not in required_fields:
            continue

        # Enum fields: reject values outside the declared options with a clear message
        if prop.get('enum') and value != '' and value not in [e for e in prop['enum'] if e is not None]:
            validation_errors.append(
                f"Field '{key}' must be one of {[e for e in prop['enum'] if e is not None]}, got: '{value}'"
            )
            continue

        # Handle required fields that are empty strings
        if value == '' and key in required_fields:
            validation_errors.append(f"Required field '{key}' cannot be empty")
            continue

        # Type validation
        if prop_type == 'integer':
            if isinstance(value, str):
                try:
                    cleaned_attributes[key] = int(value)
                except ValueError:
                    validation_errors.append(f"Field '{key}' must be an integer, got: '{value}'")
                    continue
            elif isinstance(value, int):
                cleaned_attributes[key] = value
            else:
                validation_errors.append(f"Field '{key}' must be an integer, got type: {type(value).__name__}")
                continue

        elif prop_type == 'number':
            if isinstance(value, str):
                try:
                    cleaned_attributes[key] = float(value)
                except ValueError:
                    validation_errors.append(f"Field '{key}' must be a number, got: '{value}'")
                    continue
            elif isinstance(value, (int, float)):
                cleaned_attributes[key] = value
            else:
                validation_errors.append(f"Field '{key}' must be a number, got type: {type(value).__name__}")
                continue

        elif prop_type == 'boolean':
            if isinstance(value, str):
                if value.lower() in ('true', '1', 'yes'):
                    cleaned_attributes[key] = True
                elif value.lower() in ('false', '0', 'no'):
                    cleaned_attributes[key] = False
                else:
                    validation_errors.append(f"Field '{key}' must be a boolean, got: '{value}'")
                    continue
            elif isinstance(value, bool):
                cleaned_attributes[key] = value
            else:
                validation_errors.append(f"Field '{key}' must be a boolean, got type: {type(value).__name__}")
                continue

        elif prop_type == 'array':
            if not isinstance(value, list):
                validation_errors.append(f"Field '{key}' must be an array, got type: {type(value).__name__}")
                continue
            cleaned_attributes[key] = value

        elif prop_type == 'object':
            if not isinstance(value, dict):
                validation_errors.append(f"Field '{key}' must be an object, got type: {type(value).__name__}")
                continue
            cleaned_attributes[key] = value

        else:
            # String or other types - accept as-is
            cleaned_attributes[key] = value

    # Check for missing required fields
    for required_field in required_fields:
        if required_field not in cleaned_attributes:
            validation_errors.append(f"Required field '{required_field}' is missing")

    print(f"[Validation] Returning {len(cleaned_attributes)} cleaned attributes")
    if cleaned_attributes:
        print(f"[Validation] Cleaned attribute keys: {list(cleaned_attributes.keys())}")

    return cleaned_attributes, validation_errors


def _schema_allows_null(prop: dict) -> bool:
    """True when a JSON-schema property accepts null (type list with "null", type "null", or an anyOf/oneOf branch)."""
    t = prop.get('type')
    if t == 'null' or (isinstance(t, list) and 'null' in t):
        return True
    return any(isinstance(b, dict) and _schema_allows_null(b) for b in (prop.get('anyOf') or []) + (prop.get('oneOf') or []))


@router.get("/check-instance/{project_id}/{component_id}/{instance_name}")
async def check_instance_exists(
    project_id: str,
    component_id: str,
    instance_name: str
):
    """Check if a component instance with the given name already exists."""
    try:
        # Get project
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        project_dir = project_service._get_project_dir(project)
        project_name_sanitized = project.name.replace(" ", "_").replace("-", "_")

        # Detect project structure
        try:
            base_dir, actual_module_name, use_src_layout, defs_dir, components_dir = detect_project_structure(
                project_dir, project_name_sanitized
            )
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))

        # Check if instance directory exists
        instance_dir = defs_dir / instance_name
        exists = instance_dir.exists()

        return {
            "exists": exists,
            "instance_name": instance_name,
            "component_id": component_id
        }

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to check instance: {str(e)}"
        )


_undos: dict[str, tuple] = {}


def _keep_undo(project_id: str, name: str, yaml_file: Path, before: str | None, listed_before) -> str:
    import uuid
    token = uuid.uuid4().hex
    _undos[token] = (project_id, name, yaml_file, before, yaml_file.read_text(encoding="utf-8"), listed_before)
    while len(_undos) > 200:
        _undos.pop(next(iter(_undos)))
    return token


class UndoSaveRequest(BaseModel):
    project_id: str
    token: str


@router.post("/undo-save")
async def undo_save(request: UndoSaveRequest):
    """Puts a step back to what it was before a `check_later` save. A step that was changed again since is left alone."""
    local_only(request.project_id)
    kept = _undos.pop(request.token, None)
    project = project_service.get_project(request.project_id)
    if not kept or kept[0] != request.project_id or not project:
        raise HTTPException(status_code=404, detail="This can't be undone any more: Designer was restarted since.")
    _, name, yaml_file, before, wrote, listed_before = kept
    if not yaml_file.exists() or yaml.safe_load(yaml_file.read_text(encoding="utf-8")) != yaml.safe_load(wrote):
        return {"undone": False}
    if before is None:
        yaml_file.unlink()
        if not any(yaml_file.parent.iterdir()):
            yaml_file.parent.rmdir()
        project.components = [c for c in project.components if c.id != name]
    else:
        yaml_file.write_text(before, encoding="utf-8")
        project.components = [listed_before if c.id == name and listed_before else c for c in project.components]
    from ..services.asset_introspection_service import asset_introspection_service
    asset_introspection_service.clear_cache(project.id)
    project_service._save_project(project)
    return {"undone": True}


@router.post("/configure/{component_id}")
async def configure_component(
    component_id: str,
    request: InstallComponentRequest
):
    """Configure an installed community component by updating its YAML file."""
    local_only(request.project_id)
    await project_service.wait_until_installed(request.project_id)
    try:
        # Get project
        project = project_service.get_project(request.project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        # Route writes to the Cloud Dev workspace when it's running --
        # otherwise Dagster+ projects have no local dir to write into.
        project_dir = project_service._get_project_dir(project)
        project_name_sanitized = project.name.replace(" ", "_").replace("-", "_")

        # Detect project structure
        try:
            base_dir, actual_module_name, use_src_layout, defs_dir, components_dir = detect_project_structure(
                project_dir, project_name_sanitized
            )
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))

        component_dir = components_dir / component_id
        manifest_file = component_dir / "manifest.yaml"

        # Components installed via install-via-cli (the official
        # dagster-community-components-cli, used by Ingestions' "Add
        # source") never get a manifest.yaml -- that's a Designer-only
        # convention the upstream CLI doesn't know to write. It does leave
        # a defs.yaml stub with the canonical `type:` string though, so
        # fall back to that before giving up.
        stub_defs_file = defs_dir / component_id / "defs.yaml"

        if manifest_file.exists():
            with open(manifest_file, 'r') as f:
                manifest_data = yaml.safe_load(f)
            component_type = manifest_data.get('component_type')
        elif stub_defs_file.exists():
            stub_data = yaml.safe_load(stub_defs_file.read_text()) or {}
            component_type = stub_data.get('type')
            from ..services.component_type_resolver import resolve_component_type
            component_type = resolve_component_type(project_dir, component_id, component_type)
        else:
            # Package mode, step not used yet: nothing on disk names it, but the installed library does.
            from ..services.component_type_resolver import type_for_component_id
            component_type = await asyncio.to_thread(type_for_component_id, project_dir, component_id)
            if not component_type:
                raise HTTPException(status_code=404, detail=f"'{component_id}' isn't installed in this project")

        if not component_type:
            raise HTTPException(status_code=500, detail="Component type not found in manifest")

        # Create/update YAML config file
        # A step with a setting that is called `name` itself, such as an agent's card, says what it is called apart from that.
        instance_name = request.instance_name or request.config.get('name', component_id)

        # Renaming an existing instance: the frontend says what it used to be called (`_renamed_from`). The old
        # instance folder is moved to the new name and everything that referenced the old key is updated -- see below.
        renamed_from = request.config.get('_renamed_from')
        if renamed_from == instance_name:
            renamed_from = None

        # Extract attributes (excluding what the step is called)
        not_settings = ('_renamed_from', '_opened_with') if request.instance_name else ('name', '_renamed_from', '_opened_with')
        raw_attributes = {k: v for k, v in request.config.items() if k not in not_settings}
        in_file = {}
        try:
            in_file = yaml.safe_load((defs_dir / (renamed_from or instance_name) / "defs.yaml").read_text(encoding="utf-8")) or {}
        except (OSError, yaml.YAMLError):
            pass
        opened_with = request.config.get('_opened_with')
        if isinstance(opened_with, dict) and isinstance(in_file, dict) and isinstance(in_file.get("attributes"), dict):
            from ..services.saved_paths import keep_newer
            raw_attributes = keep_newer(raw_attributes, opened_with, in_file["attributes"], project_dir)

        print(f"[Configure] Instance name: {instance_name}")
        print(f"[Configure] Raw attributes: {json.dumps(raw_attributes, indent=2)[:500]}")

        # Validate component configuration against schema
        validated_attributes, validation_errors = validate_component_config(
            component_dir, raw_attributes, keep_null=getattr(request, "keep_null", None) or ()
        )

        print(f"[Configure] Validated attributes: {json.dumps(validated_attributes, indent=2)[:500]}")
        print(f"[Configure] Validation errors: {validation_errors}")

        if validation_errors:
            error_message = "Configuration validation failed:\n" + "\n".join(f"  - {err}" for err in validation_errors)
            print(f"[Configure] Validation errors: {error_message}")
            raise HTTPException(
                status_code=400,
                detail=error_message
            )

        # Create subdirectory for the component instance
        instance_dir = defs_dir / instance_name
        rename_old_dir: Optional[Path] = None
        rename_backup: Optional[Path] = None
        rename_touched: dict = {}
        rename_lineage_backup = None
        if renamed_from:
            from ..services.asset_rename import rewrite_references
            import shutil as _shutil, tempfile as _tempfile
            rename_old_dir = defs_dir / renamed_from
            if instance_dir.exists():
                raise HTTPException(status_code=409, detail=f"Can't rename '{renamed_from}' to '{instance_name}': an instance with that name already exists.")
            if rename_old_dir.is_dir():
                rename_backup = Path(_tempfile.mkdtemp(prefix="rename-")) / renamed_from
                _shutil.copytree(rename_old_dir, rename_backup)
                # Point everything that used the old key at the new one, THEN move the instance, so the project
                # is never loaded with a dangling reference.
                rename_touched = rewrite_references(defs_dir, renamed_from, instance_name, skip_dir=rename_old_dir)
                _shutil.rmtree(rename_old_dir)
                print(f"[Configure] Renamed '{renamed_from}' -> '{instance_name}'; updated references in {len(rename_touched)} file(s)", flush=True)
            else:
                rename_old_dir = None
            # Stored lineage / overrides keyed by the old asset
            rename_lineage_backup = (
                [__import__('copy').copy(e) for e in project.custom_lineage],
                dict(project.asset_field_overrides),
            )
            for e in project.custom_lineage:
                if e.source == renamed_from:
                    e.source = instance_name
                if e.target == renamed_from:
                    e.target = instance_name
            if renamed_from in project.asset_field_overrides:
                project.asset_field_overrides[instance_name] = project.asset_field_overrides.pop(renamed_from)
        instance_dir.mkdir(parents=True, exist_ok=True)
        yaml_file = instance_dir / "defs.yaml"

        # Captured for rollback below -- None means this is a brand-new
        # instance (delete rather than restore old content on failure).
        original_text = yaml_file.read_text(encoding="utf-8") if yaml_file.exists() else None
        was_new_instance = original_text is None
        # Undoing a rename touches other steps too, so that one is always checked right here.
        later = request.check_later and not renamed_from
        listed_before = next((c.model_copy(deep=True) for c in project.components if c.id == instance_name), None)

        if was_new_instance and not renamed_from and component_id == "agentic_pipeline":
            from ..services import agent_retries
            validated_attributes = agent_retries.for_a_new_one(project_dir, validated_attributes)

        # Use correct YAML format: type + attributes
        yaml_config = {
            "type": component_type,
            "attributes": validated_attributes,
            # What else the file says about the step (`requirements`, `post_processing`, …) isn't in the form.
            **{k: v for k, v in (in_file if isinstance(in_file, dict) else {}).items() if k not in ("type", "attributes")},
        }

        with open(yaml_file, 'w', encoding="utf-8") as f:
            yaml.dump(yaml_config, f, default_flow_style=False, sort_keys=False)

        print(f"[Configure] Updated component configuration: {yaml_file}")
        print(f"[Configure] Config: {yaml_config}")

        # Auto-regenerate assets so the new component appears immediately.
        # This is where Dagster's REAL component loading (via `dg list
        # defs`) happens -- it's stricter than validate_component_config
        # above (which only checks against schema.json and tolerates
        # unknown/extra fields), so a config that "validated" can still
        # fail here, e.g. wrong attribute names. Track the real outcome
        # instead of unconditionally reporting success, so the frontend
        # can tell the user their component saved but isn't live yet
        # instead of silently showing 0 of it anywhere.
        assets_regenerated = False
        regenerate_error = None
        try:
            from ..services.asset_introspection_service import AssetIntrospectionService
            asset_introspection_service = AssetIntrospectionService()

            # Clear cache to ensure fresh introspection includes the new component
            asset_introspection_service.clear_cache(project.id)
            print(f"[Configure] Cleared asset cache for project {project.id}")

            if request.refresh and not later:
                print(f"[Configure] Auto-regenerating assets for project {project.id}...")
                asset_nodes, asset_edges = await asset_introspection_service.get_assets_for_project_async(project)

                # Update project graph with new assets
                project.graph.nodes = asset_nodes
                project.graph.edges = asset_edges

                assets_regenerated = True
                print(f"[Configure] Successfully regenerated {len(asset_nodes)} assets")
        except Exception as e:
            regenerate_error = str(e)
            print(f"[Configure] Warning: Failed to auto-regenerate assets: {e}")
            import traceback
            traceback.print_exc()

            # Roll back rather than leave a broken defs.yaml on disk --
            # Dagster's definitions loading is all-or-nothing, so this
            # doesn't just affect this one instance, it breaks the ENTIRE
            # project until the user notices and fixes it (confirmed
            # directly, more than once, this session). Previously this
            # was left in place on the theory the user would "fix the
            # config and re-save", but that left the project unloadable
            # in the meantime.
            if was_new_instance:
                try:
                    yaml_file.unlink()
                    if not any(instance_dir.iterdir()):
                        instance_dir.rmdir()
                except Exception as cleanup_err:
                    print(f"[Configure] Warning: failed to remove broken new instance {yaml_file}: {cleanup_err}")
            else:
                yaml_file.write_text(original_text, encoding="utf-8")
            if renamed_from:
                # Undo the rename: references back to the old key, the old instance folder back, lineage back.
                try:
                    from ..services.asset_rename import restore as _restore_refs
                    import shutil as _shutil
                    _restore_refs(rename_touched)
                    if rename_backup is not None and rename_old_dir is not None and not rename_old_dir.exists():
                        _shutil.copytree(rename_backup, rename_old_dir)
                    if rename_lineage_backup:
                        project.custom_lineage, project.asset_field_overrides = rename_lineage_backup
                except Exception as undo_err:
                    print(f"[Configure] Warning: couldn't fully undo the rename of {renamed_from}: {undo_err}", flush=True)

            return {
                "success": False,
                "message": f"Component {instance_name} was NOT saved -- it would have broken the project's definitions (reverted automatically)",
                "yaml_file": str(yaml_file.relative_to(project_dir)),
                "assets_regenerated": False,
                "regenerate_error": regenerate_error,
                "components_list_warning": None,
            }

        # The component must be runnable, not just loadable: make sure its Python dependencies are installed.
        dependency_warning: Optional[str] = None
        try:
            from ..services.component_dependencies import ensure_dependencies as _ensure_cfg_deps
            async with _install_lock_for(request.project_id):
                _cfg_deps = await asyncio.to_thread(
                    _ensure_cfg_deps, project_dir, {component_id}, [(component_id, validated_attributes)])
            if _cfg_deps["failed"]:
                print(f"[Configure] Warning: could not install dependencies for {component_id}: {_cfg_deps['failed']}", flush=True)
                dependency_warning = f"Couldn't install the packages it needs, so it won't run yet: {_cfg_deps['failed']}"
        except Exception as _dep_err:
            print(f"[Configure] Warning: dependency check failed for {component_id}: {_dep_err}", flush=True)

        # Add/update this instance in project.components -- a *separate*
        # list from graph.nodes that e.g. IngestionsPanel filters on, not
        # the graph. Without this, a component installed via
        # install-via-cli shows up fine on the Assets graph but never
        # appears in any component-instance list (Ingestions, etc.) since
        # nothing else populates it.
        #
        # Deliberately its OWN try/except, run regardless of whether
        # introspection above succeeded -- these used to be coupled in the
        # SAME try block, so a transient introspection failure (a real,
        # repeatedly-seen failure mode this session) silently skipped this
        # too, leaving project.components (and the sidebar/Ingestions
        # panel) stale even though defs.yaml was already written to disk.
        #
        # Deliberately NOT using project_service.discover_components_
        # for_project here: that wipes project.components and rebuilds
        # it purely from defs.yaml files on disk, which would silently
        # drop synthetic entries with no file backing -- notably
        # DependencyGraphComponent, which is how manually-drawn custom
        # lineage edges get persisted (see genie_service.py). Just
        # append/update this one instance instead.
        components_list_warning: Optional[str] = None
        try:
            from ..models.component import ComponentInstance as _ComponentInstance
            new_instance = _ComponentInstance(
                id=instance_name,
                component_type=component_type,
                label=instance_name.replace('_', ' ').title(),
                attributes=validated_attributes,
                is_asset_factory=True,
            )
            if renamed_from:
                project.components = [c for c in project.components if c.id != renamed_from]
            existing_idx = next(
                (i for i, c in enumerate(project.components) if c.id == instance_name), None
            )
            if existing_idx is not None:
                project.components[existing_idx] = new_instance
            else:
                project.components.append(new_instance)

            from ..services import agent_asking
            agent_asking.follow(project, project_dir)
            # Save the updated project (graph updates from above, if any,
            # persist here too).
            project_service._save_project(project)
        except Exception as e:
            print(f"[Configure] Warning: could not add {instance_name} to project.components: {e}")
            components_list_warning = (
                f"Saved to disk, but couldn't add '{instance_name}' to the project's component "
                f"list -- it may not show in the sidebar until the project reloads. ({e})"
            )

        response = {
            "success": True,
            "message": (
                f"Component {instance_name} configured successfully"
                if assets_regenerated
                else f"Component {instance_name} saved, but Dagster couldn't load it yet"
            ),
            "yaml_file": str(yaml_file.relative_to(project_dir)),
            "assets_regenerated": assets_regenerated,
            "components_list_warning": components_list_warning,
            "dependency_warning": dependency_warning,
        }
        if later:
            response["undo"] = _keep_undo(request.project_id, instance_name, yaml_file, original_text, listed_before)
            # What the project's list says now, so the caller needn't read the whole project for it.
            response["component"] = next((c.model_dump() for c in project.components if c.id == instance_name), None)
        if regenerate_error:
            response["regenerate_error"] = regenerate_error
        return response

    except HTTPException:
        raise
    except Exception as e:
        import traceback
        error_details = traceback.format_exc()
        print(f"Error configuring component: {error_details}")
        raise HTTPException(
            status_code=500,
            detail=f"Error configuring component: {str(e)}"
        )


def _project_dir_or_404(project_id: str) -> Path:
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    return project_dir if project_dir.is_absolute() else project_dir.resolve()


@router.get("/library-version/{project_id}")
async def get_library_version(project_id: str, releases: bool = False):
    """The project's installed version of Eric's component library vs the latest release, the catalog components the
    installed version lacks, and (with `releases=true`) what each newer release added or changed. Best-effort: offline
    or rate-limited lookups leave fields empty rather than failing."""
    from ..services import library_versions as lv
    project_dir = _project_dir_or_404(project_id)
    try:
        components = (await fetch_manifest()).get("components", [])
    except Exception:
        components = []
    status = await lv.version_status(project_dir, components, with_releases=releases)
    from ..services.component_dependencies import package_pin
    status["pin"] = package_pin(project_dir)
    return status


async def _latest_library_release(at_least: str | None = None) -> str | None:
    """The newest dagster-community-components release (cached; the last one seen when offline), for moving a pin."""
    from ..services import library_versions as lv
    try:
        return ((await lv.pypi_info(at_least)) or {}).get("latest")
    except Exception:
        return None


@router.post("/library-version/{project_id}/upgrade", dependencies=[Depends(local_only)])
async def upgrade_library_version(project_id: str):
    """Upgrade the project's dagster-community-components to the latest release (the same `uv add` path a component
    install uses when the package lacks it). A `==` pin is moved to the latest release, so the project stays pinned.
    A version the project doesn't load with is taken out again, and the answer says why."""
    from ..services import library_upgrade, library_versions as lv
    project_dir = _project_dir_or_404(project_id)
    before = lv.installed_version(project_dir)
    latest = ((await lv.pypi_info()) or {}).get("latest")
    async with _install_lock_for(project_id):
        done = await library_upgrade.upgrade(project_service.get_project(project_id), project_dir, latest)
    if not done["ok"]:
        raise HTTPException(status_code=409 if done.get("undone") else 500, detail={"message": done["error"], "details": done.get("details")})
    return {"success": True, "previous": before, "installed": lv.installed_version(project_dir), "latest": latest}


@router.get("/installed/{project_id}")
async def get_installed_components(project_id: str):
    """Get list of installed community components for a project."""
    try:
        # Get project
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        project_dir = project_service._get_project_dir(project)
        project_name_sanitized = project.name.replace(" ", "_").replace("-", "_")

        # Detect project structure
        try:
            base_dir, actual_module_name, use_src_layout, defs_dir, components_dir = detect_project_structure(
                project_dir, project_name_sanitized
            )
        except ValueError:
            # No valid project structure found, return empty list
            return {"components": []}

        # Check if components directory exists
        if not components_dir.exists():
            return {"components": []}

        # Scan for installed components
        installed_components = []
        for item in components_dir.iterdir():
            if item.is_dir() and not item.name.startswith('_') and not item.name.startswith('.'):
                # Check if it has a manifest.yaml
                manifest_file = item / "manifest.yaml"
                if manifest_file.exists():
                    try:
                        with open(manifest_file, 'r') as f:
                            manifest_data = yaml.safe_load(f)

                        # Get component type from the manifest
                        component_type = manifest_data.get('component_type', '')

                        installed_components.append({
                            "id": item.name,
                            "name": manifest_data.get('name', item.name.replace('_', ' ').title()),
                            "description": manifest_data.get('description', ''),
                            "component_type": component_type,
                            "category": manifest_data.get('category', 'community'),
                            "version": manifest_data.get('version', '1.0.0'),
                            "icon": manifest_data.get('icon', ''),
                        })
                    except Exception as e:
                        print(f"Warning: Could not read manifest for {item.name}: {e}")

        return {"components": installed_components}

    except HTTPException:
        raise
    except Exception as e:
        import traceback
        error_details = traceback.format_exc()
        print(f"Error fetching installed components: {error_details}")
        raise HTTPException(
            status_code=500,
            detail=f"Error fetching installed components: {str(e)}"
        )


@router.get("/installed/{project_id}/{component_id}/schema")
async def get_installed_component_schema(project_id: str, component_id: str):
    """Get the schema for an installed community component."""
    try:
        # Get project
        project = project_service.get_project(project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        project_dir = project_service._get_project_dir(project)
        project_name_sanitized = project.name.replace(" ", "_").replace("-", "_")

        # Detect project structure
        try:
            base_dir, actual_module_name, use_src_layout, defs_dir, components_dir = detect_project_structure(
                project_dir, project_name_sanitized
            )
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))

        # Find the component
        component_dir = components_dir / component_id
        if not component_dir.exists():
            raise HTTPException(status_code=404, detail=f"Component {component_id} not found")

        # Read schema.json
        schema_file = component_dir / "schema.json"
        if not schema_file.exists():
            raise HTTPException(status_code=404, detail="Schema file not found")

        with open(schema_file, 'r') as f:
            schema = json.load(f)

        return schema

    except HTTPException:
        raise
    except Exception as e:
        import traceback
        error_details = traceback.format_exc()
        print(f"Error fetching component schema: {error_details}")
        raise HTTPException(
            status_code=500,
            detail=f"Error fetching component schema: {str(e)}"
        )


# Manifest fetch + full per-component Pydantic validation (~900 entries)
# is real, repeated work for content that changes rarely -- cached here so
# get_component_details/install_component's own internal calls to
# get_manifest() (just to look up ONE entry by id) don't each force a
# fresh live GitHub round trip + full revalidation. The frontend's own
# React Query cache (staleTime 5min/Infinity on 'community-templates-
# manifest') already dedupes repeat calls WITHIN one browser session, but
# every fresh app launch and every one of those internal server-side calls
# still paid for this independently before.
_manifest_cache: tuple[float, "TemplateManifest"] | None = None
_MANIFEST_CACHE_TTL_SECONDS = 300


_manifest_refresh: "asyncio.Task | None" = None


@router.get("/manifest")
async def get_manifest() -> TemplateManifest:
    """The component templates manifest from GitHub, stale-while-revalidate: a stale cached copy is returned at once
    and refreshed in the background, so only the very first request after startup waits on the 3 MB download (and
    warm_manifest_cache, run at startup, usually takes that one too). Concurrent cold callers share one fetch."""
    import time as _time
    cached = _manifest_cache
    if cached is not None:
        if (_time.time() - cached[0]) >= _MANIFEST_CACHE_TTL_SECONDS:
            _start_manifest_refresh()
        return cached[1]
    return await asyncio.shield(_start_manifest_refresh())


def _start_manifest_refresh() -> "asyncio.Task":
    global _manifest_refresh
    if _manifest_refresh is None or _manifest_refresh.done():
        _manifest_refresh = asyncio.create_task(_fetch_manifest_uncached())
        # A background refresh that fails keeps the old copy; read the exception so asyncio doesn't log it as unseen.
        _manifest_refresh.add_done_callback(lambda t: t.cancelled() or t.exception())
    return _manifest_refresh


async def warm_manifest_cache() -> None:
    """Startup hook: fetch the catalog before the first Add data click needs it."""
    try:
        await _start_manifest_refresh()
    except Exception as e:  # noqa: BLE001 -- the next request retries
        print(f"[catalog] startup warm-up failed: {e}", flush=True)


async def _fetch_manifest_uncached() -> TemplateManifest:
    """Fetch the component templates manifest from GitHub and cache it."""
    global _manifest_cache
    import time as _time
    source = "live"
    try:
        try:
            async with httpx.AsyncClient() as client:
                # No explicit cache-busting headers -- this endpoint now has
                # its own short TTL cache above, so there's no need to also
                # defeat GitHub's own CDN caching on every cold fetch.
                response = await client.get(MANIFEST_URL, timeout=10.0)
                response.raise_for_status()
                data = response.json()
        except httpx.HTTPError as fetch_error:
            print(f"[catalog] GitHub manifest fetch failed ({type(fetch_error).__name__}: {fetch_error}); using the bundled catalog", flush=True)
            # GitHub unreachable: the desktop app ships the catalog that matches its bundled library wheel. Cached only
            # briefly (see below), so the live catalog comes back soon after the network does.
            data = offline_bundle.snapshot_manifest()
            if data is None:
                raise
            source = "bundled"

        # Components that shouldn't be surfaced in the UI.
        # dependency_graph is an internal fallback we use to persist manual
        # graph edges — users should use each component's own upstream fields
        # (upstream_asset_keys, left_asset_key, etc.) instead.
        HIDDEN_IDS = {"dependency_graph"}

        # Validate components individually to gracefully handle invalid entries
        valid_components = []
        invalid_components = []

        for component_data in data.get('components', []):
            if component_data.get('id') in HIDDEN_IDS:
                continue
            try:
                # Validate individual component
                component = ComponentTemplate(**component_data)
                valid_components.append(component)
            except Exception as e:
                # Log warning but don't fail entire manifest
                component_id = component_data.get('id', 'unknown')
                print(f"[WARNING] Invalid component '{component_id}' in manifest: {str(e)}")
                invalid_components.append({
                    'id': component_id,
                    'error': str(e)
                })

        # Log summary if any components were invalid
        if invalid_components:
            print(f"[WARNING] Filtered out {len(invalid_components)} invalid components from manifest:")
            for invalid in invalid_components:
                print(f"  - {invalid['id']}: {invalid['error']}")

        # Return manifest with only valid components
        manifest = TemplateManifest(
            version=data.get('version', '1.0.0'),
            repository=data.get('repository', ''),
            last_updated=data.get('last_updated', ''),
            components=valid_components
        )
        # A bundled fallback is kept for a minute instead of five, so the next request tries GitHub again soon.
        fetched_at = _time.time() if source == "live" else _time.time() - _MANIFEST_CACHE_TTL_SECONDS + 60
        _manifest_cache = (fetched_at, manifest)
        offline_bundle.note_catalog_source(source)
        return manifest
    except httpx.HTTPError as e:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to fetch manifest: {str(e)}"
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Error processing manifest: {str(e)}"
        )


DESIGNER_TEMPLATES_URL = "https://raw.githubusercontent.com/eric-thomas-dagster/dagster-component-templates/main/designer_templates/"
_designer_templates: dict = {}


async def _read_designer_templates(name: str) -> dict:
    """A file of ready-made templates as the component library has it now. Empty when it can't be read: Designer has a copy of its own."""
    kept = _designer_templates.setdefault(name, {"file": None, "until": 0.0})
    if time.monotonic() < kept["until"]:
        return kept["file"] or {"templates": []}
    found = None
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(f"{DESIGNER_TEMPLATES_URL}{name}.json")
        response.raise_for_status()
        found = response.json()
        if not isinstance(found, dict) or not isinstance(found.get("templates"), list):
            found = None
    except (httpx.HTTPError, ValueError) as e:
        print(f"[Templates] Could not read {name}: {type(e).__name__}", flush=True)
    # Without a connection, what was read before is still right; look again soon.
    kept.update(file=found or kept["file"], until=time.monotonic() + (600 if found else 60))
    return kept["file"] or {"templates": []}


@router.get("/agents")
async def get_agent_templates():
    """The ready-made agents."""
    return await _read_designer_templates("agents")


@router.get("/pipelines")
async def get_pipeline_templates():
    """The ready-made pipelines, each with a form of its own."""
    return await _read_designer_templates("pipelines")


@router.get("/catalog-status")
async def get_catalog_status():
    """Where the catalog is coming from right now: "live" (GitHub main) or "bundled" (the snapshot that shipped with the
    desktop app, used while GitHub can't be reached), plus what was bundled. The UI shows "using bundled catalog from
    <date>" from it. Polled by the UI, so it also notices the network coming back (the probe is cached for 30s)."""
    if offline_bundle.bundle_dir():
        await asyncio.to_thread(offline_bundle.refresh_network_mode)
    return offline_bundle.catalog_status()


@router.get("/component/{component_id}")
async def get_component_details(component_id: str):
    """Get detailed information about a specific component."""
    try:
        # Fetch manifest
        manifest = await get_manifest()

        # Find component
        component = next(
            (c for c in manifest.components if c.id == component_id),
            None
        )

        if not component:
            raise HTTPException(status_code=404, detail="Component not found")

        # Fetch additional files -- independent URLs, no reason to pay for
        # 3 sequential round trips when they can run concurrently.
        try:
            async with httpx.AsyncClient() as client:
                readme_response, schema_response, example_response = await asyncio.gather(
                    client.get(component.readme_url, timeout=10.0),
                    client.get(component.schema_url, timeout=10.0),
                    client.get(component.example_url, timeout=10.0),
                )

                return {
                    "component": component.dict(),
                    "readme": readme_response.text,
                    "schema": schema_response.json(),
                    "example": example_response.text,
                }
        except httpx.HTTPError:
            # Offline: the same files ship inside the bundled library wheel.
            schema = offline_bundle.snapshot_json(component.schema_url)
            if schema is None:
                raise
            text = lambda url: (offline_bundle.snapshot_file(url) or b"").decode("utf-8", "replace")  # noqa: E731
            return {
                "component": component.dict(),
                "readme": text(component.readme_url),
                "schema": schema,
                "example": text(component.example_url),
            }

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Error fetching component: {str(e)}"
        )


@router.post("/install/{component_id}")
async def install_component(
    component_id: str,
    request: InstallComponentRequest
):
    """
    Install a component template into a project following Dagster's component pattern.

    Steps:
    1. Download component files (component.py, requirements.txt, manifest)
    2. Create component in project's components/ directory
    3. Install requirements.txt dependencies
    4. Use dg scaffold defs to register component instance
    """
    local_only(request.project_id)
    try:
        print(f"[Install] Starting installation of component: {component_id}")
        print(f"[Install] Request config: {request.dict()}")

        # Fetch component metadata
        manifest = await get_manifest()
        print(f"[Install] Manifest fetched with {len(manifest.components)} components")
        component = next(
            (c for c in manifest.components if c.id == component_id),
            None
        )

        if not component:
            raise HTTPException(status_code=404, detail="Component not found")

        # Get project
        project = project_service.get_project(request.project_id)
        if not project:
            raise HTTPException(status_code=404, detail="Project not found")

        project_dir = project_service._get_project_dir(project)
        # Ensure absolute path
        if not project_dir.is_absolute():
            project_dir = project_dir.resolve()
        project_name_sanitized = project.name.replace(" ", "_").replace("-", "_")

        print(f"[Install] Project directory: {project_dir}")
        print(f"[Install] Project name sanitized: {project_name_sanitized}")

        # Download component files
        async with httpx.AsyncClient() as client:
            # Download component.py
            component_code_response = await client.get(component.component_url, timeout=10.0)
            component_code = component_code_response.text

            # Download requirements.txt if available
            requirements_txt = None
            if component.requirements_url:
                try:
                    requirements_response = await client.get(component.requirements_url, timeout=10.0)
                    requirements_response.raise_for_status()
                    requirements_txt = requirements_response.text
                except Exception as e:
                    print(f"Warning: Could not download requirements.txt: {e}")

            # Download component manifest if available
            component_manifest = None
            if component.manifest_url:
                try:
                    manifest_response = await client.get(component.manifest_url, timeout=10.0)
                    manifest_response.raise_for_status()
                    component_manifest = manifest_response.text
                except Exception as e:
                    print(f"Warning: Could not download manifest: {e}")

            # Download schema.json if available
            component_schema = None
            if component.schema_url:
                try:
                    schema_response = await client.get(component.schema_url, timeout=10.0)
                    schema_response.raise_for_status()
                    component_schema = schema_response.text
                except Exception as e:
                    print(f"Warning: Could not download schema.json: {e}")

        # Parse component code to find the component class name
        # Look for class that inherits from dg.Component (not just any class, which could be enums, helpers, etc.)
        import re
        class_match = re.search(r'class\s+(\w+)\s*\([^)]*dg\.Component', component_code)
        if not class_match:
            # Fallback: try to find any class with "Component" in the name
            class_match = re.search(r'class\s+(\w+Component[s]?)\s*\(', component_code)
        if not class_match:
            raise HTTPException(
                status_code=500,
                detail="Could not find component class definition in component code"
            )
        class_name = class_match.group(1)

        # 1. Detect actual project layout by discovering the real module directory
        try:
            base_dir, actual_module_name, use_src_layout, _, _ = detect_project_structure(
                project_dir, project_name_sanitized
            )
            print(f"[Install] Detected project structure:")
            print(f"[Install]   - Module name: {actual_module_name}")
            print(f"[Install]   - Base directory: {base_dir}")
            print(f"[Install]   - Uses src/ layout: {use_src_layout}")
        except ValueError:
            # No existing structure found, create a new one (fallback for brand new projects)
            base_dir = project_dir / project_name_sanitized
            actual_module_name = project_name_sanitized
            base_dir.mkdir(parents=True, exist_ok=True)
            use_src_layout = False
            print(f"[Install] Created new flat layout: {base_dir}")

        components_dir = base_dir / "components"
        components_dir.mkdir(parents=True, exist_ok=True)

        component_dir = components_dir / component_id
        component_dir.mkdir(exist_ok=True)

        print(f"[Install] Component directory: {component_dir}")

        # 2. Save component files
        component_file_path = component_dir / f"{component_id}.py"
        component_file_path.write_text(component_code)

        # Save __init__.py to export the component
        init_file = component_dir / "__init__.py"
        init_file.write_text(f"from .{component_id} import {class_name}\n\n__all__ = ['{class_name}']\n")

        # Save requirements.txt if available
        if requirements_txt:
            requirements_file = component_dir / "requirements.txt"
            requirements_file.write_text(requirements_txt)

        # Save manifest (create one if not provided)
        manifest_file = component_dir / "manifest.yaml"
        if component_manifest:
            manifest_file.write_text(component_manifest)
        else:
            # Create a basic manifest from component metadata
            # Component type is always just the module path, regardless of src/ layout
            basic_manifest = {
                "name": component.name,
                "description": component.description,
                "version": component.version,
                "category": component.category,
                "icon": component.icon or "Package",
                "component_type": f"{actual_module_name}.components.{component_id}.{class_name}",
            }
            with open(manifest_file, 'w') as f:
                yaml.dump(basic_manifest, f, default_flow_style=False, sort_keys=False)

        # Save schema.json if available
        if component_schema:
            schema_file = component_dir / "schema.json"
            schema_file.write_text(component_schema)
            print(f"[Install] Saved schema.json to: {schema_file}")

        # 3. Install requirements.txt dependencies using uv add
        # This ensures dependencies are added to pyproject.toml
        if requirements_txt:
            requirements_file = component_dir / "requirements.txt"
            print(f"[Install] Installing requirements from: {requirements_file}")

            # Parse requirements.txt line by line
            requirements_lines = requirements_txt.strip().split('\n')
            packages_to_install = []

            for line in requirements_lines:
                line = line.strip()
                # Skip empty lines and comments
                if not line or line.startswith('#'):
                    continue
                # Handle lines with comments
                if '#' in line:
                    line = line.split('#')[0].strip()
                line = line.strip("\"'")
                if line:
                    packages_to_install.append(line)

            if packages_to_install:
                print(f"[Install] Installing {len(packages_to_install)} packages: {packages_to_install}")
                try:
                    # Use uv add to install all packages at once
                    # This will update pyproject.toml automatically. uv
                    # resolves VIRTUAL_ENV over its own cwd-based project
                    # detection when set -- inheriting this backend's own
                    # VIRTUAL_ENV (no env= at all, the previous behavior
                    # here) risked installing into the wrong venv entirely.
                    result = subprocess.run(
                        [find_uv_binary("uv"), "add"] + packages_to_install,
                        check=True,
                        capture_output=True,
                        cwd=str(project_dir),
                        env=project_subprocess_env(project_dir),
                        text=True, encoding="utf-8", errors="replace",
                        timeout=300
                    )
                    print(f"[Install] Requirements installed successfully and added to pyproject.toml")
                    print(f"[Install] stdout: {result.stdout}")
                except subprocess.CalledProcessError as e:
                    print(f"Warning: Failed to install requirements: {e.stderr}")
                except subprocess.TimeoutExpired:
                    print(f"Warning: Requirements installation timed out")
            else:
                print(f"[Install] No valid packages found in requirements.txt")

        # Component type is always just the module path, regardless of src/ layout
        # The src/ directory is in sys.path, so imports are module_name.components.X
        component_type = f"{actual_module_name}.components.{component_id}.{class_name}"

        print(f"[Install] Component type: {component_type}")
        print(f"[Install] Component installed successfully (no defs.yaml created yet)")
        print(f"[Install] User must configure component to create instance")

        print(f"[Install] Installation complete!")
        print(f"[Install] No assets created yet - user must configure component to create instances")

        return {
            "success": True,
            "message": f"Component {component.name} installed successfully. Configure it to create an instance.",
            "component_type": component_type,
            "component_dir": str(component_dir.relative_to(project_dir)),
            "files_created": [
                str(component_file_path.relative_to(project_dir)),
                str(init_file.relative_to(project_dir)),
            ],
        }

    except HTTPException:
        raise
    except Exception as e:
        import traceback
        error_details = traceback.format_exc()
        print(f"Error installing component: {error_details}")
        raise HTTPException(
            status_code=500,
            detail=f"Error installing component: {str(e)}\n\nTraceback: {error_details}"
        )


# Whole-endpoint lock, DISTINCT from `_install_locks` above: that one guards just the CLI/pyproject stretch inside the
# install, and asyncio locks aren't re-entrant -- sharing it with the wrapper below deadlocked every install.
_install_endpoint_locks: dict[str, "asyncio.Lock"] = {}


@router.post("/install-via-cli/{component_id}")
async def install_component_via_cli(
    component_id: str,
    request: InstallComponentRequest,
):
    """One install per project at a time. Every install runs the CLI, which writes a stub into a folder named after the
    component id and then moves it to the instance's name; two installs of the same component (an Agent Builder plan
    with three `openai_agent` reviewers sent them all at once) collided there and all but one failed with a 500."""
    local_only(request.project_id)
    import asyncio
    if project_service.still_installing(request.project_id) and request.template_only and request.packages_later:
        project = project_service.get_project(request.project_id)
        if project and (getattr(project, "component_install_mode", None) or "as_package") == "as_package":
            from ..services import early_form
            component_type = await early_form.type_of(component_id)
            if component_type:  # its form can open now; the caller asks for the packages next
                return {"success": True, "component_id": component_id, "component_type": component_type, "defs_yaml": None,
                        "missing_system_deps": [], "dependencies": None, "packages_pending": True}
    lock = _install_endpoint_locks.setdefault(request.project_id, asyncio.Lock())
    async with lock:
        await project_service.wait_until_installed(request.project_id)
        return await _install_component_via_cli_locked(component_id, request)


async def _install_component_via_cli_locked(
    component_id: str,
    request: InstallComponentRequest,
):
    """Install a component using the official dagster-community-components-cli.

    The CLI is the source of truth for install layout: it drops files into
    <project>/src/<module>/components/<id>/ (with a component.py) and writes
    a stub defs.yaml with the canonical `type:` string. We shell out via uvx
    so the user doesn't need it globally installed, then parse the written
    defs.yaml to return the exact type string for the palette to use.
    """
    project = project_service.get_project(request.project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)
    if not project_dir.is_absolute():
        project_dir = project_dir.resolve()
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail=f"Project directory not found: {project_dir}")

    install_mode = getattr(project, "component_install_mode", None) or "as_package"
    as_package = install_mode == "as_package"
    # Confirmed via live testing: --as-package's own default output path
    # (<project_root>/components/<category>/<id>/defs.yaml) is NOT under
    # the project's dg-configured defs root and is silently undiscovered
    # by `dg list defs`. --target-dir redirects the stub defs.yaml to the
    # same src/<root_module>/defs/<id>/ location file-copy mode already
    # uses, which dg does discover -- confirmed live this resolves it.
    root_module = project_service.get_project_root_module(project)

    async def _already_installed_type() -> str | None:
        """Returns the component's already-recorded type string if it's
        already on disk for this project, else None. Vendored modes check
        the per-component manifest.yaml this endpoint itself writes on
        every real install; as_package mode has no vendored directory at
        all, so it checks the stub defs.yaml's own `type:` field instead
        (that stub carries component_type directly -- see the
        defs.yaml-discovery block below, same convention either mode)."""
        if as_package:
            candidates = (
                list(project_dir.glob(f"src/*/defs/{component_id}/defs.yaml"))
                + list(project_dir.glob(f"*/defs/{component_id}/defs.yaml"))
            )
            for c in candidates:
                try:
                    parsed = yaml.safe_load(c.read_text()) or {}
                    t = parsed.get("type")
                    if isinstance(t, str) and t.startswith("dagster_community_components."):
                        from ..services.component_type_resolver import resolve_component_type
                        return resolve_component_type(project_dir, component_id, t)
                except Exception:
                    continue
            # Not used yet, but the installed library has it. With no instance to create, the CLI would only write a
            # stub that's deleted again (20 seconds, on every first pick); its packages are installed below.
            from ..services.component_type_resolver import type_for_component_id
            return await asyncio.to_thread(type_for_component_id, project_dir, component_id)
        existing_dirs = (
            list(project_dir.glob(f"src/*/components/{component_id}"))
            + list(project_dir.glob(f"*/components/{component_id}"))
        )
        if not existing_dirs:
            return None
        manifest_path = existing_dirs[0] / "manifest.yaml"
        if not manifest_path.exists():
            return None
        try:
            return (yaml.safe_load(manifest_path.read_text()) or {}).get("component_type")
        except Exception:
            return None

    # Skip the whole slow CLI round trip (uvx resolving its own
    # environment, the CLI re-fetching from GitHub, a real `uv add` of the
    # same already-satisfied dependencies) whenever re-running it wouldn't
    # change anything real:
    #  - "vendored_pinned": ALWAYS skip once installed, for any call shape
    #    -- that's the whole point of pinning, it's frozen until the user
    #    explicitly asks to update it (no such action exists yet; this is
    #    step one).
    #  - "as_package" (default) / "vendored_latest": skip only for a
    #    template-only/no-attributes re-pick -- confirmed live as a real,
    #    repeated-testing workflow (picking the same "Add data" source
    #    several times in a row, closing the config modal without saving
    #    each time, re-ran this full install every single time even though
    #    nothing on disk needed to change). An actual instance-creating
    #    call (real attributes supplied) still needs the full path below
    #    for these two modes, since template-only's own cleanup further
    #    down removes the stub defs.yaml this short-circuit has no safe
    #    way to recreate from scratch without the CLI.
    skip_eligible = install_mode == "vendored_pinned" or request.template_only or not request.attributes
    if skip_eligible:
        existing_type = await _already_installed_type()
        if existing_type:
            print(f"[CLI Install] {component_id} already installed ({install_mode}) for project {request.project_id}, skipping re-install")
            missing_system_deps: list[str] = []
            try:
                manifest_entry = next(
                    (c for c in (await fetch_manifest()).get("components", []) if c.get("id") == component_id),
                    None,
                )
                brew_formulas = ((manifest_entry or {}).get("dependencies") or {}).get("brew") or []
                missing_system_deps = system_tools.missing(brew_formulas)
            except Exception as e:
                print(f"[CLI Install] Warning: could not check system dependencies: {e}")
            from ..services.component_dependencies import ensure_dependencies as _ensure_deps, ensure_package_provides as _ensure_pkg
            async with _install_lock_for(request.project_id):
                if as_package:
                    _up = await asyncio.to_thread(
                        _ensure_pkg, project_dir, component_id,
                        install_mode=install_mode, allow_pinned_upgrade=request.upgrade_package,
                        latest=await _latest_library_release() if request.upgrade_package else None,
                    )
                    if _up["blocked"]:
                        raise HTTPException(status_code=409, detail={"code": "component_requires_package_upgrade", "message": _up["blocked"]})
                later = as_package and request.template_only and request.packages_later
                skip_deps = None if later else await asyncio.to_thread(_ensure_deps, project_dir, {component_id})
            return {
                "success": True,
                "component_id": component_id,
                "component_type": existing_type,
                "defs_yaml": None,
                "missing_system_deps": missing_system_deps,
                "dependencies": skip_deps,
                "packages_pending": later,
            }

    def _build_cmd(refresh: bool) -> list[str]:
        cmd = _cli_base_cmd(refresh)
        cmd += ["add", component_id, "--auto-install", "--manager", "uv", "--force"]
        if as_package:
            cmd += ["--as-package", "--target-dir", f"src/{root_module}/defs/{component_id}"]
        return cmd

    def _run(refresh: bool):
        # Called via asyncio.to_thread below -- this shells out to `uvx`,
        # which itself runs `uv add` for the component's requirements.txt,
        # genuinely slow (seconds, longer on a cold uvx cache). A direct
        # synchronous call here would freeze the WHOLE backend (every
        # other open project's requests), not just this one.
        cmd = _build_cmd(refresh)
        print(f"[CLI Install] Running: {' '.join(cmd)} (cwd={project_dir})")
        try:
            return subprocess.run(
                cmd,
                cwd=str(project_dir),
                # The CLI itself internally shells out to bare "uv" (that's
                # what --manager uv above tells it to use) -- putting our
                # bundled uv on PATH here lets that internal call find it too,
                # the same way find_uv_binary() resolves it for our own calls.
                # Also point VIRTUAL_ENV at THIS project's own venv (not just
                # whatever this backend process itself runs from), since that
                # internal `uv add` call installs the new component's
                # requirements.txt and must land them in the right venv.
                env=env_with_bundled_uv_on_path(project_subprocess_env(project_dir)),
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=300,
            )
        except subprocess.TimeoutExpired:
            raise HTTPException(status_code=504, detail="CLI install timed out after 5 minutes")
        except FileNotFoundError:
            raise HTTPException(
                status_code=500,
                detail="uvx not found. Install `uv` (https://docs.astral.sh/uv/) to enable CLI-based component installs.",
            )

    # The CLI caches its OWN copy of manifest.json locally for an hour
    # (~/.cache/dagster-community-components/manifest.json, registry.py's
    # CACHE_TTL_SECONDS) -- completely separate from (and slower to
    # refresh than) the manifest Designer itself reads via get_manifest()
    # below. A component added to the manifest less than an hour ago can
    # 404 here even though it's already visible in Designer's own
    # picker/wizard, purely because of this second, independent cache.
    #
    # --refresh bypasses that cache, but forces a full network re-fetch
    # of the ENTIRE manifest -- confirmed live, ~2.2s vs ~1.0s for the
    # same install without it, EVERY single time, to guard against an
    # edge case (a component added in roughly the last hour) that's rare.
    # Unconditionally passing it was paying that cost on every ingestion/
    # activation add -- confirmed live as the "closes, then takes several
    # seconds" complaint. Try the fast (cached) path first; only pay for
    # --refresh on the specific "Component not found" failure it exists
    # to fix, not on every call.
    # Both _run (via the CLI's own internal `uv add`) and the
    # requirements.txt safety-net below mutate this project's shared
    # pyproject.toml/uv.lock -- hold the per-project lock across both so
    # two installs for the same project (e.g. a multi-pick Agent Builder
    # plan applying several picks concurrently) serialize instead of
    # racing on that file. Scoped to just this stretch, not the whole
    # endpoint, so unrelated work (parsing the written defs.yaml, checking
    # system deps) doesn't needlessly queue behind another install.
    dep_result: dict | None = None
    # Offline (desktop app, index unreachable): every uv call below installs from the bundled wheels, and the CLI reads
    # the bundled manifest. A no-op online and outside the desktop app.
    offline = await asyncio.to_thread(offline_bundle.refresh_network_mode)
    async with _install_lock_for(request.project_id):
        # Before the CLI writes anything: refuse (409) if the project is deliberately pinned to a package version that
        # lacks this component, rather than leave a stub referencing a class that can't load.
        from ..services import library_upgrade
        from ..services.component_dependencies import ensure_package_provides
        if as_package:
            library_before = await asyncio.to_thread(library_upgrade.remember, project_dir)
            up = await asyncio.to_thread(
                ensure_package_provides, project_dir, component_id,
                install_mode=install_mode, allow_pinned_upgrade=request.upgrade_package,
                latest=await _latest_library_release() if request.upgrade_package else None,
            )
            if up["blocked"]:
                raise HTTPException(status_code=409, detail={"code": "component_requires_package_upgrade", "message": up["blocked"]})
            if up["upgraded"]:
                print(f"[CLI Install] Upgraded dagster-community-components: {component_id} wasn't in the project's version")
                if wrong := await library_upgrade.problem_with(project, project_dir, library_before):
                    raise HTTPException(status_code=409, detail=(
                        "This needs a newer component library, and your project doesn't load with that one. Nothing was added, and the project "
                        f"still has version {library_before.version}.\n\n{wrong}"))
            if up["failed"]:
                print(f"[CLI Install] Warning: could not upgrade dagster-community-components: {up['failed']}")
        result = await asyncio.to_thread(_run, False)
        stdout = result.stdout or ""
        stderr = result.stderr or ""
        # --refresh re-fetches the manifest, which can't work offline: the bundled one is all there is.
        if result.returncode != 0 and "Component not found" in (stdout + stderr) and not offline:
            print(f"[CLI Install] {component_id} not in cached manifest, retrying with --refresh")
            result = await asyncio.to_thread(_run, True)
            stdout = result.stdout or ""
            stderr = result.stderr or ""

        print(f"[CLI Install] rc={result.returncode}\nstdout: {stdout}\nstderr: {stderr}")

        if result.returncode != 0:
            detail = (stderr or stdout or "unknown error").strip().splitlines()
            raise HTTPException(status_code=500, detail=f"CLI install failed: {' | '.join(detail[-5:])}")

        # Install the component's own requirements (package mode copies nothing, so they were never installed -- see
        # services/component_dependencies.py). Failures are reported on the response, not swallowed.
        from ..services.component_dependencies import ensure_dependencies
        dep_result = await asyncio.to_thread(
            ensure_dependencies, project_dir, {component_id}, [(component_id, request.attributes)] if request.attributes else None)
        if dep_result["installed"]:
            print(f"[CLI Install] Installed template requirements: {dep_result['installed']}")
        if dep_result["failed"]:
            print(f"[CLI Install] Warning: could not install template requirements: {dep_result['failed']}")

    # System-level (non-pip) dependencies, e.g. ocr_extractor needs the
    # `tesseract` BINARY -- pip/uv can install pytesseract (the Python
    # wrapper) but can never install the binary itself, since it isn't a
    # Python package at all. Confirmed live: an OCR install succeeded
    # above (litellm/pytesseract landed fine) but OCR still couldn't run
    # without a system-level `brew install tesseract`. Surfaced here
    # (not auto-installed) so the caller can confirm before Designer
    # shells out to Homebrew -- that's a real system-level change, not
    # just a project-local venv package.
    missing_system_deps: list[str] = []
    try:
        manifest_entry = next(
            (c for c in (await fetch_manifest()).get("components", []) if c.get("id") == component_id),
            None,
        )
        brew_formulas = ((manifest_entry or {}).get("dependencies") or {}).get("brew") or []
        missing_system_deps = system_tools.missing(brew_formulas)
    except Exception as e:
        print(f"[CLI Install] Warning: could not check system dependencies: {e}")

    # The CLI writes a defs.yaml stub at <project>/src/<module>/defs/<id>/defs.yaml
    # (or the flat-layout equivalent). Find it and pull out the canonical type.
    candidates = [
        *project_dir.glob(f"src/*/defs/{component_id}/defs.yaml"),
        *project_dir.glob(f"*/defs/{component_id}/defs.yaml"),
    ]
    defs_yaml_path = next(iter(candidates), None)
    if defs_yaml_path is None:
        raise HTTPException(
            status_code=500,
            detail=f"CLI reported success but defs.yaml for {component_id} was not found under {project_dir}",
        )

    try:
        parsed = yaml.safe_load(defs_yaml_path.read_text()) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse {defs_yaml_path}: {e}")

    component_type = parsed.get("type")
    if not component_type or not isinstance(component_type, str):
        raise HTTPException(
            status_code=500,
            detail=f"defs.yaml at {defs_yaml_path} has no `type:` field to return",
        )

    # The CLI guesses the class name by title-casing the id; for ~1 component in 5 that isn't the real class
    # (DataframeTransformerComponent vs DataFrameTransformerComponent) and the project then fails to load.
    from ..services.component_type_resolver import resolve_component_type
    real_type = resolve_component_type(project_dir, component_id, component_type)
    if real_type != component_type:
        print(f"[CLI Install] Corrected component type {component_type} -> {real_type}", flush=True)
        defs_yaml_path.write_text(defs_yaml_path.read_text().replace(component_type, real_type, 1))
        parsed["type"] = real_type
        component_type = real_type

    # Fire-and-forget: warm the dg-introspected schema cache for this type
    # RIGHT NOW, concurrently with everything else this endpoint still has
    # to do (and with the response round-trip back to the frontend, which
    # opens ComponentConfigModal and fires its own GET /components/{type}
    # a beat later). That second call is a genuinely slow COLD path for a
    # just-installed type (dg has to actually import the freshly-added
    # package and run model_json_schema() on it) -- confirmed live as the
    # "add a data source, component modal takes a while to show fields"
    # complaint. Not awaited: doesn't delay this response at all, and
    # whichever caller gets there first (this warmup or the modal's own
    # fetch) just does the real work once -- same cache, see
    # _get_component_schema_via_dg / _dg_component_schema_cache in
    # components.py. Best-effort only: if this fails or the project
    # disappears mid-flight, the modal's own fetch still works exactly as
    # it always has, just without the head start.
    async def _warm_schema_cache() -> None:
        try:
            from .components import _get_component_schema_via_dg
            await _get_component_schema_via_dg(project, component_type)
        except Exception as e:
            print(f"[CLI Install] Schema cache warmup failed (non-fatal): {e}")

    asyncio.create_task(_warm_schema_cache())

    # Persist component_type where /configure/{component_id} (used by the
    # Ingestions "Save" flow) looks for it. manifest.yaml is a
    # Designer-only convention the upstream CLI doesn't write, and the
    # demo defs.yaml we just read `type:` from gets deleted below for
    # template-only installs (the common case: install now, configure
    # later in the UI) -- without this, configuring later fails with
    # "Component manifest not found" since nothing else on disk records
    # the type string once that stub is gone.
    manifest_component_dirs = (
        list(project_dir.glob(f"src/*/components/{component_id}"))
        + list(project_dir.glob(f"*/components/{component_id}"))
    )
    if manifest_component_dirs:
        try:
            (manifest_component_dirs[0] / "manifest.yaml").write_text(
                yaml.safe_dump({"component_type": component_type}, sort_keys=False)
            )
        except Exception as e:
            print(f"[CLI Install] Warning: couldn't write manifest.yaml for {component_id}: {e}")

    # If the caller supplied attributes (e.g. Dagster AI's proposed config),
    # merge them into the stub defs.yaml the CLI wrote. LLMs love to guess
    # attribute names (e.g. `path` instead of `file_path`, plural
    # `upstream_asset_keys` instead of singular `upstream_asset_key`) — a
    # blind merge lands both variants in the yaml and schema validation
    # fails ("Additional properties not allowed"). Filter caller attributes
    # against the component's schema.json when it's available so we only
    # keep valid keys.
    dropped_attributes: list = []
    if request.attributes:
        existing_attrs = parsed.get("attributes") or {}
        if not isinstance(existing_attrs, dict):
            existing_attrs = {}

        allowed_keys: Optional[set] = None
        schema_props: dict = {}
        # Resolve the schema.json under the installed component dir. This
        # only exists for vendored/file-copy installs -- as_package mode
        # has no components/<id>/ directory at all (see the fallback
        # below, which is what as_package actually needs).
        try:
            candidate_dirs = list(project_dir.glob(f"src/*/components/{component_id}/schema.json"))
            if candidate_dirs:
                import json as _json
                schema = _json.loads(candidate_dirs[0].read_text())
                props = schema.get('properties') or schema.get('attributes') or {}
                if isinstance(props, dict):
                    allowed_keys = set(props.keys())
                    schema_props = props
        except Exception as e:
            print(f"[CLI Install] Warning: couldn't read schema.json for {component_id}: {e}")

        # as_package mode has no vendored schema.json, so the glob above
        # always comes up empty and allowed_keys silently stayed None --
        # confirmed live this meant NEITHER the stub's own placeholder
        # attributes NOR the caller's attributes were ever validated for
        # as_package installs, letting the CLI's generic
        # `asset_name: <id>  # TODO: ...` stub placeholder survive even
        # for a component (e.g. PostgresResourceComponent) whose real
        # schema has no asset_name field, which then fails
        # "Extra inputs are not permitted" at `dg list defs` time. `dg`
        # can introspect the real installed package directly regardless
        # of install mode, so fall back to that.
        if allowed_keys is None:
            # The installed package ships each component's schema.json: read it instead of loading the whole project
            # with `dg` (13-25s on a slow machine) just to learn the field names.
            local_props = installed_component_schema_props(project_dir, component_id, component_type)
            if local_props:
                allowed_keys = set(local_props.keys())
                schema_props = local_props
        if allowed_keys is None:
            try:
                from .components import _get_component_schema_via_dg
                dg_schema = await _get_component_schema_via_dg(project, component_type)
                if dg_schema and isinstance(dg_schema.schema, dict):
                    props = dg_schema.schema.get("properties") or {}
                    if isinstance(props, dict) and props:
                        allowed_keys = set(props.keys())
                        schema_props = props
            except Exception as e:
                print(f"[CLI Install] Warning: couldn't resolve schema via dg for {component_id}: {e}")

        # The CLI's own stub defs.yaml can carry placeholder attributes that
        # don't actually belong to this component's schema -- confirmed
        # live with --as-package's generic stub template, which writes an
        # `asset_name: <id>  # TODO: change to your asset name` placeholder
        # into EVERY component's stub regardless of category, even ones
        # (e.g. a resource component like PostgresResourceComponent) whose
        # schema has no asset_name field at all. Left unfiltered, that
        # placeholder survives the merge below (which only validates NEW
        # request.attributes keys) and fails schema validation with
        # "Extra inputs are not permitted" even though the caller supplied
        # a fully valid, schema-matching attribute set.
        if allowed_keys is not None:
            existing_attrs = {k: v for k, v in existing_attrs.items() if k in allowed_keys}

        # A check-only instance (`target_asset_key`: a check on an EXISTING asset) is mutually exclusive with the
        # new-asset fields. The CLI's stub carries `asset_name: <component id>` as a placeholder, which survives the
        # filter above whenever the schema has an asset_name field (data_contract does) and then fails the load.
        if request.attributes.get("target_asset_key") and "asset_name" not in request.attributes:
            existing_attrs = {k: v for k, v in existing_attrs.items() if k not in ("asset_name", "compute")}

        merged, dropped = merge_plan_attributes(component_id, request.attributes, allowed_keys, schema_props, base=existing_attrs)
        if dropped:
            print(f"[CLI Install] Dropped unknown attributes for {component_id}: {dropped} (schema keys: {sorted(allowed_keys or [])})")
            # Surfaced in the response below -- this used to be log-only,
            # so a dropped field (e.g. Genie writing `query` instead of
            # `sql`) silently vanished with no signal anywhere the caller
            # could see, even though the plan preview showed the right
            # value right up until this exact point.
            dropped_attributes = dropped

        parsed["attributes"] = merged
        try:
            defs_yaml_path.write_text(yaml.safe_dump(parsed, sort_keys=False))
        except Exception as e:
            raise HTTPException(
                status_code=500,
                detail=f"Installed but failed to write attributes to {defs_yaml_path}: {e}",
            )

    # If the caller didn't supply any attributes, they installed the
    # TEMPLATE (Library UI) and did NOT ask to create an instance. The
    # community CLI's stub defs.yaml ships with demo values like
    # `upstream_asset_key: raw_customers` — great for docs, terrible for
    # a real project since Dagster tries to load the demo instance and
    # fails validation ("Input asset raw_customers is not produced by
    # any of the provided asset ops"). Remove the stub so the template
    # is installed but no bogus instance runs. Instances get created
    # explicitly via the graph builder / AI apply path (which DO supply
    # attributes and would land here with a merged, valid config).
    if request.template_only or not request.attributes:
        try:
            import shutil as _sh
            _sh.rmtree(defs_yaml_path.parent)
            print(
                f"[CLI Install] Removed demo defs at {defs_yaml_path.parent} — "
                f"template installed but no instance created "
                f"(template_only={request.template_only}, attributes empty)."
            )
        except Exception as e:
            print(f"[CLI Install] Warning: couldn't remove demo defs: {e}")
        return {
            "success": True,
            "component_id": component_id,
            "component_type": component_type,
            "defs_yaml": None,
            "missing_system_deps": missing_system_deps,
        }

    # If the caller wants a different instance directory name (needed when the
    # same component_id is being installed more than once), rename the defs
    # directory now. defs.yaml itself is unchanged.
    final_defs_yaml_path = defs_yaml_path
    final_instance_id = component_id
    if request.instance_name and request.instance_name != component_id:
        target_dir = defs_yaml_path.parent.parent / request.instance_name
        if target_dir.exists():
            # Collision — fall back to a numeric suffix so we don't overwrite.
            i = 2
            while (defs_yaml_path.parent.parent / f"{request.instance_name}_{i}").exists():
                i += 1
            target_dir = defs_yaml_path.parent.parent / f"{request.instance_name}_{i}"
        try:
            defs_yaml_path.parent.rename(target_dir)
            final_defs_yaml_path = target_dir / "defs.yaml"
            final_instance_id = target_dir.name
        except Exception as e:
            print(f"[CLI Install] Rename to {target_dir} failed, leaving default name: {e}")

    # Register this instance on the project so the Project Components sidebar
    # shows it. Previously install-via-cli only wrote defs.yaml on disk, so
    # AI-applied picks (which use this endpoint) never showed up in the
    # sidebar even though they were live in the graph.
    components_list_warning: Optional[str] = None
    try:
        from ..models.project import ComponentInstance, ProjectUpdate
        existing_ids = {c.id for c in project.components}
        if final_instance_id not in existing_ids:
            new_component = ComponentInstance(
                id=final_instance_id,
                component_type=component_type,
                label=final_instance_id.replace('_', ' ').title(),
                attributes=parsed.get("attributes") or {},
                translation=None,
                post_processing=None,
                is_asset_factory=False,
            )
            updated_components = project.components + [new_component]
            project_service.update_project(
                request.project_id,
                ProjectUpdate(components=updated_components),
            )
            print(f"[CLI Install] Registered component instance '{final_instance_id}' on project.")
    except Exception as e:
        # Non-fatal — the defs.yaml is already written, so the asset will
        # still be introspectable. Surfaced in the response below (used to
        # be log-only) since this leaves the sidebar's component list
        # silently stale otherwise -- disk is ahead of Designer's own
        # cached project state with no visible sign of it.
        print(f"[CLI Install] Warning: could not add {final_instance_id} to project.components: {e}")
        components_list_warning = (
            f"Installed on disk, but couldn't add '{final_instance_id}' to the project's "
            f"component list -- it may not show in the sidebar until the project reloads. ({e})"
        )

    return {
        "success": True,
        "component_id": component_id,
        "component_type": component_type,
        "defs_yaml": str(final_defs_yaml_path.relative_to(project_dir)),
        "dropped_attributes": dropped_attributes,
        "components_list_warning": components_list_warning,
        "missing_system_deps": missing_system_deps,
        "dependencies": dep_result,
    }


# ── install-batch: a whole AI plan's adds in one go ───────────────────────────
#
# "Apply to graph" used to call install-via-cli once per pick: a CLI run that wrote a placeholder stub into a folder
# named after the component id, a dependency install, often a `dg list defs` just to learn the schema, a project save,
# then /validate (another `dg list defs`) and an asset refresh (another). On a slow machine each `dg list defs` is
# 13-25s, so a two-pick plan took minutes. This endpoint writes every pick's FINAL defs.yaml (one CLI call when the CLI
# has `add --from-plan`, else one CLI call per pick straight into the final folder), checks attributes against the
# schema.json the installed package ships, installs dependencies once, saves the project once, and loads it ONCE
# (`dg list defs --json`): that run is both the validation and the asset refresh.

# Where uvx gets the CLI from. Overridable (a local checkout, a pinned version) for testing a CLI change in Designer.
COMPONENT_CLI_FROM = os.environ.get("DESIGNER_COMPONENT_CLI_FROM") or "dagster-community-components-cli"
_cli_add_features_cache: dict[str, set] = {}


def _cli_base_cmd(refresh: bool = False) -> list[str]:
    cmd = [find_uv_binary("uvx"), "--from", COMPONENT_CLI_FROM, "dagster-component"]
    if refresh:
        cmd.append("--refresh")
    return cmd


def _cli_add_features(project_dir: Path) -> set:
    """Which optional `add` flags the CLI uvx resolves has (read from `add --help`, once per backend process).
    Designer must keep working with the released CLI, which may predate `--from-plan`."""
    cached = _cli_add_features_cache.get(COMPONENT_CLI_FROM)
    if cached is not None:
        return cached
    try:
        r = subprocess.run(
            [*_cli_base_cmd(), "add", "--help"], cwd=str(project_dir),
            env=env_with_bundled_uv_on_path(project_subprocess_env(project_dir)),
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180,
        )
    except Exception as e:
        print(f"[Install Batch] Couldn't read the CLI's `add --help` ({e}); using per-component installs")
        return set()
    text = (r.stdout or "") + (r.stderr or "")
    features = {f for f in ("--from-plan", "--json", "--no-stub-attributes") if f in text}
    if r.returncode == 0:
        _cli_add_features_cache[COMPONENT_CLI_FROM] = features
    return features


def _published_type(entry: dict) -> "str | None":
    t = entry.get("component_type")
    if isinstance(t, str) and t.startswith("dagster_component_templates."):
        t = t.replace("dagster_component_templates.", "dagster_community_components.", 1)
    return t if isinstance(t, str) and t else None


class BatchInstallItem(BaseModel):
    component_id: str
    instance_name: Optional[str] = None
    attributes: dict = {}
    # The library version that has these settings, when older ones have the component without them.
    needs_version: Optional[str] = None


class BatchInstallRequest(BaseModel):
    project_id: str
    items: List[BatchInstallItem]
    upgrade_package: bool = False
    recalculate_layout: bool = False


# What the running install is doing now, in plain words, by project id. The page polls it while "Add to graph" works.
_install_progress: dict[str, str] = {}


@router.get("/install-progress/{project_id}")
async def install_progress(project_id: str) -> dict:
    return {"message": _install_progress.get(project_id)}


def _prerequisites_message(missing: list[str]) -> str:
    names = [re.split(r"[\[<>=!~; ]", m, maxsplit=1)[0] for m in missing]
    shown = ", ".join(names[:3]) + (f" and {len(names) - 3} more" if len(names) > 3 else "")
    return f"Getting this project ready ({shown}). Only the first time, it can take a minute or two…"


async def _announce_prerequisites(project_id: str, project_dir: Path, component_ids: set[str]) -> None:
    """Say what is being downloaded, checked alongside the install so it adds no time to it."""
    from ..services.component_dependencies import missing_requirements, requirements_for_component

    def check() -> list[str]:
        wanted = [r for cid in sorted(component_ids) for r in requirements_for_component(project_dir, cid)]
        return missing_requirements(project_dir, list(dict.fromkeys(wanted)))

    try:
        missing = await asyncio.to_thread(check)
        if missing and project_id in _install_progress:
            _install_progress[project_id] = _prerequisites_message(missing)
    except Exception as e:
        print(f"[Install Batch] couldn't list prerequisites: {e}")


@router.post("/install-batch")
async def install_components_batch(request: BatchInstallRequest):
    """Add several component instances, then validate and refresh the project with a single definitions load.

    Response: {ok, valid, rolled_back, error, validation_error, failing_components, project, results: [{component_id,
    instance_name, ok, component_type, defs_yaml, dropped_attributes, error}], dependencies, missing_system_deps,
    warnings, timings}. `valid` is True/False when the load settled it and None when it couldn't (timeout, no venv): a
    confirmed failure removes the instances this call added again (`rolled_back`); an inconclusive one leaves them."""
    local_only(request.project_id)
    lock = _install_endpoint_locks.setdefault(request.project_id, asyncio.Lock())
    async with lock:
        _install_progress[request.project_id] = "Getting ready…"
        try:
            if project_service.get_dependency_status(request.project_id)["status"] == "installing":
                _install_progress[request.project_id] = "Finishing your project's setup first…"
            await project_service.wait_until_installed(request.project_id)
            return await _install_batch_locked(request)
        finally:
            _install_progress.pop(request.project_id, None)


async def _install_batch_locked(request: BatchInstallRequest):
    import shutil as _sh
    import tempfile
    import time as _time
    from ..services import library_upgrade
    from ..services.component_dependencies import ensure_dependencies, ensure_package_provides, package_provides
    from ..services.component_type_resolver import resolve_component_type

    started = _time.monotonic()
    timings: dict = {}
    mark = [started]

    def _lap(name: str) -> None:
        now = _time.monotonic()
        timings[name] = round(now - mark[0], 2)
        mark[0] = now

    project = project_service.get_project(request.project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    if not request.items:
        raise HTTPException(status_code=400, detail="No components to install")
    project_dir = project_service._get_project_dir(project)
    if not project_dir.is_absolute():
        project_dir = project_dir.resolve()
    if not project_dir.exists():
        raise HTTPException(status_code=404, detail=f"Project directory not found: {project_dir}")

    install_mode = getattr(project, "component_install_mode", None) or "as_package"
    results: list[dict] = []
    warnings: list[str] = []
    added_dirs: list[Path] = []
    added_names: list[str] = []
    dep_result: dict | None = None
    manifest_by_id = {c.get("id"): c for c in (await fetch_manifest()).get("components", [])}

    if install_mode != "as_package":
        # Vendored modes copy the component's files into the project: keep the per-component install (it reads the
        # vendored schema.json, so no `dg` run there either) and still validate and refresh once below.
        for it in request.items:
            try:
                r = await _install_component_via_cli_locked(it.component_id, InstallComponentRequest(
                    project_id=request.project_id, attributes=it.attributes or {}, instance_name=it.instance_name,
                    upgrade_package=request.upgrade_package,
                ))
                rel = r.get("defs_yaml")
                if rel:
                    added_dirs.append((project_dir / rel).parent)
                    added_names.append((project_dir / rel).parent.name)
                results.append({"component_id": it.component_id, "instance_name": (project_dir / rel).parent.name if rel else it.instance_name,
                                "ok": True, "component_type": r.get("component_type"), "defs_yaml": rel,
                                "dropped_attributes": r.get("dropped_attributes") or [],
                                "warning": r.get("components_list_warning")})
            except HTTPException as e:
                results.append({"component_id": it.component_id, "instance_name": it.instance_name, "ok": False,
                                "error": e.detail if isinstance(e.detail, str) else json.dumps(e.detail)})
        _lap("install")
    else:
        root_module = project_service.get_project_root_module(project)
        defs_root = project_dir / "src" / root_module / "defs"
        offline = await asyncio.to_thread(offline_bundle.refresh_network_mode)
        planned: list[dict] = []
        async with _install_lock_for(request.project_id):
            # The class comes from the project's dagster-community-components: make sure that version has every
            # component in the plan (upgrade unless deliberately pinned -- then refuse the whole batch, like one add).
            at_least = {it.component_id: it.needs_version for it in request.items if it.needs_version}
            from ..services import library_versions
            newest = max(at_least.values(), key=library_versions.parse_version, default=None)
            latest = await _latest_library_release(newest) if request.upgrade_package or at_least else None
            library_before = await asyncio.to_thread(library_upgrade.remember, project_dir)
            for cid in dict.fromkeys(it.component_id for it in request.items):
                up = await asyncio.to_thread(
                    ensure_package_provides, project_dir, cid, install_mode=install_mode,
                    allow_pinned_upgrade=request.upgrade_package, latest=latest, at_least=at_least.get(cid),
                )
                if up["blocked"]:
                    raise HTTPException(status_code=409, detail={"code": "component_requires_package_upgrade", "message": up["blocked"]})
                if up["failed"]:
                    # Without the class the project can't load, so nothing is written and the reason is said as it is.
                    if cid in at_least or await asyncio.to_thread(package_provides, project_dir, cid) is False:
                        title = (manifest_by_id.get(cid) or {}).get("name") or cid
                        raise HTTPException(status_code=409, detail=(
                            f'"{title}" needs a newer component library, and the update did not work. Try again in a few minutes.\n'
                            f"{up['failed']}"))
                    warnings.append(f"couldn't upgrade dagster-community-components for {cid}: {up['failed']}")
            _lap("package_check")

            taken: set = set()
            for it in request.items:
                cid = it.component_id
                entry = manifest_by_id.get(cid)
                ctype = _published_type(entry) if entry else None
                if not ctype:
                    results.append({"component_id": cid, "instance_name": it.instance_name, "ok": False,
                                    "error": f"'{cid}' isn't in the component library"})
                    continue
                ctype = resolve_component_type(project_dir, cid, ctype)
                props = installed_component_schema_props(project_dir, cid, ctype)
                attrs = branding.for_new_step(project, ctype, dict(it.attributes or {}), props)
                merged, dropped = merge_plan_attributes(cid, attrs, set(props) if props else None, props or {})
                if dropped:
                    print(f"[Install Batch] Dropped unknown attributes for {cid}: {dropped}")
                name = it.instance_name or cid
                candidate, i = name, 2
                while (defs_root / candidate).exists() or candidate in taken:
                    candidate = f"{name}_{i}"
                    i += 1
                taken.add(candidate)
                planned.append({"component_id": cid, "instance_name": candidate, "component_type": ctype,
                                "attributes": merged, "dropped": dropped, "dir": defs_root / candidate})
            _lap("plan")

            env = env_with_bundled_uv_on_path(project_subprocess_env(project_dir))

            def _run_cli(args: list[str], refresh: bool = False):
                cmd = [*_cli_base_cmd(refresh), *args]
                print(f"[Install Batch] Running: {' '.join(cmd)}")
                return subprocess.run(cmd, cwd=str(project_dir), env=env, capture_output=True, text=True,
                                      encoding="utf-8", errors="replace", timeout=600)

            written: list[dict] = []
            announce = None
            if planned:
                _install_progress[request.project_id] = f"Adding {len(planned)} step{'s' if len(planned) != 1 else ''} to your project…"
                announce = asyncio.create_task(
                    _announce_prerequisites(request.project_id, project_dir, {p["component_id"] for p in planned}))
                features = await asyncio.to_thread(_cli_add_features, project_dir)
                _lap("cli_feature_check")
                if "--from-plan" in features:
                    plan = {"components": [
                        {"id": p["component_id"], "type": p["component_type"], "attributes": p["attributes"],
                         "target_dir": str(p["dir"].relative_to(project_dir)).replace("\\", "/")}
                        for p in planned
                    ]}
                    fd, plan_path = tempfile.mkstemp(prefix="designer-plan-", suffix=".json")
                    with os.fdopen(fd, "w", encoding="utf-8") as f:
                        json.dump(plan, f)
                    try:
                        args = ["add", "--from-plan", plan_path, "--auto-install", "--manager", "uv", "--json"]
                        r = await asyncio.to_thread(_run_cli, args)
                        if r.returncode == 1 and "Component not found" in (r.stdout + r.stderr) and not offline:
                            r = await asyncio.to_thread(_run_cli, args, True)
                    finally:
                        try:
                            os.unlink(plan_path)
                        except OSError:
                            pass
                    print(f"[Install Batch] CLI rc={r.returncode}\nstderr: {r.stderr[-3000:]}")
                    if r.returncode not in (0, 2):
                        detail = (r.stderr or r.stdout or "unknown error").strip().splitlines()
                        raise HTTPException(status_code=500, detail=f"CLI install failed: {' | '.join(detail[-5:])}")
                    if r.returncode == 2:
                        warnings.append("the CLI couldn't install every package the new components need")
                    written = planned
                    _lap("cli_add_from_plan")
                else:
                    # Released CLI without --from-plan: one `add` per pick, straight into the pick's final folder (no
                    # stub under the component id, nothing to rename), all at once unless the package itself is still
                    # missing (then the first run installs it and the rest wait).
                    no_stub = ["--no-stub-attributes"] if "--no-stub-attributes" in features else []

                    def _args(p: dict) -> list[str]:
                        rel = str(p["dir"].relative_to(project_dir)).replace("\\", "/")
                        return ["add", p["component_id"], "--as-package", "--target-dir", rel,
                                "--auto-install", "--manager", "uv", *no_stub]

                    async def _one(p: dict):
                        r = await asyncio.to_thread(_run_cli, _args(p))
                        if r.returncode != 0 and "Component not found" in (r.stdout + r.stderr) and not offline:
                            r = await asyncio.to_thread(_run_cli, _args(p), True)
                        return r

                    if package_provides(project_dir, planned[0]["component_id"]) is None:
                        outcomes = [await _one(planned[0])] + list(await asyncio.gather(*(_one(p) for p in planned[1:])))
                    else:
                        outcomes = list(await asyncio.gather(*(_one(p) for p in planned)))
                    for p, r in zip(planned, outcomes):
                        if r.returncode != 0:
                            detail = (r.stderr or r.stdout or "unknown error").strip().splitlines()
                            results.append({"component_id": p["component_id"], "instance_name": p["instance_name"],
                                            "ok": False, "error": f"CLI install failed: {' | '.join(detail[-5:])}"})
                            _sh.rmtree(p["dir"], ignore_errors=True)
                            continue
                        written.append(p)
                    _lap("cli_add_per_pick")

                # The final defs.yaml: the plan's (schema-checked) attributes under the real class name. The batch CLI
                # already wrote exactly this; rewriting keeps one YAML style and covers the per-pick fallback.
                for p in written:
                    defs_yaml = p["dir"] / "defs.yaml"
                    header = ""
                    try:
                        first = defs_yaml.read_text(encoding="utf-8").splitlines()[0]
                        if first.startswith("# yaml-language-server"):
                            header = first + "\n"
                    except (OSError, IndexError):
                        pass
                    doc: dict = {"type": p["component_type"]}
                    if p["attributes"]:
                        doc["attributes"] = p["attributes"]
                    p["dir"].mkdir(parents=True, exist_ok=True)
                    defs_yaml.write_text(header + yaml.safe_dump(doc, sort_keys=False, allow_unicode=True), encoding="utf-8")
                    added_dirs.append(p["dir"])
                    added_names.append(p["instance_name"])
                    results.append({"component_id": p["component_id"], "instance_name": p["instance_name"], "ok": True,
                                    "component_type": p["component_type"],
                                    "defs_yaml": str(defs_yaml.relative_to(project_dir)),
                                    "dropped_attributes": p["dropped"]})
                _lap("write_defs")

                # Dependencies, once for the whole plan (a check only, when the batch CLI already installed them).
                ids = {p["component_id"] for p in written}
                if ids:
                    dep_result = await asyncio.to_thread(
                        ensure_dependencies, project_dir, ids, [(p["component_id"], p["attributes"] or {}) for p in written])
                    if dep_result.get("failed"):
                        warnings.append(f"couldn't install the packages the new components need ({dep_result['failed']})")
                _lap("dependencies")
            if announce:
                announce.cancel()  # late news once the packages are in

        # Register the new instances on the project in ONE save (the Project Components sidebar lists them).
        if added_names:
            try:
                from ..models.project import ComponentInstance, ProjectUpdate
                project = project_service.get_project(request.project_id) or project
                existing_ids = {c.id for c in project.components}
                new_components = [
                    ComponentInstance(
                        id=r["instance_name"], component_type=r["component_type"],
                        label=r["instance_name"].replace("_", " ").title(),
                        attributes=next((p["attributes"] for p in planned if p["instance_name"] == r["instance_name"]), {}),
                        translation=None, post_processing=None, is_asset_factory=False,
                    )
                    for r in results if r.get("ok") and r["instance_name"] not in existing_ids
                ]
                if new_components:
                    project_service.update_project(request.project_id, ProjectUpdate(components=project.components + new_components))
            except Exception as e:
                print(f"[Install Batch] Warning: could not add the new instances to project.components: {e}")
                warnings.append(f"installed on disk, but couldn't add them to the project's component list ({e})")
            _lap("save_project")

    missing_system_deps: list[str] = []
    try:
        for r in results:
            if r.get("ok"):
                brew = ((manifest_by_id.get(r["component_id"]) or {}).get("dependencies") or {}).get("brew") or []
                missing_system_deps += [f for f in system_tools.missing(brew) if f not in missing_system_deps]
    except Exception as e:
        print(f"[Install Batch] Warning: could not check system dependencies: {e}")

    response: dict = {
        "ok": True, "valid": None, "rolled_back": False, "error": None, "validation_error": None,
        "failing_components": [], "project": None, "results": results, "dependencies": dep_result,
        "missing_system_deps": missing_system_deps, "warnings": warnings, "timings": timings,
    }
    if not added_names:
        response["ok"] = False
        response["error"] = "; ".join(r.get("error") or "" for r in results if not r.get("ok")) or "Nothing was installed"
        timings["total"] = round(_time.monotonic() - started, 2)
        return response

    # ONE definitions load: validates the whole project (Dagster's load is all-or-nothing) and refreshes the graph.
    from .projects import refresh_project_assets, _validation_headline, _extract_failing_components
    from ..services.asset_introspection_service import invalidate_project_caches
    project = project_service.get_project(request.project_id) or project
    _install_progress[request.project_id] = "Checking that everything works together…"
    try:
        updated = await refresh_project_assets(project, recalculate_layout=request.recalculate_layout)
        response["valid"] = True
        response["project"] = updated
    except RuntimeError as e:
        lines = str(e).strip().splitlines()
        # The end is where it stopped; the reason is often an earlier error that led to it.
        reasons = [x for x in lines[:-40] if re.match(r"[\w.]*(Error|Exception)\w*: ", x)]
        tail = "\n".join([*dict.fromkeys(reasons), *lines[-40:]])
        if "timed out" in str(e):
            warnings.append(f"couldn't confirm the project still loads: {tail}")
        else:
            # Confirmed failure: undo exactly what this call added, leaving the project as it was.
            for d in added_dirs:
                _sh.rmtree(d, ignore_errors=True)
            try:
                from ..models.project import ProjectUpdate
                fresh = project_service.get_project(request.project_id)
                if fresh:
                    project_service.update_project(request.project_id, ProjectUpdate(
                        components=[c for c in fresh.components if c.id not in set(added_names)]))
            except Exception as rb:
                print(f"[Install Batch] Rollback couldn't update project.components: {rb}")
            invalidate_project_caches(request.project_id)
            # When the library was upgraded for this, that may be what the rest of the project can't load with.
            async with _install_lock_for(request.project_id):
                too_new = await library_upgrade.problem_with(project_service.get_project(request.project_id) or project, project_dir, library_before)
            response.update({
                "ok": False, "valid": False, "rolled_back": True,
                "error": _validation_headline(tail) if not too_new else (
                    "This needs a newer component library, and your project doesn't load with that one. Nothing was added, and the project still has "
                    f"version {library_before.version}."), "validation_error": tail,
                "failing_components": _extract_failing_components(tail.splitlines()),
            })
    except Exception as e:
        warnings.append(f"couldn't confirm the project still loads: {e}")
    _lap("load_defs")
    timings["total"] = round(_time.monotonic() - started, 2)
    print(f"[Install Batch] {len(added_names)} instance(s), valid={response['valid']}, timings={timings}", flush=True)
    return response


class InstallSystemDepsRequest(BaseModel):
    formulas: List[str]


@router.get("/system-tools")
async def about_system_tools(names: str):
    """What these programs are, and how to get them on this kind of computer."""
    return system_tools.how([n for n in names.split(",") if re.fullmatch(r"[a-z0-9@._+-]+", n)])


@router.post("/install-system-deps")
async def install_system_deps(request: InstallSystemDepsRequest):
    """Install programs a component needs that aren't Python packages (missing_system_deps in the answer to install-via-cli).
    Only after someone said yes: it changes the computer, not just the project."""
    if not request.formulas:
        raise HTTPException(status_code=400, detail="Nothing to install was named.")

    # Allowlist: only formulas some component in the manifest actually
    # declares under dependencies.brew -- this endpoint takes a plain
    # list of strings from the frontend, and while subprocess.run's list
    # form (no shell involved) already rules out shell injection, nothing
    # else would stop it being used to `brew install` an arbitrary
    # formula unrelated to any real component dependency.
    try:
        manifest = await fetch_manifest()
        allowed = {
            f
            for c in manifest.get("components", [])
            for f in ((c.get("dependencies") or {}).get("brew") or [])
        }
    except Exception:
        allowed = set()
    not_allowed = [f for f in request.formulas if f not in allowed]
    if not_allowed:
        raise HTTPException(
            status_code=400,
            detail=f"Not a known component dependency, refusing to install: {not_allowed}",
        )

    try:
        await asyncio.to_thread(system_tools.install, request.formulas)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"success": True, "installed": request.formulas}


class UpdateComponentAttributesRequest(BaseModel):
    project_id: str
    attributes: dict
    remove: list[str] = []   # settings to take out, back to how the component does it by itself
    check: bool = True   # load the project to see that it still works; off for one of several changes: whoever makes them checks them together and saves the project's own list


@router.patch("/component-instance/{instance_id}/attributes")
async def update_component_instance_attributes(instance_id: str, request: UpdateComponentAttributesRequest):
    """Merge new attributes into an EXISTING component instance's
    defs.yaml -- doesn't touch its type, doesn't re-run the install CLI,
    just edits the instance in place. Filters against schema.json with
    the same alias-mapping install_component_via_cli uses on create, so
    an LLM-authored edit (Dagster AI's "edit" picks) doesn't land
    near-miss field names that fail component validation.
    """
    local_only(request.project_id)
    project = project_service.get_project(request.project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project_dir = project_service._get_project_dir(project)
    if not project_dir.is_absolute():
        project_dir = project_dir.resolve()

    candidates = [
        *project_dir.glob(f"src/*/defs/{instance_id}/defs.yaml"),
        *project_dir.glob(f"*/defs/{instance_id}/defs.yaml"),
    ]
    defs_yaml_path = next(iter(candidates), None)
    if defs_yaml_path is None:
        raise HTTPException(status_code=404, detail=f"No component instance '{instance_id}' found under {project_dir}")

    try:
        parsed = yaml.safe_load(defs_yaml_path.read_text(encoding="utf-8")) or {}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to parse {defs_yaml_path}: {e}")

    component_type = parsed.get("type") or ""
    # Derive the catalog component_id (for schema.json lookup) from the
    # `type:` string's dotted path -- same convention used elsewhere in
    # this codebase (e.g. backend/app/api/components.py's get_component):
    # `<module>.components.<component_id>.<ClassName>`.
    type_parts = component_type.split(".")
    schema_component_id = None
    if "components" in type_parts:
        idx = type_parts.index("components")
        if idx + 1 < len(type_parts):
            schema_component_id = type_parts[idx + 1]

    allowed_keys: Optional[set] = None
    schema_props: dict = {}
    if schema_component_id:
        try:
            schema_candidates = list(project_dir.glob(f"src/*/components/{schema_component_id}/schema.json")) + \
                list(project_dir.glob(f"*/components/{schema_component_id}/schema.json"))
            if schema_candidates:
                import json as _json
                schema = _json.loads(schema_candidates[0].read_text())
                props = schema.get('properties') or schema.get('attributes') or {}
                if isinstance(props, dict):
                    allowed_keys = set(props.keys())
                    schema_props = props
        except Exception as e:
            print(f"[Update Attributes] Warning: couldn't read schema.json for {schema_component_id}: {e}")

    existing_attrs = parsed.get("attributes") or {}
    if not isinstance(existing_attrs, dict):
        existing_attrs = {}
    merged = {k: v for k, v in existing_attrs.items() if k not in request.remove}
    dropped: list[str] = []
    from ..services.saved_paths import for_file
    for k, v in for_file(request.attributes, project_dir).items():
        if allowed_keys is None or k in allowed_keys:
            v, type_ok = coerce_to_schema(schema_props.get(k), v)
            if not type_ok:
                dropped.append(k)
                continue
            merged[k] = v
            continue
        aliased = ATTRIBUTE_ALIAS_MAP.get(k)
        if aliased and aliased in allowed_keys:
            v, shape_ok = coerce_alias_value(aliased, v)
            if shape_ok:
                v, shape_ok = coerce_to_schema(schema_props.get(aliased), v)
            if not shape_ok:
                dropped.append(k)
                continue
            merged[aliased] = v
            continue
        dropped.append(k)
    if dropped:
        print(f"[Update Attributes] Dropped unknown attributes for {instance_id}: {dropped} (schema keys: {sorted(allowed_keys or [])})")

    # Captured for rollback -- Dagster's definitions loading is
    # all-or-nothing, so a bad value here (wrong type, a value that fails
    # the component's own Pydantic validation, anything schema.json's key
    # filtering above doesn't catch) can break loading of the ENTIRE
    # project, not just this one component. Confirmed directly, more than
    # once, this session.
    original_text = defs_yaml_path.read_text(encoding="utf-8")

    parsed["attributes"] = merged
    try:
        defs_yaml_path.write_text(yaml.safe_dump(parsed, sort_keys=False, allow_unicode=True), encoding="utf-8")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to write {defs_yaml_path}: {e}")

    # Keep the Project Components sidebar in sync -- install_component_via_cli
    # registers a ComponentInstance entry on create; if one exists for this
    # instance, its attributes are now stale unless updated too.
    components_list_warning: Optional[str] = None
    from ..models.project import ProjectUpdate
    try:
        existing_component = next((c for c in project.components if c.id == instance_id), None)
        if existing_component is not None and request.check:
            updated_components = [
                c.model_copy(update={"attributes": merged}) if c.id == instance_id else c
                for c in project.components
            ]

            # A changed asset_name is a rename -- any custom lineage edge
            # still pointing at the OLD key would go dangling. A dangling
            # TARGET in defs.yaml's post_processing block doesn't just skip
            # that edge, it crashes loading of the ENTIRE project
            # (DagsterInvalidSubsetError, confirmed directly). Rewrite
            # rather than drop, since the edge is still semantically valid
            # -- it just needs the new name.
            old_asset_name = existing_attrs.get("asset_name")
            new_asset_name = merged.get("asset_name")
            renamed_lineage = None
            if old_asset_name and new_asset_name and old_asset_name != new_asset_name:
                renamed_lineage = [
                    e.model_copy(update={
                        "source": new_asset_name if e.source == old_asset_name else e.source,
                        "target": new_asset_name if e.target == old_asset_name else e.target,
                    })
                    for e in project.custom_lineage
                ]
                renamed_count = sum(
                    1 for e in project.custom_lineage
                    if e.source == old_asset_name or e.target == old_asset_name
                )
                if renamed_count:
                    print(f"[Update Attributes] Rewrote {renamed_count} custom lineage edge(s): '{old_asset_name}' -> '{new_asset_name}'")

            # Same rename handling for group_name/owners/tags overrides --
            # keyed by asset key, so they'd go dangling the same way.
            renamed_overrides = None
            if old_asset_name and new_asset_name and old_asset_name != new_asset_name:
                override = project.asset_field_overrides.get(old_asset_name)
                if override is not None:
                    renamed_overrides = dict(project.asset_field_overrides)
                    del renamed_overrides[old_asset_name]
                    renamed_overrides[new_asset_name] = override
                    print(f"[Update Attributes] Rewrote field overrides: '{old_asset_name}' -> '{new_asset_name}'")

            update_kwargs = {"components": updated_components}
            if renamed_lineage is not None:
                update_kwargs["custom_lineage"] = renamed_lineage
            if renamed_overrides is not None:
                update_kwargs["asset_field_overrides"] = renamed_overrides
            updated_project = project_service.update_project(request.project_id, ProjectUpdate(**update_kwargs))
            if (renamed_lineage is not None or renamed_overrides is not None) and updated_project:
                project_service._write_post_processing_defs_yaml(updated_project)
    except Exception as e:
        # Surfaced below (used to be log-only) -- disk already has the new
        # attributes at this point, so this leaves the sidebar showing
        # stale values with no visible sign of it otherwise.
        print(f"[Update Attributes] Warning: could not sync project.components for {instance_id}: {e}")
        components_list_warning = (
            f"Saved to disk, but couldn't update '{instance_id}' in the project's component "
            f"list -- the sidebar may show stale values until the project reloads. ({e})"
        )

    # Pre-flight check -- catches what schema.json's key filtering above
    # can't (wrong value types, a value that fails the component's own
    # Pydantic validation, missing required fields). Roll back the
    # defs.yaml write rather than leave the project unable to load at all
    # until the user notices on some LATER, unrelated action.
    from ..services.asset_introspection_service import asset_introspection_service
    ok, error = await asset_introspection_service.validate_project_defs_async(project) if request.check else (True, None)
    if not ok:
        defs_yaml_path.write_text(original_text, encoding="utf-8")
        # `project` is the copy read before the change, so its list and names are the ones to go back to.
        restored = project_service.update_project(request.project_id, ProjectUpdate(
            components=project.components, custom_lineage=project.custom_lineage,
            asset_field_overrides=project.asset_field_overrides))
        if restored and existing_attrs.get("asset_name") != merged.get("asset_name"):
            project_service._write_post_processing_defs_yaml(restored)
        raise HTTPException(
            status_code=400,
            detail=f"These changes broke the project's definitions (reverted automatically):\n\n{error}",
        )

    from ..services import agent_asking
    latest = project_service.get_project(request.project_id) if request.check else None
    if latest and agent_asking.follow(latest, project_dir):
        project_service.update_project(request.project_id, ProjectUpdate(components=latest.components))

    return {
        "success": True,
        "component_id": instance_id,
        "component_type": component_type,
        "attributes": merged,
        "dropped_attributes": dropped,
        "components_list_warning": components_list_warning,
    }
