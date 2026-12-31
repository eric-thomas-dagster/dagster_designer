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

import ast
import asyncio
import json
import os
import re
import sqlite3
import sys
import time
import uuid
from pathlib import Path

from typing import Any

from ..core.uv_binary import venv_bin_path
from . import agent_facts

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
    # Prune before descending: an rglob walked all of .venv (~9,500 folders, 5-40 s) and then threw those results away.
    found: list[Path] = []
    for root, dirs, files in os.walk(project_dir):
        dirs[:] = [d for d in dirs if d not in _SKIP]
        found += [Path(root) / f for f in files if f.endswith(".duckdb")]
    return sorted(found)[:limit]


def format_profile(tables: list[dict[str, Any]], limit: int = PROFILE_CHARS) -> str:
    lines: list[str] = []
    for t in tables:
        lines.append(t["table"] if "(" in t["table"] else f"{t['table']} ({t['rows']:,} rows)")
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
    files = await asyncio.to_thread(find_duckdb_files, project_dir)
    py = venv_bin_path(project_dir / ".venv", "python")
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


def edit_note(project_dir: Path, note_id: str, text: str) -> list[dict[str, Any]]:
    text = " ".join(text.split()).strip()
    notes = load_notes(project_dir)
    if not text:
        return notes
    for n in notes:
        if n.get("id") == note_id:
            n["text"] = text[:600]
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


# --------------------------------------------------------------------------------------------------------------------
# 4. Profile from Designer's own asset previews (any warehouse a dbt project can reach, plus DataFrames already previewed)

_SENSITIVE = ("email", "phone", "ssn", "password", "token", "secret", "name", "address", "card")
PREVIEW_SAMPLE = 500
PREVIEW_TIMEOUT = 35.0
MAX_PREVIEW_ASSETS = 5


def profile_rows(name: str, columns: list[str], dtypes: dict[str, str], rows: list[dict[str, Any]], total_rows: int | None) -> dict[str, Any]:
    """Same shape as the DuckDB profile, computed from a sample of rows (so counts and ranges are for the sample)."""
    cols = []
    for c in columns[:40]:
        vals = [r.get(c) for r in rows]
        present = [v for v in vals if v is not None and v == v]  # drops None and NaN
        info: dict[str, Any] = {"name": c, "type": str(dtypes.get(c) or "unknown")}
        if len(vals) - len(present):
            info["nulls"] = len(vals) - len(present)
        numeric = [v for v in present if isinstance(v, (int, float)) and not isinstance(v, bool)]
        if present and len(numeric) == len(present):
            info["min"], info["max"] = str(min(numeric)), str(max(numeric))
        elif present and any(k in info["type"].lower() for k in ("date", "time")):
            texts = sorted(str(v) for v in present)
            info["min"], info["max"] = texts[0], texts[-1]
        elif present:
            texts = [str(v) for v in present]
            distinct = {}
            for t in texts:
                distinct[t] = distinct.get(t, 0) + 1
            if len(distinct) <= 12 and not any(k in c.lower() for k in _SENSITIVE):
                info["values"] = sorted(distinct.items(), key=lambda kv: -kv[1])
            else:
                info["distinct"] = len(distinct)
        cols.append(info)
    sampled = len(rows)
    label = f"{name} (sample of {sampled:,} of {total_rows:,} rows)" if total_rows and total_rows > sampled else f"{name} ({sampled:,} rows)"
    return {"table": label, "rows": sampled, "columns": cols, "_label": label}


def _covered_names(profile_text: str) -> set[str]:
    return {m.group(2) for m in re.finditer(r"^(\w+)\.(\w+) \(", profile_text, flags=re.MULTILINE)}


def _pick_assets(existing: list[dict[str, Any]], task: str, covered: set[str]) -> list[dict[str, Any]]:
    words = set(re.findall(r"[a-z0-9]+", task.lower()))

    def rank(a: dict[str, Any]) -> tuple[int, int]:
        name = str(a.get("name") or "").lower()
        mentioned = any(w in name.split("_") or w == name for w in words if len(w) > 2)
        raw = name.startswith(("raw_", "stg_", "staging_"))
        return (0 if mentioned else 1, 1 if raw else 0)

    pool = [a for a in existing if a.get("name") and str(a["name"]) not in covered]
    return sorted(pool, key=rank)[:MAX_PREVIEW_ASSETS]


def _returning_tables(project_dir: Path | None) -> set[str]:
    """Functions in the project's own steps that say they return a DataFrame."""
    names: set[str] = set()
    for i, f in enumerate(sorted((project_dir / "src").glob("*/defs/**/*.py")) if project_dir else []):
        if i >= 200:
            break
        try:
            tree = ast.parse(f.read_text(encoding="utf-8"))
        except (OSError, ValueError, SyntaxError):
            continue
        names |= {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.returns and "DataFrame" in ast.unparse(n.returns)}
    return names


