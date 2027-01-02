"""API endpoints for component registry."""

import asyncio
import json
import os
import subprocess
import time
from pathlib import Path

from fastapi import APIRouter, HTTPException

from ..core.uv_binary import venv_bin_path
from ..models.component import ComponentRegistryResponse, ComponentSchema
from ..services.component_registry import component_registry

router = APIRouter(prefix="/components", tags=["components"])


# Cache for `dg utils inspect-component` results -- a real subprocess call into
# the project's own venv. The schema can't change without the project's component
# code changing (which happens on save/reload, not while a config modal is open),
# so a short TTL avoids re-running it on every "Advanced" click without risking a
# stale schema surviving a real edit for long.
_dg_component_schema_cache: dict[tuple[str, str], tuple[float, "ComponentSchema | None"]] = {}
_DG_SCHEMA_CACHE_TTL_SECONDS = 30
# A schema that resolved is kept much longer than a miss: each one costs a `dg` subprocess (10-20 s) and a project fires one per
# component type on open, so a 30 s lifetime meant re-paying that for every reload. Misses stay short so a component installed or
# fixed a moment later is picked up quickly.
_DG_SCHEMA_HIT_TTL_SECONDS = 10 * 60


def _normalize_json_schema_for_ui(schema, defs: dict, _depth: int = 0):
    """Collapses raw pydantic-v2 JSON Schema conventions into the flatter
    shape ComponentConfigModal already knows how to render (a `type` key
    directly on every field) -- the same shape Designer's built-in registry
    and the community schema.json convention both already use.

    Two conventions `dg utils inspect-component` emits that the modal's
    field-type dispatch (`fieldSchema.type`) can't see through on its own:

    1. `$ref` pointers into `$defs` for nested models (e.g. `workspace`'s
       FabricResource) -- left unresolved, the modal has no `type` or
       `properties` to render at all.
    2. `anyOf: [<real type>, {"type": "string"}]` on EVERY Component field,
       not just genuinely Optional ones -- this is Dagster's own
       "real value OR a `{{ env.VAR }}` template string" convention for
       Resolvable component fields, confirmed live against a real project
       (every one of demo_mode/workspace/assets_by_item_name/... has this
       shape). `fieldSchema.type` is undefined on the wrapper itself, so a
       boolean field fell through to a plain text input showing its raw
       Python-side default, and an object field rendered as
       "[object Object]" -- both symptoms the user hit live, both from this
       same cause. The real type is always the FIRST anyOf branch (`null`
       or the template-string `type: string` variant comes after), so
       picking branch 0 recovers the correct widget type both for this
       convention and for ordinary `Optional[X]` fields.
    """
    if _depth > 12 or not isinstance(schema, dict):
        return schema

    if "$ref" in schema:
        def_name = schema["$ref"].split("/")[-1]
        resolved = defs.get(def_name)
        if isinstance(resolved, dict):
            merged = {**resolved, **{k: v for k, v in schema.items() if k != "$ref"}}
            return _normalize_json_schema_for_ui(merged, defs, _depth + 1)
        return schema

    for union_key in ("anyOf", "oneOf"):
        branches = schema.get(union_key)
        if branches and "type" not in schema:
            non_null = [b for b in branches if isinstance(b, dict) and b.get("type") != "null"]
            if non_null:
                chosen = _normalize_json_schema_for_ui(dict(non_null[0]), defs, _depth + 1)
                merged = dict(chosen)
                for k, v in schema.items():
                    if k != union_key and k not in merged:
                        merged[k] = v
                return merged

    out = dict(schema)
    if isinstance(out.get("properties"), dict):
        out["properties"] = {
            k: _normalize_json_schema_for_ui(v, defs, _depth + 1)
            for k, v in out["properties"].items()
        }
    if isinstance(out.get("items"), dict):
        out["items"] = _normalize_json_schema_for_ui(out["items"], defs, _depth + 1)

    return out


