"""Taking a step out of a project so that it can be put back exactly: Undo and Redo on the map.

What a removal changed is kept as before/after pairs. Putting back only touches what is still as the removal left it, so an
edit made in between is never overwritten.
"""
import uuid
from collections import OrderedDict
from pathlib import Path

_MAX_FILE = 2_000_000
_KEEP = 60
_kept: "OrderedDict[str, dict]" = OrderedDict()


def files_of(project_dir: Path) -> dict[str, bytes]:
    """Everything in the project's defs folders, by path from the project."""
    out = {}
    for root in [*project_dir.glob("src/*/defs"), *project_dir.glob("*/defs")]:
        for f in root.rglob("*"):
            if "__pycache__" in f.parts or not f.is_file() or f.stat().st_size > _MAX_FILE:
                continue
            out[f.relative_to(project_dir).as_posix()] = f.read_bytes()
    return out


def _parts(project) -> dict[str, dict]:
    return {
        "components": {c.id: c.model_copy(deep=True) for c in project.components},
        "custom_lineage": {(e.source, e.target): e.model_copy(deep=True) for e in project.custom_lineage},
        "asset_field_overrides": {k: v.model_copy(deep=True) for k, v in project.asset_field_overrides.items()},
        "nodes": {n.id: n.model_copy(deep=True) for n in project.graph.nodes},
        "edges": {e.id: e.model_copy(deep=True) for e in project.graph.edges},
    }


def changes(before: dict, after: dict) -> dict:
    return {k: (before.get(k), after.get(k)) for k in [*before, *(k for k in after if k not in before)] if before.get(k) != after.get(k)}


def snapshot(project, project_dir: Path) -> dict:
    return {**_parts(project), "files": files_of(project_dir)}


def keep(project_id: str, before: dict, after: dict) -> str:
    token = uuid.uuid4().hex
    _kept[token] = {"project_id": project_id, **{part: changes(before[part], after[part]) for part in before}}
    while len(_kept) > _KEEP:
        _kept.popitem(last=False)
    return token


def kept(project_id: str, token: str) -> dict | None:
    record = _kept.get(token)
    return record if record and record["project_id"] == project_id else None


def forget(token: str) -> None:
    _kept.pop(token, None)


def put_back_parts(project, record: dict) -> dict[str, dict]:
    """The project's parts with the removal's changes reversed."""
    now = _parts(project)
    for part, items in now.items():
        for key, (was, became) in record[part].items():
            # A step's place and status on the map change all the time: whether it is there is what counts.
            if part in ("nodes", "edges"):
                if was is not None and key not in items:
                    items[key] = was
                elif was is None:
                    items.pop(key, None)
            elif items.get(key) == became:
                if was is None:
                    items.pop(key, None)
                else:
                    items[key] = was
    return now


def files_to_put_back(project_dir: Path, record: dict) -> dict[str, bytes | None]:
    """Asked before the project is saved (which writes files itself)."""
    out = {}
    for name, (was, became) in record["files"].items():
        f = project_dir / name
        if (f.read_bytes() if f.is_file() else None) == became:
            out[name] = was
    return out


def write_files(project_dir: Path, files: dict[str, bytes | None]) -> None:
    for name, content in files.items():
        f = project_dir / name
        if content is None:
            f.unlink(missing_ok=True)
        else:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(content)
