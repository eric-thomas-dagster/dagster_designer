"""Draft store — persistence for AppManagedComponent-shaped records
authored in Designer against a target code location (customer's cloud
loc or the sandbox), pending promotion via PR.

Storage: `~/.dagster-designer/drafts/<project_id>.json`, one JSON file
per Designer project holding an array of drafts.

This is the piece that gives Designer its "safe scratch" story:
Dagster+'s live `setAppManagedComponent` is replaced with a draft that
lives outside the code location's mutable state, git is the source of
truth, and promotion happens explicitly via PR (M4).
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field


DRAFTS_ROOT = Path.home() / ".dagster-designer" / "drafts"
DRAFTS_ROOT.mkdir(parents=True, exist_ok=True)

# One lock per project -- create_draft/update_draft/delete_draft are all
# read-modify-write over the same per-project JSON file. Without this,
# two near-simultaneous calls (e.g. batch-promoting several sandbox
# components back to back) both read the same list, and whichever writes
# last silently discards the other's change -- the same class of bug
# fixed in designer_loc_service's sandbox writes.
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _lock_for(project_id: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(project_id, threading.Lock())


DraftStatus = Literal["draft", "promoted"]


class Draft(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    project_id: str
    # Target code location the draft is authored against. For Dagster+
    # customer locs this is the loc's real name (e.g. `data-eng-pipeline`);
    # for the Designer sandbox this is the sentinel `__sandbox__`.
    location_name: str
    # Which Dagster+ deployment the location lives in — long-lived
    # (`prod`, `data-eng-staging`, …) or branch (commit-hash-named).
    # None for legacy drafts + sandbox drafts.
    deployment_name: str | None = None
    component_type: str          # fully qualified Python class path
    component_id: str            # slot key, e.g. `ScheduledJobComponent[2]`
    attributes: str              # YAML string (matches Dagster+'s shape)
    title: str | None = None
    # Library components that only make sense together (a job and what starts it), landing in one pull request:
    # [{component_id, name, attributes}]. `attributes` then only shows them.
    pieces: list[dict] = Field(default_factory=list)
    # A change to a file that is there already: {path, before, after}. `attributes` then shows the lines that change.
    edit: dict | None = None
    status: DraftStatus = "draft"
    # PR link once promoted (M4).
    promoted_pr_url: str | None = None
    created_at: float = Field(default_factory=time.time)
    updated_at: float = Field(default_factory=time.time)


def _path(project_id: str) -> Path:
    return DRAFTS_ROOT / f"{project_id}.json"


def _read(project_id: str) -> list[Draft]:
    p = _path(project_id)
    if not p.exists():
        return []
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        return [Draft(**d) for d in raw]
    except Exception as e:
        # Silently returning [] here used to mean a corrupt file (a
        # truncated write from a crash mid-save, a hand-edit gone wrong)
        # read back as "no drafts" -- and the NEXT create/update/delete
        # would then overwrite it with that empty list, permanently
        # losing every draft that was actually there with no error ever
        # surfaced. Archive the unreadable file instead of silently
        # discarding it, so there's always something to recover from.
        try:
            bad_path = p.with_suffix(f".corrupt-{int(time.time())}.json")
            p.rename(bad_path)
            print(f"[drafts] {p} failed to parse ({e}); archived as {bad_path}")
        except Exception as archive_err:
            print(f"[drafts] {p} failed to parse ({e}); could not archive it either: {archive_err}")
        return []


def _write(project_id: str, drafts: list[Draft]) -> None:
    # Atomic: write to a sibling temp file and rename over the real path.
    # A plain write_text() truncates the target first -- a crash or a
    # kill signal mid-write (this is exactly the kind of file a backend
    # restart during a save could hit) left a half-written, unparseable
    # JSON file, which _read above used to treat as "no drafts" and the
    # next save would then make that loss permanent.
    final_path = _path(project_id)
    tmp_path = final_path.with_suffix(".tmp")
    tmp_path.write_text(json.dumps([d.model_dump() for d in drafts], indent=2), encoding="utf-8")
    os.replace(tmp_path, final_path)


def list_drafts(project_id: str) -> list[Draft]:
    return _read(project_id)


def get_draft(project_id: str, draft_id: str) -> Draft | None:
    return next((d for d in _read(project_id) if d.id == draft_id), None)


def create_draft(
    project_id: str,
    location_name: str,
    component_type: str,
    attributes: str,
    deployment_name: str | None = None,
    component_id: str | None = None,
    title: str | None = None,
    pieces: list[dict] | None = None,
    edit: dict | None = None,
) -> Draft:
    with _lock_for(project_id):
        drafts = _read(project_id)
        # Auto-generate `<TypeShortName>[<n>]` slot when not provided,
        # matching Dagster+'s `SetAppManagedComponentMutation` variable
        # shape. `n` = next unused index for this (deployment, location, type).
        if not component_id:
            short = component_type.rsplit(".", 1)[-1]
            used = {
                int(d.component_id[len(short) + 1:-1])
                for d in drafts
                if d.location_name == location_name
                and d.deployment_name == deployment_name
                and d.component_type == component_type
                and d.component_id.startswith(f"{short}[")
                and d.component_id.endswith("]")
                and d.component_id[len(short) + 1:-1].isdigit()
            }
            n = 0
            while n in used:
                n += 1
            component_id = f"{short}[{n}]"

        draft = Draft(
            project_id=project_id,
            location_name=location_name,
            deployment_name=deployment_name,
            component_type=component_type,
            component_id=component_id,
            attributes=attributes,
            title=title,
            pieces=pieces or [],
            edit=edit,
        )
        drafts.append(draft)
        _write(project_id, drafts)
        return draft


def add_checks(project_id: str, location_name: str, deployment_name: str | None, component_type: str, asset: str, checks: dict, schedule: dict | None = None) -> Draft:
    """A new check, with the others that wait for the same project: they go out as one pull request. `schedule`: what also runs it by itself."""
    import yaml
    waiting = next((d for d in list_drafts(project_id) if d.status == "draft" and d.pieces and (d.location_name, d.deployment_name, d.component_type) == (location_name, deployment_name, component_type)), None)
    pieces = [dict(p) for p in waiting.pieces] if waiting else [{"component_id": "enhanced_data_quality_checks", "name": f"{asset.replace('/', '_')}_checks", "attributes": {"data_source_type": "dataframe", "assets": {}}}]
    settings = pieces[0]["attributes"]
    added: set[str] = set()
    for key, kinds in checks["assets"].items():
        names = {e["name"] for entries in kinds.values() for e in entries}
        added |= {f"{key}:{n}" for n in names}
        there = settings["assets"].get(key) or {}
        kept = {kind: [e for e in entries if e.get("name") not in names] for kind, entries in there.items()}  # the same name again replaces it
        for kind, entries in kinds.items():
            kept[kind] = kept.get(kind, []) + entries
        settings["assets"][key] = {kind: entries for kind, entries in kept.items() if entries}
    pieces = [pieces[0], *(p for p in pieces[1:] if not added & set(p["attributes"].get("asset_check_keys") or []))]
    if schedule:
        pieces.append({"component_id": "cron_schedule", "name": schedule["schedule_name"], "attributes": schedule})
    count = sum(len(entries) for kinds in settings["assets"].values() for entries in kinds.values())
    assets = list(settings["assets"])
    title = f"{count} check{'' if count == 1 else 's'} on {assets[0] if len(assets) == 1 else f'{len(assets)} tables and files'}"
    text = yaml.safe_dump({p["name"]: p["attributes"] for p in pieces}, sort_keys=False, allow_unicode=True)
    if waiting:
        return update_draft(project_id, waiting.id, attributes=text, title=title, pieces=pieces) or waiting
    return create_draft(project_id=project_id, location_name=location_name, deployment_name=deployment_name, component_type=component_type, component_id=pieces[0]["name"], title=title, attributes=text, pieces=pieces)


def update_draft(
    project_id: str,
    draft_id: str,
    attributes: str | None = None,
    status: DraftStatus | None = None,
    promoted_pr_url: str | None = None,
    title: str | None = None,
    pieces: list[dict] | None = None,
    edit: dict | None = None,
) -> Draft | None:
    with _lock_for(project_id):
        drafts = _read(project_id)
        for i, d in enumerate(drafts):
            if d.id == draft_id:
                if attributes is not None:
                    d.attributes = attributes
                if title is not None:
                    d.title = title
                if pieces is not None:
                    d.pieces = pieces
                if edit is not None:
                    d.edit = edit
                if status is not None:
                    d.status = status
                if promoted_pr_url is not None:
                    d.promoted_pr_url = promoted_pr_url
                d.updated_at = time.time()
                drafts[i] = d
                _write(project_id, drafts)
                return d
        return None


def delete_draft(project_id: str, draft_id: str) -> bool:
    with _lock_for(project_id):
        drafts = _read(project_id)
        remaining = [d for d in drafts if d.id != draft_id]
        if len(remaining) == len(drafts):
            return False
        _write(project_id, remaining)
        return True