def _backfill_from_schema_json(properties: dict, json_attrs: dict) -> None:
    """Fill UI hints `dg` can't produce (descriptions it drops, enum, ui:widget, labels, field rules) from the
    component's schema.json into `properties`, in place, recursing into nested objects."""
    for field_name, field_schema in properties.items():
        if not isinstance(field_schema, dict):
            continue
        json_field = json_attrs.get(field_name) or {}
        if not field_schema.get("description") and json_field.get("description"):
            field_schema["description"] = json_field["description"]
        if not field_schema.get("enum") and json_field.get("enum"):
            field_schema["enum"] = json_field["enum"]
        if not field_schema.get("ui:widget") and json_field.get("ui:widget"):
            field_schema["ui:widget"] = json_field["ui:widget"]
        # Display label and step grouping (e.g. "destination") -- also schema.json-only. The ingestion
        # wizard uses them to title fields and decide which step a field belongs on.
        if not field_schema.get("label") and json_field.get("label"):
            field_schema["label"] = json_field["label"]
        if not field_schema.get("x-dagster-group") and json_field.get("x-dagster-group"):
            field_schema["x-dagster-group"] = json_field["x-dagster-group"]
        # Field rules (required-unless, conditional visibility, which resource types a saved-connection
        # field accepts) -- schema.json-only as well; the ingestion wizard enforces them.
        for rule_key in ("x-dagster-required-unless", "x-dagster-required-when", "x-dagster-visible-when", "x-dagster-resource-type", "x-dagster-resource-service", "x-dagster-label-by"):
            if rule_key not in field_schema and rule_key in json_field:
                field_schema[rule_key] = json_field[rule_key]
        # A list of connections says it on its items.
        if isinstance(field_schema.get("items"), dict) and isinstance(json_field.get("items"), dict):
            field_schema["items"] = {**{k: v for k, v in json_field["items"].items() if k.startswith("x-dagster-resource-")}, **field_schema["items"]}
        # schema.json's own per-field `required: true`, kept apart from the standard JSON-schema `required`
        # list (which would make the full form demand a conditionally-visible field such as an archive
        # folder). Only the ingestion wizard reads this one.
        if json_field.get("required") is True:
            field_schema["x-dagster-schema-required"] = True
        # Same reasoning, for the structured per-destination
        # credential-field UI (trigger_field/options/template) --
        # also schema.json-only, never derivable from a plain
        # `destination_credentials_url: Optional[str]`.
        if not field_schema.get("x-dagster-destination-fields") and json_field.get("x-dagster-destination-fields"):
            field_schema["x-dagster-destination-fields"] = json_field["x-dagster-destination-fields"]
        # Same for the fields of a nested object (e.g. static_site_publish's protection.* rules on protection.mode):
        # `dg` resolves the nested model, schema.json carries its UI hints.
        if isinstance(field_schema.get("properties"), dict) and isinstance(json_field.get("properties"), dict):
            _backfill_from_schema_json(field_schema["properties"], json_field["properties"])
        if "additionalProperties" not in field_schema and isinstance(json_field.get("additionalProperties"), dict):
            field_schema["additionalProperties"] = json_field["additionalProperties"]


def _find_installed_schema_json(project, component_type: str) -> dict | None:
    """Locate and parse the schema.json for a community-installed component
    instance, reusing the same sandbox/project-dir resolution `get_component`'s
    schema.json fallback (below) already uses.

    Exists to backfill a gap in `dg utils inspect-component`'s own output:
    confirmed live (real project, real `dg` subprocess call, not a guess) that
    `--defs-yaml-json-schema` drops `description` for EVERY field that has a
    `default` -- i.e. nearly every optional field on a real component, since a
    `Field(default=..., description=...)` loses only the description half.
    Required fields (no default) keep theirs. A user looking at e.g.
    ChargebeeIngestionComponent's config modal saw descriptions on asset_name/
    site/api_key (required) but nothing on resources/destination/... (all
    defaulted) -- the Python source and the catalog's hand-maintained
    schema.json both have full descriptions for every field; this is `dg`
    silently dropping them, not a real metadata gap. schema.json isn't
    affected (it's read straight off disk, no model_json_schema() involved),
    so it's a reliable source to patch the live schema's holes from.
    """
    from ..services.project_service import project_service
    from ..services.designer_loc_service import get_state as _get_sandbox_state

    project_dir = project_service._get_project_dir(project)
    directory_name = project.directory_name
    # An imported project's real importable module name (pyproject.toml's
    # root_module) can differ entirely from Designer's own directory_name
    # slug -- confirmed live (chicago_bulls_analytics vs. directory_name
    # project_91204b8f_bulls) -- so try the real root module first and
    # directory_name only as the scaffolded-project fallback.
    root_module = project_service.get_project_root_module(project)
    sandbox_dir = _get_sandbox_state(project.id).dir()
    sandbox_components_dir = sandbox_dir / "src" / sandbox_dir.name / "components"

    components_dir = None
    if sandbox_components_dir.exists():
        components_dir = sandbox_components_dir
    elif (root := project_dir / "src" / root_module / "components").exists():
        components_dir = root
    elif (flat := project_dir / directory_name / "components").exists():
        components_dir = flat
    elif (src := project_dir / "src" / directory_name / "components").exists():
        components_dir = src
    if not components_dir:
        # Package mode: nothing is vendored into the project, but the installed package ships the same schema.json.
        from ..services.component_type_resolver import package_schema_json
        return package_schema_json(project_dir, component_type)

    parts = component_type.split(".")
    component_id: str | None = None
    if "components" in parts:
        idx = parts.index("components")
        if idx + 1 < len(parts):
            component_id = parts[idx + 1]

    schema_files = [components_dir / component_id / "schema.json"] if component_id else list(components_dir.glob("*/schema.json"))
    for schema_file in schema_files:
        if not schema_file.exists():
            continue
        try:
            with open(schema_file) as f:
                data = json.load(f)
        except Exception:
            continue
        if component_id or data.get("component_type") == component_type:
            return data
    from ..services.component_type_resolver import package_schema_json
    return package_schema_json(project_dir, component_type)


