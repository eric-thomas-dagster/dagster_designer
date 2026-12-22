"""A runs.db that recorded an old schema version next to the real head is repaired; anything ambiguous is left alone."""
from __future__ import annotations

import sqlite3

from app.services.dagster_home_repair import repair_alembic_heads


def _project(tmp_path, revs):
    versions = tmp_path / ".venv" / "Lib" / "site-packages" / "dagster" / "_core" / "storage" / "alembic" / "versions"
    versions.mkdir(parents=True)
    chain = [("aaa", None), ("bbb", "aaa"), ("ccc", "bbb")]
    for rev, down in chain:
        (versions / f"{rev}.py").write_text(f'revision = "{rev}"\ndown_revision = {repr(down)}\n'.replace("'", '"'), encoding="utf-8")
    db = tmp_path / ".designer_dagster_home" / "history" / "runs.db"
    db.parent.mkdir(parents=True)
    con = sqlite3.connect(db)
    con.execute("create table alembic_version (version_num varchar(32) not null)")
    con.executemany("insert into alembic_version values (?)", [(r,) for r in revs])
    con.commit()
    con.close()
    return db


def _revs(db):
    con = sqlite3.connect(db)
    try:
        return sorted(r[0] for r in con.execute("select version_num from alembic_version"))
    finally:
        con.close()


def test_drops_ancestor_row(tmp_path):
    db = _project(tmp_path, ["bbb", "ccc"])
    fixes = repair_alembic_heads(tmp_path)
    assert _revs(db) == ["ccc"] and len(fixes) == 1


def test_leaves_single_head_alone(tmp_path):
    db = _project(tmp_path, ["ccc"])
    assert repair_alembic_heads(tmp_path) == [] and _revs(db) == ["ccc"]


def test_leaves_unknown_revisions_alone(tmp_path):
    db = _project(tmp_path, ["ccc", "zzz"])
    assert repair_alembic_heads(tmp_path) == [] and _revs(db) == ["ccc", "zzz"]


def test_no_home_is_fine(tmp_path):
    assert repair_alembic_heads(tmp_path / "missing") == []


def test_init_skips_when_runs_db_exists(tmp_path):
    from app.services.dagster_home_repair import ensure_instance_initialized

    db = tmp_path / ".designer_dagster_home" / "history" / "runs.db"
    db.parent.mkdir(parents=True)
    db.write_bytes(b"")
    assert ensure_instance_initialized(tmp_path, {}, tmp_path / "python.exe") is False


def test_init_creates_a_single_head_runs_db(tmp_path):
    """Real Dagster: one process creates runs.db with exactly one schema version."""
    import os
    import sys

    from app.services.dagster_home_repair import ensure_instance_initialized

    home = tmp_path / ".designer_dagster_home"
    home.mkdir()
    env = dict(os.environ, DAGSTER_HOME=str(home))
    assert ensure_instance_initialized(tmp_path, env, sys.executable) is True
    con = sqlite3.connect(home / "history" / "runs.db")
    try:
        assert len(con.execute("select version_num from alembic_version").fetchall()) == 1
    finally:
        con.close()
