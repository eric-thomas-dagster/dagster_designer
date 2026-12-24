"""Fix the class name in a freshly installed component's `type:`.

The community CLI writes `type: dagster_community_components.<Name>Component` by title-casing the component id
(`dataframe_transformer` -> `DataframeTransformerComponent`). For about one component in five the real class is spelled
differently (`DataFrameTransformerComponent`, `SFTPToDatabaseAssetComponent`, `LinkedInAdsIngestionComponent`...), and
Dagster then says "Component type ... not found" -- the whole project stops loading. The package's own registry
(`dagster_community_components/__init__.py`, class name -> `assets/<category>/<id>/component.py`) knows the real name,
so look it up there, by the component's id.
"""
from __future__ import annotations

import ast
import re
from pathlib import Path

PREFIX = "dagster_community_components."
_cache: dict[str, tuple[float, dict[str, str]]] = {}


def _registry_file(project_dir: Path) -> Path | None:
    for pattern in (".venv/lib/python*/site-packages", ".venv/Lib/site-packages"):
        for sp in project_dir.glob(pattern):
            f = sp / "dagster_community_components" / "__init__.py"
            if f.exists():
                return f
    return None


def load_registry(project_dir: Path) -> dict[str, str]:
    """{class name: 'assets/<category>/<id>/component.py'} from the project's installed package ({} if unavailable)."""
    f = _registry_file(project_dir)
    if f is None:
        return {}
    mtime = f.stat().st_mtime
    hit = _cache.get(str(f))
    if hit and hit[0] == mtime:
        return hit[1]
    try:
        m = re.search(r"_CLASS_PATHS[^=]*=\s*(\{.*?\n\})", f.read_text(encoding="utf-8"), re.S)
        data = ast.literal_eval(m.group(1)) if m else {}
        reg = {k: v for k, v in data.items() if isinstance(k, str) and isinstance(v, str)}
    except Exception:
        reg = {}
    _cache[str(f)] = (mtime, reg)
    return reg


def resolve_component_type(project_dir: Path, component_id: str, type_str: str) -> str:
    """`type_str` with the class name corrected to the one the installed package really has. Anything that isn't a
    community-package type, or that already names a real class, or can't be resolved, is returned unchanged."""
    if not isinstance(type_str, str) or not type_str.startswith(PREFIX):
        return type_str
    reg = load_registry(project_dir)
    if not reg:
        return type_str
    name = type_str[len(PREFIX):]
    if name in reg:
        return type_str
    by_id = [cls for cls, path in reg.items() if path.split("/")[-2:-1] == [component_id]]
    if len(by_id) == 1:
        return PREFIX + by_id[0]
    by_case = [cls for cls in reg if cls.lower() == name.lower()]
    if len(by_case) == 1:
        return PREFIX + by_case[0]
    return type_str


def type_for_component_id(project_dir: Path, component_id: str) -> str | None:
    """`dagster_community_components.<Class>` for a component id, if the project's installed package has it."""
    classes = [cls for cls, path in load_registry(project_dir).items() if path.split("/")[-2:-1] == [component_id]]
    if not classes:
        return None
    guess = "".join(w.title() for w in component_id.split("_")) + "Component"
    return PREFIX + next((c for c in classes if c.lower() == guess.lower()), classes[0])


def package_schema_path(project_dir: Path, component_type: str) -> Path | None:
    """The `schema.json` file a community component ships inside the project's installed package, or None."""
    if not isinstance(component_type, str) or not component_type.startswith(PREFIX):
        return None
    registry_file = _registry_file(project_dir)
    rel = load_registry(project_dir).get(component_type[len(PREFIX):])
    if registry_file is None or not rel:
        return None
    schema_file = registry_file.parent / Path(rel).parent / "schema.json"
    return schema_file if schema_file.exists() else None


def fill_missing_io(project_dir: Path, nodes: list) -> None:
    """Give saved asset nodes the input/output types their step's schema declares. Projects saved on Windows before the
    schema could be found there have none, so nothing in them was offered as a table to read from."""
    seen: dict[str, dict] = {}
    for node in nodes:
        data = node.data
        component_type = data.get("component_type")
        if not component_type or data.get("io_output_type") or data.get("io_input_type"):
            continue
        if component_type not in seen:
            seen[component_type] = (package_schema_json(project_dir, component_type) or {}).get("x-dagster-io") or {}
        inputs, outputs = seen[component_type].get("inputs") or {}, seen[component_type].get("outputs") or {}
        if not inputs and not outputs:
            continue
        data.update({
            "io_input_type": inputs.get("type"), "io_input_required": inputs.get("required", False),
            "io_expected_columns": inputs.get("expected_columns"), "io_compatible_upstream": inputs.get("compatible_upstream"),
            "io_output_type": outputs.get("type"), "io_output_columns": outputs.get("columns"),
        })


def package_schema_json(project_dir: Path, component_type: str) -> dict | None:
    """The `schema.json` a community component ships inside the project's installed dagster_community_components package
    (`assets/<category>/<id>/schema.json`), or None. In package mode (the default) nothing is vendored into the project,
    so this is the only place the catalog's labels, enums, destination lists and field rules live."""
    import json
    schema_file = package_schema_path(project_dir, component_type)
    if schema_file is None:
        return None
    try:
        return json.loads(schema_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