def _apply_introspected_fields(schema_out: dict, info: dict | None) -> None:
    """Fill what `dg`'s schema leaves out from what the component class itself declares (scripts/inspect_component.py).

    Never overwrites a value `dg` provided. Class-level `x-*`/`ui:*` hints (e.g. `x-dagster-io`) land at the top of the schema,
    where the canvas looks for them.
    """
    if not info or not info.get("success"):
        return
    properties = schema_out.get("properties")
    if isinstance(properties, dict):
        for name, field_schema in properties.items():
            known = (info.get("fields") or {}).get(name)
            if not isinstance(field_schema, dict) or not isinstance(known, dict):
                continue
            if not field_schema.get("description") and known.get("description"):
                field_schema["description"] = known["description"]
            for key, value in (known.get("extras") or {}).items():
                field_schema.setdefault(key, value)
        # An older name of a setting, read so that older projects load. The form keeps what a step has there, and offers the newer one.
        for name in [n for n, f in properties.items() if isinstance(f, dict) and f.get("ui:hidden") is True]:
            del properties[name]
    for key, value in (info.get("class_extras") or {}).items():
        schema_out.setdefault(key, value)


async def _introspect_component_class(project, component_type: str, env: dict, work_dir) -> dict | None:
    """Ask the project's own Python for the component class's field metadata; None if it can't be read."""
    from ..services.project_service import project_service

    project_dir = project_service._get_project_dir(project)
    python = venv_bin_path(project_dir / ".venv", "python")
    if not python.exists():
        return None
    src_dir = project_dir / "src"
    run_env = dict(env)
    run_env["PYTHONPATH"] = os.pathsep.join(p for p in (str(src_dir) if src_dir.is_dir() else "", env.get("PYTHONPATH", "")) if p)
    try:
        result = await asyncio.to_thread(
            subprocess.run,
            [str(python), "-m", "scripts.inspect_component", component_type],
            cwd=str(Path(__file__).resolve().parent.parent.parent),
            env=run_env,
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            timeout=30,
        )
        last_line = (result.stdout.strip().splitlines() or [""])[-1]
        info = json.loads(last_line)
    except (subprocess.TimeoutExpired, OSError, json.JSONDecodeError):
        return None
    return info if isinstance(info, dict) and info.get("success") and "fields" in info else None


def _stored_schema_path(project, component_type: str):
    from ..services import component_schema_store
    from ..services.project_service import project_service

    return component_schema_store.path_for(project_service._get_project_dir(project), component_type)


_schema_locks: dict[tuple[str, str], asyncio.Lock] = {}


async def _get_component_schema_via_dg(project, component_type: str) -> "ComponentSchema | None":
    """One lookup at a time per component: a second caller waits for the first one's answer instead of starting its own."""
    async with _schema_locks.setdefault((project.id, component_type), asyncio.Lock()):
        return await _look_up_component_schema(project, component_type)


async def _dg_attributes_schema(project, component_type: str, dg_path: Path, work_dir: Path, env: dict) -> dict | None:
    """The same question put to `dg`, for a class that couldn't be read directly. It loads the whole project's components, so it
    takes its turn with everything else that does (they fail when run side by side)."""
    from ..services.asset_introspection_service import get_project_defs_lock

    async with get_project_defs_lock(project.id):
        try:
            # Off the event loop: everything else waiting for the lock would freeze with it.
            result = await asyncio.to_thread(
                subprocess.run,
                [str(dg_path.resolve()), "utils", "inspect-component", component_type, "--defs-yaml-json-schema"],
                cwd=str(work_dir),
                env=env,
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=30,
            )
            full_schema = json.loads(result.stdout) if result.returncode == 0 else {}
        except (subprocess.TimeoutExpired, OSError, json.JSONDecodeError):
            return None
    attributes = (full_schema.get("properties") or {}).get("attributes")
    if not isinstance(attributes, dict):
        return None
    # `dg` splits nested-model $defs between the outer envelope (type + attributes) and the attributes themselves, while every
    # $ref inside has the same "#/$defs/X" form.
    return {**attributes, "$defs": {**full_schema.get("$defs", {}), **attributes.get("$defs", {})}}


