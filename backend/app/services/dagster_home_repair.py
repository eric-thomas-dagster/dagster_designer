"""Repair a project's Dagster instance databases when they record more than one schema version.

Seen live on a brand-new project: `.designer_dagster_home/history/runs.db` had two rows in `alembic_version`, the
real head and an older revision (migration 040), most likely from two Dagster processes initializing the fresh
database at the same moment. From then on every process that opens the instance fails with "Version table
'alembic_version' has more than one head present", so `dg dev` never starts ("The local Dagster server did not
start") and runs fail too.

The repair is safe by construction: a row whose revision is an ANCESTOR of another row's revision (per the
migration files of the dagster installed in the project's own venv) can't describe the current schema, so it is
dropped. Anything else -- unknown revisions, two unrelated heads, no migration files found -- is left alone.
"""
from __future__ import annotations

import re
import sqlite3
from pathlib import Path

_REV = re.compile(r'^revision\s*=\s*["\'](\w+)["\']', re.M)
_DOWN = re.compile(r"^down_revision\s*=\s*(.+)$", re.M)


def _migration_parents(project_dir: Path) -> dict[str, set[str]]:
    """revision -> its down_revision(s), read from the project venv's dagster alembic folder."""
    parents: dict[str, set[str]] = {}
    for versions in project_dir.glob(".venv/[Ll]ib/**/dagster/_core/storage/alembic/versions"):
        for f in versions.glob("*.py"):
            try:
                text = f.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            rev, down = _REV.search(text), _DOWN.search(text)
            if rev:
                parents[rev.group(1)] = set(re.findall(r"[\"'](\w+)[\"']", down.group(1))) if down else set()
        if parents:
            break
    return parents


def _ancestors(rev: str, parents: dict[str, set[str]]) -> set[str]:
    seen: set[str] = set()
    stack = list(parents.get(rev, ()))
    while stack:
        r = stack.pop()
        if r not in seen:
            seen.add(r)
            stack.extend(parents.get(r, ()))
    return seen


def repair_alembic_heads(project_dir: Path) -> list[str]:
    """Drop ancestor rows from `alembic_version` in every sqlite db under the project's Dagster home.

    Returns one line per fix made (empty when nothing needed fixing). Never raises."""
    home = Path(project_dir) / ".designer_dagster_home"
    fixes: list[str] = []
    if not home.is_dir():
        return fixes
    parents: dict[str, set[str]] | None = None
    for db in home.rglob("*.db"):
        try:
            con = sqlite3.connect(str(db), timeout=5)
            try:
                if not con.execute("select 1 from sqlite_master where type='table' and name='alembic_version'").fetchone():
                    continue
                revs = [r[0] for r in con.execute("select version_num from alembic_version")]
                if len(revs) < 2:
                    continue
                if parents is None:
                    parents = _migration_parents(Path(project_dir))
                stale = {r for r in revs if any(r in _ancestors(o, parents) for o in revs if o != r)}
                if stale and len(stale) < len(revs):
                    con.executemany("delete from alembic_version where version_num = ?", [(r,) for r in stale])
                    con.commit()
                    fixes.append(f"{db.relative_to(home)}: dropped stale schema version(s) {sorted(stale)}")
            finally:
                con.close()
        except (sqlite3.Error, OSError, ValueError):
            continue
    for line in fixes:
        print(f"[dagster_home_repair] {line}")
    return fixes
