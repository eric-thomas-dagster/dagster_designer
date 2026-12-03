"""What Designer can tell Claude Code about a project beyond its files.

1. A data profile: real column facts from the project's DuckDB files (types, ranges, null counts, the values of
   low-cardinality columns like `status`). Designer runs this read-only in the PROJECT's own Python (the app's Python has
   no DuckDB) and hands over the summary, so Claude Code never touches the data and stops listing "assumptions" that
   the data answers.
2. Saved project notes: facts the person confirmed once ("returned means cancelled"), kept in the project and given to
   every later plan so the same assumption is never asked twice.
3. Recent runs: status, duration and failure text from the project's Dagster run history, for "why did X fail / why is it
   slow" asks.
"""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3
import sys
import time
import uuid
from pathlib import Path
from typing import Any

_SKIP = {".venv", "venv", "node_modules", "__pycache__", ".git", ".designer_dagster_home", "dbt_packages", "target"}
PROFILE_CHARS = 7000
PROFILE_TIMEOUT = 40.0

# --------------------------------------------------------------------------------------------------------------------
# 1. Data profile

PROFILE_SCRIPT = r'''
import duckdb, json, os, shutil, sys, tempfile
SENSITIVE = ("email", "phone", "ssn", "password", "token", "secret", "name", "address", "card")
def connect(path):
    try:
        return duckdb.connect(path, read_only=True), None
    except Exception:
        if os.path.getsize(path) > 300 * 1024 * 1024:
            raise
        tmp = tempfile.mkdtemp()
        copy = os.path.join(tmp, "copy.duckdb")
        shutil.copy(path, copy)
        return duckdb.connect(copy, read_only=True), tmp
out = []
for path in sys.argv[1:]:
    con, tmp = connect(path)
    tables = con.execute("select table_schema, table_name from information_schema.tables where table_schema not in ('information_schema','pg_catalog') order by 1, 2").fetchall()
    for schema, name in tables[:25]:
        fq = '"%s"."%s"' % (schema, name)
        cols = con.execute("select column_name, data_type from information_schema.columns where table_schema=? and table_name=? order by ordinal_position", [schema, name]).fetchall()
        t = {"table": "%s.%s" % (schema, name), "rows": con.execute("select count(*) from " + fq).fetchone()[0], "columns": []}
        for cname, dtype in cols[:40]:
            q = '"%s"' % cname
            info = {"name": cname, "type": dtype}
            try:
                nulls = con.execute("select count(*) - count(%s) from %s" % (q, fq)).fetchone()[0]
                if nulls:
                    info["nulls"] = nulls
                up = dtype.upper()
                if any(k in up for k in ("INT", "DOUBLE", "DECIMAL", "FLOAT", "REAL", "DATE", "TIME")):
                    lo, hi = con.execute("select min(%s), max(%s) from %s" % (q, q, fq)).fetchone()
                    info["min"], info["max"] = str(lo), str(hi)
                elif "VARCHAR" in up:
                    d = con.execute("select count(distinct %s) from %s" % (q, fq)).fetchone()[0]
                    if 0 < d <= 12 and not any(s in cname.lower() for s in SENSITIVE):
                        info["values"] = [[str(v), c] for v, c in con.execute("select %s, count(*) from %s group by 1 order by 2 desc limit 12" % (q, fq)).fetchall()]
                    else:
                        info["distinct"] = d
            except Exception:
                pass
            t["columns"].append(info)
        out.append(t)
    con.close()
    if tmp:
        shutil.rmtree(tmp, ignore_errors=True)
print(json.dumps(out))
'''


def find_duckdb_files(project_dir: Path, limit: int = 3) -> list[Path]:
    found: list[Path] = []
    for p in sorted(project_dir.rglob("*.duckdb")):
        if any(part in _SKIP for part in p.relative_to(project_dir).parts):
            continue
        found.append(p)
        if len(found) >= limit:
            break
    return found


def format_profile(tables: list[dict[str, Any]], limit: int = PROFILE_CHARS) -> str:
    lines: list[str] = []
    for t in tables:
        lines.append(f"{t['table']} ({t['rows']:,} rows)")
        for c in t["columns"]:
            bits = [f"{c['name']} {c['type']}"]
            if "min" in c:
                bits.append(f"{c['min']} .. {c['max']}")
            if c.get("values"):
                bits.append("values: " + ", ".join(f"{v} ({n})" for v, n in c["values"]))
            elif "distinct" in c:
                bits.append(f"{c['distinct']} distinct")
            if c.get("nulls"):
                bits.append(f"{c['nulls']} nulls")
            lines.append("  " + " | ".join(bits))
    text = "\n".join(lines)
    return text if len(text) <= limit else text[:limit].rsplit("\n", 1)[0] + "\n  …(truncated)"