async def read_last_runs(project_id: str | None, project_dir: Path | None, existing: list[dict[str, Any]] | None, task: str) -> dict[str, dict[str, Any]]:
    """What the assets this is likely about saved in their last run, by name. Nothing is run for it. Also notes on each of
    `existing` what it has: its columns, and whether a next step can take it. Without that the AI asks for both."""
    if not project_id or not existing:
        return {}
    try:
        from ..api.results import saved_result  # lazy: the API module imports half the app

        returning = await asyncio.to_thread(_returning_tables, project_dir)
    except Exception:  # noqa: BLE001
        return {}
    for a in existing:
        if not a.get("component_type") and not a.get("io_output_type") and str(a.get("name") or "").split("/")[-1] in returning:
            a["io_output_type"] = "DataFrame"

    async def one(a: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
        try:
            got = await saved_result(project_id, str(a["name"]), PREVIEW_SAMPLE)
        except Exception:  # noqa: BLE001 -- an asset that can't be read must not stop the planning
            return None
        if not got.get("success") or not got.get("columns"):
            return None
        a["columns"], a["dtypes"] = list(got["columns"]), dict(got.get("dtypes") or {})
        if not a.get("io_output_type"):
            a["io_output_type"] = "DataFrame" if got.get("table") else got.get("kind")
        return str(a["name"]), got

    local = [a for a in existing if "dbt" not in (a.get("kinds") or [])]
    return dict(r for r in await asyncio.gather(*(one(a) for a in _pick_assets(local, task, set()))) if r)


async def preview_profile(project_id: str | None, existing: list[dict[str, Any]] | None, task: str, covered: set[str],
                          saved: dict[str, dict[str, Any]] | None = None) -> str:
    """Sample data for the assets on the canvas through Designer's own preview.

    dbt models are read with `dbt show` (read-only, works on whatever warehouse the project connects to). Other assets are
    NOT run here: that could call an API or cost money. They are included if they have run (`saved`) or were previewed.
    """
    if not project_id or not existing:
        return ""
    try:
        from ..api import assets as assets_api  # lazy: the API module imports half the app
    except Exception:  # noqa: BLE001
        return ""

    async def one(a: dict[str, Any]) -> dict[str, Any] | None:
        name = str(a["name"])
        try:
            data = None
            if "dbt" in (a.get("kinds") or []):
                resp = await asyncio.wait_for(assets_api.preview_asset_data(project_id, name, False, PREVIEW_SAMPLE), PREVIEW_TIMEOUT)
                data = resp.model_dump() if resp.success else None
            elif not (data := (saved or {}).get(name)):
                for (pid, key, _limit), (_ts, cached) in list(assets_api._PREVIEW_CACHE.items()):
                    if pid == project_id and key == name and cached.get("success", True):
                        data = cached
                        break
            if not data or not data.get("columns") or not data.get("data"):
                return None
            return profile_rows(name, data["columns"], data.get("dtypes") or {}, data["data"], data.get("row_count"))
        except Exception:  # noqa: BLE001 -- one asset that can't be sampled must not sink the others
            return None

    results = await asyncio.gather(*(one(a) for a in _pick_assets(existing, task, covered)))
    tables = [r for r in results if r]
    return format_profile([{**t, "table": t["_label"]} for t in tables]).replace(" (sample of", " (sample of") if tables else ""


# --------------------------------------------------------------------------------------------------------------------
# Everything above, as prompt sections (shared by the Claude Code planner and the API planners)

async def gather_context(task: str, project_dir: Path | None, project_id: str | None = None, existing: list[dict[str, Any]] | None = None,
                         scope: str | None = None) -> str:
    parts: list[str] = []
    if about_agents := agent_facts.planner_note(task, project_dir, scope):
        parts.append(about_agents)
    notes = notes_block(project_dir)
    if notes:
        parts.append(f"CONFIRMED FACTS from the person about this project (treat as true; never list as assumptions):\n{notes}")
    profile, saved = await asyncio.gather(data_profile(project_dir), read_last_runs(project_id, project_dir, existing, task))
    sampled = await preview_profile(project_id, existing, task, _covered_names(profile), saved)
    if profile or sampled:
        parts.append("DATA PROFILE (real values from the materialized data; treat as true):\n" + "\n".join(x for x in (profile, sampled) if x))
    if wants_run_history(task):
        runs = run_summary(project_dir)
        if runs:
            parts.append(f"RECENT RUNS (newest first):\n{runs}")
    return "\n\n".join(parts)
