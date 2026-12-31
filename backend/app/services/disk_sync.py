"""Bring a project's component list in line with files changed outside Designer.

Unlike /discover-components (which clears the list and rebuilds it), this only touches the components whose `defs.yaml` the
change batch names, so everything Designer keeps about the others (labels, layout, extra fields) stays as it was:
- a new `<defs>/<id>/defs.yaml` adds that component;
- an edited one updates its type, attributes and translation, but only when the file uses `attributes:` (the shape discovery
  reads). Components Designer writes in another shape are left alone; the asset graph refresh still picks their changes up;
- a deleted one (or its folder) removes that component.
"""

from __future__ import annotations

import re
import subprocess
from datetime import datetime

from .saved_paths import KEPT_HERE, for_file

# <module>/defs/<id>/defs.yaml or src/<module>/defs/<id>/defs.yaml: the two layouts discovery reads.
_COMPONENT_YAML = re.compile(r"^(?:src/)?[^/]+/defs/(?P<id>[^/]+)/defs\.ya?ml$")
_COMPONENT_DIR = re.compile(r"^(?:src/)?[^/]+/defs/(?P<id>[^/]+)$")


def component_ids_in(changes: list[dict]) -> tuple[set[str], set[str]]:
    """(ids whose defs.yaml was added or edited, ids whose defs.yaml or folder was deleted) in a change batch."""
    touched: set[str] = set()
    deleted: set[str] = set()
    for c in changes:
        path = str(c.get("path", "")).replace("\\", "/").strip("/")
        kind = str(c.get("kind", "")).lower()
        m = _COMPONENT_YAML.match(path)
        if m:
            (deleted if kind == "deleted" else touched).add(m.group("id"))
            continue
        m = _COMPONENT_DIR.match(path)
        if m and kind == "deleted":
            deleted.add(m.group("id"))
    return touched, deleted - touched


def _uses_attributes_shape(project_dir, component_id: str) -> bool:
    import yaml

    for defs_yaml in list(project_dir.glob(f"src/*/defs/{component_id}/defs.yaml")) + list(project_dir.glob(f"*/defs/{component_id}/defs.yaml")):
        try:
            with open(defs_yaml, encoding="utf-8") as f:
                data = yaml.safe_load(f) or {}
        except Exception:
            return False
        return isinstance(data, dict) and "type" in data and isinstance(data.get("attributes"), dict)
    return False


def _found_on_disk(project_service, project) -> dict:
    scratch = project.model_copy(deep=True)
    scratch.components = []
    project_service._discover_components(scratch)
    return {c.id: c for c in scratch.components}


def _differs(project_dir, listed, found) -> bool:
    """Whether the file says something else than Designer's list. A path is written with or without `{{ project_root }}` filled in."""
    def said(c) -> tuple:
        attributes = for_file(c.attributes or {}, project_dir)
        inside = attributes.pop("translation", None)  # either place means the same, see _discover_components
        return c.component_type, attributes, c.translation or inside or None

    kind, attributes, translation = said(found)
    return said(listed.model_copy(update={"attributes": _with_what_is_kept_here(listed.attributes or {}, found.attributes or {}, only=True)})) != (kind, attributes, translation)


def _with_what_is_kept_here(listed: dict, in_file: dict, only: bool = False) -> dict:
    """The file's settings plus what only Designer keeps; with `only`, the listed settings without that."""
    here = {k: v for k, v in listed.items() if k in KEPT_HERE and k not in in_file}
    return {k: v for k, v in listed.items() if k not in here} if only else {**here, **in_file}


def _were_there(root, paths: list[str]) -> set[str]:
    """Which of these missing files git knows. Some steps in the list never had a file, so its absence alone says nothing."""
    def git(*args: str) -> bool:
        r = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10)
        return r.returncode == 0 and bool(r.stdout.strip())

    try:
        return {p for p in paths if git("ls-files", "--", p) or git("log", "-1", "--diff-filter=D", "--format=%h", "--", p)}
    except (OSError, subprocess.SubprocessError):
        return set()


def missed(project_service, project) -> list[dict]:
    """What was added, edited or deleted while nobody had the project open (by hand, `git pull`, another program), as a change batch."""
    root = project_service._get_project_dir(project)
    known = {c.id: c for c in project.components}
    paths = {p.parent.name: p.relative_to(root).as_posix() for pattern in ("*/defs/*/defs.yaml", "src/*/defs/*/defs.yaml") for p in root.glob(pattern)}
    if not paths:  # another layout, or its files aren't there right now: nothing to compare with
        return []
    found = {cid: c for cid, c in _found_on_disk(project_service, project).items() if cid in paths}
    changes = [{"kind": "added", "path": paths[cid]} for cid in sorted(found.keys() - known.keys())]
    changes += [{"kind": "modified", "path": paths[cid]} for cid in sorted(found.keys() & known.keys())
                if _differs(root, known[cid], found[cid]) and _uses_attributes_shape(root, cid)]
    defs = next(iter(paths.values())).rsplit("/", 2)[0]
    gone = [f"{defs}/{cid}/defs.yaml" for cid in sorted(known.keys() - paths.keys())]
    there = _were_there(root, gone) if gone else set()
    return changes + [{"kind": "deleted", "path": p} for p in gone if p in there]


def sync_components(project_service, project_id: str, changes: list[dict]):
    """Apply a change batch to the stored project. Returns (project, summary) or (None, None) when there is no such project."""
    project = project_service.get_project(project_id)
    if project is None:
        return None, None
    summary = {"added": [], "updated": [], "removed": []}
    if getattr(project, "is_dagster_plus", False):
        return project, summary

    touched, deleted = component_ids_in(changes)
    if not touched and not deleted:
        return project, summary

    project_dir = project_service._get_project_dir(project)
    on_disk = _found_on_disk(project_service, project) if touched else {}

    by_id = {c.id: c for c in project.components}
    for cid in sorted(touched):
        found = on_disk.get(cid)
        if found is None:
            continue  # unreadable or not a component file (no `type:`): leave things as they are
        existing = by_id.get(cid)
        if existing is None:
            project.components.append(found)
            summary["added"].append(cid)
        elif _uses_attributes_shape(project_dir, cid):
            if _differs(project_dir, existing, found):
                existing.component_type = found.component_type
                existing.attributes = _with_what_is_kept_here(existing.attributes or {}, found.attributes or {})
                existing.translation = found.translation
                summary["updated"].append(cid)

    for cid in sorted(deleted):
        still_there = list(project_dir.glob(f"src/*/defs/{cid}/defs.yaml")) + list(project_dir.glob(f"*/defs/{cid}/defs.yaml"))
        if cid in by_id and not still_there:
            project.components = [c for c in project.components if c.id != cid]
            summary["removed"].append(cid)

    if any(summary.values()):
        project.updated_at = datetime.now()
        project_service._save_project(project)
    return project, summary