async def _look_up_component_schema(project, component_type: str) -> "ComponentSchema | None":
    """Resolve a component's schema by asking the component class itself, in the project's Python (or, when that fails, the
    project's OWN `dg` CLI), instead of guessing from a checked-in schema.json (may not exist) or
    parsing Python source with `ast` (the pre-existing fallback below this
    function's call site -- fragile: no $ref resolution, no nested models,
    whole classes of pydantic field types silently mis-typed).

    `dg utils inspect-component <type> --defs-yaml-json-schema` runs the
    project's own component class through pydantic's real
    `model_json_schema()` and returns the exact schema `dg` itself uses --
    correct for ANY component `dg` can see in that venv, including a
    project-local subclass of a registry component (confirmed live: a demo
    project's `DemoFabricWorkspaceComponent`, which adds fields like
    `demo_mode`/`assets_by_item_name` over its parent, resolved with all of
    them present and correctly typed -- something no schema.json convention
    or AST parse could get right without being told about the subclass).
    """
    cache_key = (project.id, component_type)
    now = time.time()
    if cache_key in _dg_component_schema_cache:
        cached_at, cached_value = _dg_component_schema_cache[cache_key]
        ttl = _DG_SCHEMA_HIT_TTL_SECONDS if cached_value is not None else _DG_SCHEMA_CACHE_TTL_SECONDS
        if now - cached_at < ttl:
            return cached_value

    from ..services.project_service import project_service

    project_dir = project_service._get_project_dir(project)
    venv_dir = project_dir / ".venv"
    dg_path = venv_bin_path(venv_dir, "dg")
    if not dg_path.exists():
        _dg_component_schema_cache[cache_key] = (now, None)
        return None

    work_dir = project_dir
    if project.dagster_package_subdir:
        work_dir = project_dir / project.dagster_package_subdir

    from ..core.uv_binary import project_subprocess_env
    env = project_subprocess_env(project_dir)

    # Taken before looking: an upgrade meanwhile must not get the old version's answer.
    stored_at = _stored_schema_path(project, component_type)
    from ..services import library_forms
    from ..services.component_schema_store import is_stand_in
    introspected = await asyncio.to_thread(library_forms.load, project_dir, component_type)
    if introspected is None or is_stand_in(introspected.get("schema")):
        introspected = await _introspect_component_class(project, component_type, env, work_dir)
        if introspected and component_type.startswith(library_forms.PACKAGE + "."):
            await asyncio.to_thread(library_forms.start, project_dir, venv_bin_path(venv_dir, "python"), env)
    attributes_schema = (introspected or {}).get("schema")
    if not isinstance(attributes_schema, dict):
        attributes_schema = await _dg_attributes_schema(project, component_type, dg_path, work_dir, env)
    stand_in = is_stand_in(attributes_schema)
    if stand_in:
        # Its packages aren't there, or are being installed right now. What the library wrote down about its settings is.
        written = _find_installed_schema_json(project, component_type) or {}
        known = written.get("attributes") or written.get("properties")
        attributes_schema = {"type": "object", "properties": dict(known), "description": written.get("description")} if isinstance(known, dict) and known else None
    if not isinstance(attributes_schema, dict):
        _dg_component_schema_cache[cache_key] = (now, None)
        return None

    try:
        merged_defs = attributes_schema.get("$defs") or {}
        schema_out = dict(attributes_schema)
        if isinstance(schema_out.get("properties"), dict):
            schema_out["properties"] = {
                field_name: _normalize_json_schema_for_ui(field_schema, merged_defs)
                for field_name, field_schema in schema_out["properties"].items()
            }
        if merged_defs:
            schema_out["$defs"] = merged_defs

        # The component class itself is the first source for what `dg` leaves out (descriptions of defaulted fields, UI hints,
        # class-level metadata); schema.json below only fills what is still missing.
        _apply_introspected_fields(schema_out, introspected)

        # Backfill from the component's own installed schema.json, when one
        # exists: descriptions `dg` dropped (see _find_installed_schema_json
        # for the field-with-a-default bug), AND `enum`/`ui:widget` -- UI
        # hints that only ever live in schema.json and never will exist in
        # `dg`'s output, since they aren't real pydantic constraints (a
        # plain `destination: Optional[str]` has no Literal/Enum type, so
        # `dg` has no way to know "snowflake/bigquery/postgres/..." are the
        # only valid values -- that enum is Designer-catalog-authored UI
        # metadata, confirmed live: notion_ingestion's schema.json declares
        # it, chargebee_ingestion's (and 100 other components') didn't,
        # rendering as a plain text box instead of a picker for exactly
        # that reason).
        if isinstance(schema_out.get("properties"), dict):
            installed_schema = _find_installed_schema_json(project, component_type)
            if installed_schema:
                json_attrs = installed_schema.get("attributes") or installed_schema.get("properties") or {}
                _backfill_from_schema_json(schema_out["properties"], json_attrs)
                # `dg` sorts fields by name. The author listed what matters first, and the form follows that.
                order = {name: i for i, name in enumerate(json_attrs)}
                schema_out["properties"] = dict(sorted(schema_out["properties"].items(), key=lambda kv: order.get(kv[0], len(order))))

        component = ComponentSchema(
            name=component_type.split(".")[-1],
            type=component_type,
            module="project",
            category="custom",
            description=attributes_schema.get("description") or None,
            icon="package",
            schema=schema_out,
        )
        if stand_in:
            return component  # asked again next time
        _dg_component_schema_cache[cache_key] = (now, component)
        from ..services import component_schema_store
        if stored_at == _stored_schema_path(project, component_type):
            await asyncio.to_thread(component_schema_store.save, stored_at, component)
        return component
    except AttributeError:
        _dg_component_schema_cache[cache_key] = (now, None)
        return None


