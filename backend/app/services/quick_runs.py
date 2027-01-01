"""What makes one run on this computer short. A Python process that loads Dagster takes 3 s on Windows, and a run of one small
step started five of them: to see what was made before, to launch, for the step, to end it, and to read its numbers."""

import json
import re
import sqlite3
from pathlib import Path
from typing import Any


def never_made(home: Path, keys: list[str]) -> set[str] | None:
    """Which of these assets were never made, from the instance's own index. None: it can't be told from there."""
    db = home / "history" / "runs" / "index.db"
    if not db.exists():
        return set(keys)
    try:
        conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True, timeout=1)
        try:
            rows = conn.execute("SELECT asset_key, last_materialization_timestamp, wipe_timestamp FROM asset_keys").fetchall()
        finally:
            conn.close()
        made = {"/".join(json.loads(key)) for key, at, wiped in rows if at and (not wiped or at > wiped)}
    except (sqlite3.Error, ValueError, TypeError):
        return None
    return {k for k in keys if k not in made}


def without_that_day(home: Path, keys: list[str], day: str) -> list[str]:
    """Which of these assets were made, or never made, but not for this day. One that isn't split into days has no such row."""
    db = home / "history" / "runs" / "index.db"
    if not db.exists():
        return keys
    try:
        conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True, timeout=1)
        try:
            made = [k for k in keys if conn.execute(
                "SELECT 1 FROM event_logs WHERE asset_key = ? AND partition = ? AND dagster_event_type = 'ASSET_MATERIALIZATION' LIMIT 1",
                (json.dumps(k.split("/")), day)).fetchone()]
        finally:
            conn.close()
    except sqlite3.Error:
        return []
    return [k for k in keys if k not in made]


def one_after_another(project: Any, keys: list[str]) -> bool:
    """Whether these steps can only run one at a time anyway: each reads at most one of the others, and at most one reads it."""
    of = {(n.data or {}).get("asset_key") or n.id: n.id for n in project.graph.nodes if n.node_kind == "asset"}
    ids = {of.get(k) for k in keys}
    if not keys or None in ids:
        return False
    before: dict[str, int] = {}
    after: dict[str, int] = {}
    links = {(e.source, e.target) for e in project.graph.edges if e.source in ids and e.target in ids}
    for source, target in links:
        before[target] = before.get(target, 0) + 1
        after[source] = after.get(source, 0) + 1
    return len(links) == len(ids) - 1 and all(n < 2 for n in [*before.values(), *after.values()])


# Quick enough that running them one after another beats a process for each.
_FILE_READERS = {"DataframeFromCsvComponent", "DataframeFromExcelComponent", "DataframeFromSpatialFileComponent", "DataframeFromYxdbComponent"}


def steps_of_one_pipeline(project: Any, keys: list[str]) -> bool:
    """Whether this is one pipeline component whose steps are assets of their own (`step_execution: asset_per_step`), with the
    files it reads and at most a few other steps. Without that setting the same work is one step in one process."""
    by_step = {c.id for c in getattr(project, "components", None) or [] if (c.attributes or {}).get("step_execution") == "asset_per_step"}
    reads_a_file = {c.id for c in getattr(project, "components", None) or [] if str(getattr(c, "component_type", "")).split(".")[-1] in _FILE_READERS}
    made_by = {(n.data or {}).get("asset_key") or n.id: (n.data or {}).get("component_id") for n in project.graph.nodes if n.node_kind == "asset"}
    behind = [made_by.get(k) for k in keys]
    pipelines = {c for c in behind if c in by_step}
    return len(pipelines) == 1 and sum(c not in by_step | reads_a_file for c in behind) <= 3


def share_a_duckdb(project: Any, keys: list[str]) -> bool:
    """Whether more than one of these steps opens a DuckDB file. Only one process can have it open: a second one fails right away."""
    asked = set(keys)
    kinds = {c.id: str(getattr(c, "component_type", "")).lower() for c in getattr(project, "components", None) or []}
    steps = set()
    for n in project.graph.nodes:
        d = n.data or {}
        key = d.get("asset_key") or n.id
        if n.node_kind == "asset" and key in asked:
            # Every model of a dbt project is made by the same step.
            step = d.get("component_id") or key
            if "duckdb" in [str(k).lower() for k in d.get("kinds") or []] or "duckdb" in kinds.get(step, str(d.get("component_type") or "").lower()):
                steps.add(step)
    return len(steps) > 1


def steps_of_job(project: Any, project_dir: Path, job: str) -> list[str]:
    """The assets a job runs, as its step says. All of the project's when that can't be told, such as for a job written in Python."""
    import yaml

    every = [(n.data or {}).get("asset_key") or n.id for n in project.graph.nodes if n.node_kind == "asset"]
    for f in (project_dir / "src").rglob("defs.yaml"):
        try:
            docs = list(yaml.safe_load_all(f.read_text(encoding="utf-8")))
        except (OSError, ValueError, yaml.YAMLError):
            continue
        for doc in docs:
            a = doc.get("attributes") if isinstance(doc, dict) else None
            if isinstance(a, dict) and job in (a.get("job_name"), f"{a.get('schedule_name')}_job") and (keys := a.get("asset_keys") or a.get("asset_selection")):
                return keys if isinstance(keys, list) and set(keys) <= set(every) else every
    return every


def job_config(project: Any, project_dir: Path, job: str, config: dict[str, Any] | None) -> dict[str, Any] | None:
    """A job's run config, with its steps one at a time where they share a DuckDB file, as for a run from the map."""
    if (config or {}).get("execution") or not share_a_duckdb(project, steps_of_job(project, project_dir, job)) or has_own_executor(project_dir):
        return config
    return {**(config or {}), "execution": {"config": {"multiprocess": {"max_concurrent": 1}}}}


def has_own_executor(project_dir: Path) -> bool:
    """A project that says how its steps run keeps that."""
    for f in (project_dir / "src").rglob("*"):
        if f.suffix in (".py", ".yaml", ".yml") and f.is_file():
            try:
                if re.search(r"executor", f.read_text(encoding="utf-8", errors="replace"), re.I):
                    return True
            except OSError:
                return True
    return False


def in_one_process(project: Any, project_dir: Path, keys: list[str], config: dict[str, Any] | None) -> dict[str, Any] | None:
    """The run's config, with its steps in the run's own process where nothing could run side by side anyway: a process for each
    step took 3 s to start and 3 to end. Steps that share a DuckDB file take turns."""
    if (config or {}).get("execution"):
        return config
    if one_after_another(project, keys) or steps_of_one_pipeline(project, keys):
        how: dict[str, Any] = {"in_process": {}}
    elif share_a_duckdb(project, keys):
        how = {"multiprocess": {"max_concurrent": 1}}
    else:
        return config
    return config if has_own_executor(project_dir) else {**(config or {}), "execution": {"config": how}}