async def data_profile(project_dir: Path | None) -> str:
    """The profile text for the project's DuckDB files, or "" when there is none or it can't be read."""
    if not project_dir or not project_dir.is_dir():
        return ""
    files = find_duckdb_files(project_dir)
    py = project_dir / ".venv" / "bin" / "python"
    if not files or not py.exists():
        return ""
    try:
        proc = await asyncio.create_subprocess_exec(
            str(py), "-I", "-c", PROFILE_SCRIPT, *map(str, files),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, stdin=asyncio.subprocess.DEVNULL,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=PROFILE_TIMEOUT)
        if proc.returncode != 0:
            return ""
        return format_profile(json.loads(stdout.decode() or "[]"))
    except Exception:  # noqa: BLE001 -- the profile only sharpens the plan; never block planning on it
        return ""


# --------------------------------------------------------------------------------------------------------------------
# 2. Saved project notes

def _notes_path(project_dir: Path) -> Path:
    return project_dir / ".designer" / "ai-notes.json"


def load_notes(project_dir: Path | None) -> list[dict[str, Any]]:
    if not project_dir:
        return []
    try:
        data = json.loads(_notes_path(project_dir).read_text())
        return [n for n in data if isinstance(n, dict) and n.get("text")]
    except (OSError, json.JSONDecodeError):
        return []


def _save_notes(project_dir: Path, notes: list[dict[str, Any]]) -> None:
    path = _notes_path(project_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(notes, indent=2))


def add_note(project_dir: Path, text: str) -> list[dict[str, Any]]:
    text = re.sub(r"^(assumption|note):\s*", "", " ".join(text.split()), flags=re.IGNORECASE).strip()
    if not text:
        return load_notes(project_dir)
    notes = load_notes(project_dir)
    if any(n["text"].lower() == text.lower() for n in notes):
        return notes
    notes.append({"id": uuid.uuid4().hex[:8], "text": text[:600], "created_at": time.strftime("%Y-%m-%dT%H:%M:%S")})
    _save_notes(project_dir, notes)
    return notes


def delete_note(project_dir: Path, note_id: str) -> list[dict[str, Any]]:
    notes = [n for n in load_notes(project_dir) if n.get("id") != note_id]
    _save_notes(project_dir, notes)
    return notes


def notes_block(project_dir: Path | None) -> str:
    return "\n".join(f"- {n['text']}" for n in load_notes(project_dir))


# --------------------------------------------------------------------------------------------------------------------
# 3. Recent runs

DEBUG_WORDS = re.compile(r"\b(fail\w*|error\w*|broken|slow\w*|why|took|taking|stuck|timeout\w*|crash\w*|debug\w*|performance|latency|retry|retries)\b", re.IGNORECASE)


def wants_run_history(task: str) -> bool:
    return bool(DEBUG_WORDS.search(task))


def _ro(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2)


def _failure_text(history: Path, run_id: str) -> str | None:
    db = history / "runs" / f"{run_id}.db"
    if not db.exists():
        return None
    try:
        con = _ro(db)
        try:
            for (blob,) in con.execute("select event from event_logs where dagster_event_type in ('STEP_FAILURE','RUN_FAILURE') order by id desc limit 1"):
                ev = json.loads(blob)
                err = ((ev.get("dagster_event") or {}).get("event_specific_data") or {}).get("error") or {}
                msg = err.get("message") or ev.get("message") or ""
                return " ".join(str(msg).split())[:220] or None
        finally:
            con.close()
    except Exception:  # noqa: BLE001
        return None
    return None


def run_summary(project_dir: Path | None, limit: int = 8) -> str:
    """Recent runs, newest first: job, status, duration, and the failure message for failed ones."""
    if not project_dir:
        return ""
    history = project_dir / ".designer_dagster_home" / "history"
    db = history / "runs.db"
    if not db.exists():
        return ""
    try:
        con = _ro(db)
        try:
            rows = con.execute("select run_id, status, pipeline_name, start_time, end_time from runs order by id desc limit ?", (limit,)).fetchall()
        finally:
            con.close()
    except Exception:  # noqa: BLE001
        return ""
    lines = []
    for run_id, status, job, start, end in rows:
        took = f", {end - start:.0f}s" if start and end else ""
        when = time.strftime("%Y-%m-%d %H:%M", time.localtime(start)) if start else "not started"
        line = f"{when} {job or '(asset run)'} {status}{took}"
        if status == "FAILURE":
            reason = _failure_text(history, run_id)
            if reason:
                line += f" — {reason}"
        lines.append(line)
    return "\n".join(lines)