async def _is_newest_and_being_read(project, component_type: str) -> bool:
    """The first minute of the newest library version on this computer: its forms are being worked out, and working out this one
    as well would take 10 seconds next to it. What the library publishes describes that same version."""
    from ..services import library_forms, library_versions
    from ..services.project_service import project_service
    from .templates_registry import _latest_library_release

    if not component_type.startswith(library_forms.PACKAGE + "."):
        return False
    project_dir = project_service._get_project_dir(project)
    if not await asyncio.to_thread(library_forms.being_made, project_dir) or library_forms.load(project_dir, component_type):
        return False
    return await asyncio.to_thread(library_versions.installed_version, project_dir) == await _latest_library_release()


@router.get("/project/{project_id}/custom")
async def list_project_custom_components(project_id: str):
    """List component types defined by the project's OWN code -- not
    Designer's built-in registry, not a community-installed component (both
    already covered by the palette's other sections).

    `dg list components --json` enumerates every component type visible in
    the project's venv, which includes framework/vendor components it
    happens to depend on (dagster.*, dagster_dbt.*, ...) alongside anything
    the project itself defines. Filtering to keys under the project's own
    root_module namespace (e.g. "stellantis_financial_services.") isolates
    just the hand-written ones -- confirmed live, this correctly picks out
    a project's own DemoFabricWorkspaceComponent while excluding the
    dozens of dagster.* built-ins the same `dg list components` call
    also returns for that project.
    """
    from ..services.project_service import project_service

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    project_dir = project_service._get_project_dir(project)
    venv_dir = project_dir / ".venv"
    dg_path = venv_bin_path(venv_dir, "dg")
    if not dg_path.exists():
        return {"components": []}

    root_module = project_service.get_project_root_module(project)
    work_dir = project_dir / project.dagster_package_subdir if project.dagster_package_subdir else project_dir

    from ..services import own_components
    kept = await asyncio.to_thread(own_components.path_for, project_dir, work_dir, root_module)
    known = await asyncio.to_thread(own_components.load, kept)
    if known is not None:
        return {"components": known}

    from ..core.uv_binary import project_subprocess_env
    env = project_subprocess_env(project_dir)

    # Same per-project lock every other dg/uv subprocess call against this
    # project's shared on-disk state uses -- see the matching comment on the
    # inspect-component call in get_component(). Without it, this raced
    # with the flurry of other dg/asset-introspection calls that fire when
    # a project is first opened and silently came back empty, even though a
    # standalone call moments later succeeded -- confirmed live.
    from ..services.asset_introspection_service import get_project_defs_lock
    async with get_project_defs_lock(project_id):
        try:
            result = await asyncio.to_thread(
                subprocess.run,
                [str(dg_path.resolve()), "list", "components", "--json"],
                cwd=str(work_dir),
                env=env,
                capture_output=True,
                text=True, encoding="utf-8", errors="replace",
                timeout=30,
            )
        except (subprocess.TimeoutExpired, OSError):
            return {"components": []}

    if result.returncode != 0:
        return {"components": []}

    try:
        items = json.loads(result.stdout).get("items", [])
    except json.JSONDecodeError:
        return {"components": []}

    prefix = f"{root_module}."
    custom = [
        {
            "type": item["key"],
            "name": item["key"].rsplit(".", 1)[-1],
            "description": (item.get("summary") or "").split("\n\n")[0],
            "category": "custom",
            "icon": "package",
        }
        for item in items
        if isinstance(item.get("key"), str) and item["key"].startswith(prefix)
    ]
    if items:  # dg always lists Dagster's own: nothing at all means it couldn't look
        await asyncio.to_thread(own_components.save, kept, custom)
    return {"components": custom}


