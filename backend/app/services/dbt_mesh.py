"""dbt projects that use each other's models: `ref('other_project', 'model')`, which dbt calls a mesh. dbt Cloud knows the other project
by itself; anywhere else dbt is told by the add-on dbt-loom, which reads the other project's manifest."""

import json
import re
from pathlib import Path
from typing import Any, Iterator

import yaml

from ..core.project_files import SKIP_DIRS, find_files

MADE = ("model", "seed", "snapshot")
_REF = re.compile(r"""\bref\(\s*['"](\w+)['"]\s*,\s*['"]\w+['"]""")
_SKIP = SKIP_DIRS | {"target", "dbt_packages"}


def _read(file: Path) -> dict:
    try:
        found = yaml.safe_load(file.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError, UnicodeDecodeError):
        return {}
    return found if isinstance(found, dict) else {}


def name_of(dbt_root: Path) -> str:
    return str(_read(dbt_root / "dbt_project.yml").get("name") or dbt_root.name)


def here(root: Path) -> dict[str, Path]:
    """{name: folder} of every dbt project in this Dagster project."""
    return {name_of(f.parent): f.parent for f in find_files(root, "dbt_project.yml", _SKIP)}


def _sql(dbt_root: Path) -> Iterator[str]:
    for folder in _read(dbt_root / "dbt_project.yml").get("model-paths") or ["models"], ["snapshots"], ["tests"], ["analyses"]:
        for f in folder:
            for file in sorted((dbt_root / str(f)).rglob("*.sql")):
                yield file.read_text(encoding="utf-8", errors="replace")


def _own_loom(dbt_root: Path) -> set[str]:
    """The projects somebody set up dbt-loom for in this one themselves."""
    return {str(m["name"]) for m in _read(dbt_root / "dbt_loom.config.yml").get("manifests") or [] if isinstance(m, dict) and m.get("name")}


def uses(root: Path, dbt_root: Path) -> tuple[list[str], list[str], list[str]]:
    """The other dbt projects this one takes models from: those in this Dagster project, those the person's own dbt-loom settings bring,
    and those nobody knows where to find."""
    installed = dbt_root / "dbt_packages"
    packages = {name_of(d) for d in installed.iterdir() if d.is_dir()} if installed.is_dir() else set()
    named = {n for text in _sql(dbt_root) for n in _REF.findall(text)} - packages - {name_of(dbt_root)}
    listed = {str(p["name"]) for p in _read(dbt_root / "dependencies.yml").get("projects") or [] if isinstance(p, dict) and p.get("name")}
    projects, own = here(root), _own_loom(dbt_root)
    found = sorted((named | listed | own) & set(projects) - {name_of(dbt_root)})
    return found, sorted(own - set(found)), sorted(named - set(found) - own)


def without_borrowed(manifest: dict) -> dict:
    """A manifest with only the project's own models. The ones of another project have no file here; they are under `borrowed`."""
    nodes = manifest.get("nodes") or {}
    borrowed = {k: n for k, n in nodes.items() if n.get("resource_type") in MADE and "original_file_path" in n and not n["original_file_path"]}
    return {**manifest, "nodes": {k: n for k, n in nodes.items() if k not in borrowed}, "borrowed": borrowed} if borrowed else manifest


def settings_for(root: Path, dbt_root: Path, _asking: tuple[str, ...] = ()) -> dict[str, str]:
    """What dbt needs in its environment to find the models of the other projects here. Empty for a project that uses none."""
    from . import dbt_edit

    found, _, _ = uses(root, dbt_root)
    if not found:
        return {}
    me, projects = name_of(dbt_root), here(root)
    folder = root / ".designer_dagster_home" / "dbt_upstream" / me
    folder.mkdir(parents=True, exist_ok=True)
    listed = []
    for other in found:
        manifest = projects[other] / "target" / "manifest.json"
        if not manifest.exists() and other not in _asking:
            dbt_edit.run_dbt(root, projects[other], "parse", _asking=(*_asking, me))
        if not manifest.exists():
            continue
        read: dict[str, Any] = json.loads(manifest.read_text(encoding="utf-8"))
        # A group is only known in its own project, and dbt-loom passes on its name without it.
        nodes = {k: {**n, "group": None, "config": {c: v for c, v in (n.get("config") or {}).items() if c != "group"}}
                 for k, n in (read.get("nodes") or {}).items() if n.get("package_name") == other and n.get("resource_type") in MADE}
        (folder / f"{other}.json").write_text(json.dumps({**read, "nodes": nodes}), encoding="utf-8")
        listed.append({"name": other, "type": "file", "config": {"path": (folder / f"{other}.json").absolute().as_posix()}})
    config = folder / "dbt_loom.config.yml"
    config.write_text(json.dumps({"manifests": listed}), encoding="utf-8")
    return {"DBT_LOOM_CONFIG": str(config.absolute())}