@router.get("", response_model=ComponentRegistryResponse)
async def list_components(category: str | None = None):
    """List all available Dagster components.

    Args:
        category: Optional category filter (dbt, fivetran, sling, dlt)
    """
    await asyncio.to_thread(component_registry.initialize)
    if category:
        components = component_registry.get_components_by_category(category)
    else:
        components = component_registry.get_all_components()

    return ComponentRegistryResponse(
        components=components,
        total=len(components),
    )


@router.get("/{component_type:path}")
async def get_component(component_type: str, project_id: str | None = None):
    """Get a specific component by type.

    Args:
        component_type: Component type (e.g., dagster_dbt.DbtProjectComponent)
        project_id: Optional project ID to check for installed community components
    """
    await asyncio.to_thread(component_registry.initialize)
    # First check built-in component registry
    component = component_registry.get_component(component_type)

    # If not found by exact match, try fuzzy matching by class name
    # This handles project-specific module paths like "project_xxx.dagster_designer_components.DbtProjectWithTranslatorComponent"
    if not component:
        # Extract the class name from the component type
        class_name = component_type.split('.')[-1] if '.' in component_type else component_type

        # Try to find a component with matching class name
        all_components = component_registry.get_all_components()
        for comp in all_components:
            comp_class_name = comp.type.split('.')[-1] if '.' in comp.type else comp.type
            if comp_class_name == class_name:
                component = comp
                break

    # If project_id not provided but component_type looks project-specific, try to extract project from type
    if not project_id and '.' in component_type and 'components' in component_type:
        # Extract directory name from component type like "project_xxx_yyy.components.foo.FooComponent"
        parts = component_type.split('.')
        if parts[0].startswith('project_'):
            directory_name = parts[0]
            # Find project by directory_name
            from ..services.project_service import project_service
            for proj in project_service.projects.values():
                if proj.directory_name == directory_name:
                    project_id = proj.id
                    break

    if not component and project_id:
        # Check for installed community component
        from ..services.project_service import project_service
        from ..services.designer_loc_service import get_state as _get_sandbox_state
        from pathlib import Path
        import yaml

        project = project_service.get_project(project_id)
        if project and project_service.still_installing(project_id):
            from ..services import early_form
            early = await early_form.form_of(component_type)
            if early:
                return early
        if project:
            # Ask the project's own Python first: accurate for ANY component it can import (built-in, community-installed, or
            # written in the project), with or without a schema.json. The schema.json / AST-parsing paths below are for a project
            # with no usable venv yet, or a type that can't be loaded.
            #
            # A schema stored from before needs no process.
            from ..services import component_schema_store
            stored = await asyncio.to_thread(
                lambda: component_schema_store.load(_stored_schema_path(project, component_type)))
            if stored:
                return stored
            if await _is_newest_and_being_read(project, component_type):
                from ..services import early_form
                early = await early_form.form_of(component_type)
                if early:
                    return early
            dg_schema = await _get_component_schema_via_dg(project, component_type)
            if dg_schema:
                return dg_schema

            project_dir = project_service._get_project_dir(project)
            directory_name = project.directory_name
            # The on-disk Python package a component actually lives under is
            # [tool.dg.project].root_module, which only equals Designer's own
            # directory_name for projects Designer itself scaffolded. A
            # quickstart-based project (e.g. "synthetic_commerce") keeps its
            # own root_module regardless of what Designer names its project
            # folder (e.g. "project_6a9e2754_synthetic_commerce_3") -- using
            # directory_name here meant the flat/src candidates below never
            # existed on disk, so a real, just-installed component's
            # schema.json was never found. Confirmed live: a fresh
            # synthetic_commerce install's schema.json sat at
            # src/synthetic_commerce/components/synthetic_data_generator/
            # while this was probing src/project_6a9e2754_synthetic_commerce_3/components/.
            root_module = project_service.get_project_root_module(project)

            # Community components installed via `dagster-component add` land
            # in the Designer sandbox (`~/.dagster-designer/designer-locs/ds_<pid>/`),
            # NOT the project backend dir. Check the sandbox first — a fresh
            # install lives there and only there until it's promoted to the
            # project repo. Falling back to the project dir catches the case
            # where the user has already promoted the component into their repo.
            sandbox_dir = _get_sandbox_state(project_id).dir()
            sandbox_module = sandbox_dir.name
            sandbox_components_dir = sandbox_dir / "src" / sandbox_module / "components"

            components_dir = None
            if sandbox_components_dir.exists():
                components_dir = sandbox_components_dir
            elif (flat := project_dir / directory_name / "components").exists():
                components_dir = flat
            elif (src := project_dir / "src" / directory_name / "components").exists():
                components_dir = src
            elif root_module != directory_name and (root_src := project_dir / "src" / root_module / "components").exists():
                components_dir = root_src

            if components_dir:
                # Locate the component's directory. Two supported shapes:
                #   1. Fully-qualified module path, e.g.
                #      "<pkg>.components.rest_api_fetcher.RestApiFetcher"
                #      → `component_id = "rest_api_fetcher"`
                #   2. Community catalog type, e.g.
                #      "dagster_component_templates.CronScheduleComponent"
                #      → no `.components.` segment; match against each
                #        installed component's `schema.json[component_type]`.
                # The second case is how the community palette exposes types,
                # so it's the common path for anything installed via
                # `dagster-component add`.
                import json as _json
                parts = component_type.split('.')
                component_id: str | None = None

                if 'components' in parts:
                    idx = parts.index('components')
                    if idx + 1 < len(parts):
                        component_id = parts[idx + 1]

                if component_id is None and components_dir.exists():
                    for candidate in components_dir.iterdir():
                        if not candidate.is_dir():
                            continue
                        schema_file = candidate / "schema.json"
                        if not schema_file.exists():
                            continue
                        try:
                            with open(schema_file, 'r') as f:
                                schema_probe = _json.load(f)
                        except Exception:
                            continue
                        if schema_probe.get('component_type') == component_type:
                            component_id = candidate.name
                            break

                if component_id:
                        component_dir = components_dir / component_id

                        # First check if schema.json exists (from installed community component)
                        schema_file = component_dir / "schema.json"
                        if schema_file.exists():
                            try:
                                import json
                                with open(schema_file, 'r') as f:
                                    schema_data = json.load(f)

                                # Also get manifest data if available
                                manifest_file = component_dir / "manifest.yaml"
                                manifest_data = {}
                                if manifest_file.exists():
                                    with open(manifest_file, 'r') as f:
                                        manifest_data = yaml.safe_load(f)

                                # Transform schema format: convert "attributes" to "properties" for JSON Schema compatibility
                                transformed_schema = {}
                                if 'attributes' in schema_data:
                                    transformed_schema['properties'] = schema_data['attributes']
                                    # Extract required fields
                                    required = []
                                    for field_name, field_def in schema_data['attributes'].items():
                                        if field_def.get('required'):
                                            required.append(field_name)
                                    if required:
                                        transformed_schema['required'] = required
                                    # x-dagster-io (input/output type contract, e.g. "dataframe")
                                    # was being silently dropped here -- it lives alongside
                                    # "attributes" in the source schema.json, not inside it, so
                                    # copying `attributes` alone left it out. The frontend's
                                    # asset pickers (ComponentConfigModal) rely on this to filter
                                    # to only DataFrame-producing upstream assets; without it
                                    # every asset in the project looked equally valid.
                                    if 'x-dagster-io' in schema_data:
                                        transformed_schema['x-dagster-io'] = schema_data['x-dagster-io']
                                else:
                                    # If already in correct format, use as-is
                                    transformed_schema = schema_data.get('schema', schema_data)

                                from ..models.component import ComponentSchema
                                return ComponentSchema(
                                    name=manifest_data.get('name', schema_data.get('name', component_id)),
                                    type=component_type,
                                    category=manifest_data.get('category', schema_data.get('category', 'unknown')),
                                    module='community',
                                    description=manifest_data.get('description', schema_data.get('description', '')),
                                    icon=schema_data.get('icon', 'package'),
                                    schema=transformed_schema
                                )
                            except Exception as e:
                                print(f"Error loading schema.json for {component_id}: {e}")
                                import traceback
                                traceback.print_exc()
                                # Fall through to AST parsing

                        manifest_file = component_dir / "manifest.yaml"
                        if manifest_file.exists():
                            try:
                                with open(manifest_file, 'r') as f:
                                    manifest_data = yaml.safe_load(f)

                                # Try to dynamically load the component class to get schema
                                from ..models.component import ComponentSchema
                                component_file = component_dir / f"{component_id}.py"

                                # Generate schema from Pydantic model fields
                                schema = {
                                    "properties": {},
                                    "required": []
                                }

                                # Parse the Python file using AST to extract Pydantic fields
                                try:
                                    import ast

                                    with open(component_file, 'r') as f:
                                        source_code = f.read()

                                    tree = ast.parse(source_code)

                                    # Find the component class
                                    class_name = parts[-1]  # Last part is class name

                                    for node in ast.walk(tree):
                                        if isinstance(node, ast.ClassDef) and node.name == class_name:
                                            # Extract field annotations
                                            for item in node.body:
                                                if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
                                                    field_name = item.target.id

                                                    # Skip internal/inherited fields
                                                    if field_name.startswith('_') or field_name in ['model_config', 'model_fields']:
                                                        continue

                                                    # Extract type from annotation
                                                    field_type = 'string'
                                                    is_required = True

                                                    # Check if Optional (Union with None)
                                                    if isinstance(item.annotation, ast.Subscript):
                                                        if isinstance(item.annotation.value, ast.Name):
                                                            if item.annotation.value.id == 'Optional':
                                                                is_required = False

                                                            # Get the actual type
                                                            if hasattr(item.annotation, 'slice'):
                                                                if isinstance(item.annotation.slice, ast.Name):
                                                                    type_name = item.annotation.slice.id
                                                                    if type_name in ['int', 'float']:
                                                                        field_type = 'number'
                                                                    elif type_name == 'bool':
                                                                        field_type = 'boolean'
                                                    elif isinstance(item.annotation, ast.Name):
                                                        type_name = item.annotation.id
                                                        if type_name in ['int', 'float']:
                                                            field_type = 'number'
                                                        elif type_name == 'bool':
                                                            field_type = 'boolean'

                                                    # Extract description from Field() call
                                                    description = ""
                                                    if item.value and isinstance(item.value, ast.Call):
                                                        if isinstance(item.value.func, ast.Name) and item.value.func.id == 'Field':
                                                            for keyword in item.value.keywords:
                                                                if keyword.arg == 'description':
                                                                    if isinstance(keyword.value, ast.Constant):
                                                                        description = keyword.value.value
                                                                elif keyword.arg == 'default':
                                                                    # Has default, so not required
                                                                    is_required = False

                                                    # Try to extract enum values from description
                                                    # Look for patterns like: 'option1', 'option2', 'option3'
                                                    # or: "option1", "option2", "option3"
                                                    # or: GET, POST, PUT, DELETE (uppercase words)
                                                    import re
                                                    enum_values = []
                                                    if description:
                                                        # First try: Match quoted values
                                                        matches = re.findall(r"['\"]([^'\"]+)['\"]", description)
                                                        if matches and len(matches) > 1:
                                                            enum_values = matches
                                                        # Second try: Match uppercase words in comma-separated list
                                                        # Pattern: word(, word)+ followed by optional ", etc."
                                                        elif re.search(r'\b[A-Z]{2,}(?:,\s*[A-Z]{2,})+(?:,\s*etc\.?)?', description):
                                                            matches = re.findall(r'\b([A-Z]{2,})\b', description)
                                                            # Filter out common words like "HTTP", "API", etc.
                                                            filtered = [m for m in matches if m not in ['HTTP', 'API', 'URL', 'JSON', 'CSV', 'XML']]
                                                            if len(filtered) > 1:
                                                                enum_values = filtered

                                                    field_schema = {
                                                        "type": field_type,
                                                        "description": description
                                                    }

                                                    if enum_values:
                                                        field_schema["enum"] = enum_values

                                                    schema["properties"][field_name] = field_schema

                                                    if is_required:
                                                        schema["required"].append(field_name)

                                            break

                                except Exception as e:
                                    print(f"Could not parse component schema: {e}")
                                    import traceback
                                    traceback.print_exc()

                                component = ComponentSchema(
                                    name=manifest_data.get('name', component_id.replace('_', ' ').title()),
                                    module="community",
                                    type=component_type,
                                    description=manifest_data.get('description', ''),
                                    schema=schema,
                                    category=manifest_data.get('category', 'community'),
                                    icon="package"
                                )
                            except Exception as e:
                                print(f"Error loading community component: {e}")
                                import traceback
                                traceback.print_exc()

    if not component:
        raise HTTPException(status_code=404, detail="Component not found")

    return component
