"""Answers a question in SQL over the tables a project's runs saved, for Claude (see services/ask_data.py).

Runs in the project's Python environment. Standard input: {"folder", "tables": {name: asset key}, "sql", "rows"}. The tables are
copied into a database in memory, so nothing a query does can reach the saved results, other files or the network.
Standard output: one JSON line, {"tables": [...]} without sql, else {"columns", "rows", "row_count"}, or {"error"}.
"""
import json
import math
import pickle
import re
import sqlite3
import statistics
import sys
import time
import warnings
from pathlib import Path

MAX_SECONDS = 30
DATE = "partition_date"
_READS = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE}


def files_of(folder: str, key: str) -> "list[tuple[str | None, Path]]":
    """What an asset saved: one file, or one for each date it's split by."""
    at = Path(folder, *key.split("/"))
    if at.is_file():
        return [(None, at)]
    return [(f.relative_to(at).as_posix(), f) for f in sorted(at.rglob("*")) if f.is_file()] if at.is_dir() else []


def frame_of(value):
    """A table stays one; an agent's answer is one row, with its details as columns when it has any. None for anything else."""
    import pandas as pd
    if isinstance(value, pd.DataFrame):
        return value
    found = value.get("text") if isinstance(value, dict) and value.get("text") else value
    if isinstance(found, str) and found.lstrip()[:1] in ("{", "["):
        try:
            found = json.loads(found)
        except ValueError:
            pass
    if found is None or not isinstance(found, (dict, list, str, int, float)):
        return None
    return pd.DataFrame([r if isinstance(r, dict) else {"answer": r} for r in (found if isinstance(found, list) else [found])])


def _cell(v):
    if v is None or isinstance(v, (int, float, str)):
        return v
    if isinstance(v, (dict, list, tuple)):
        return json.dumps(v, ensure_ascii=False, default=str)
    return str(v)


def load(folder: str, key: str):
    """Everything an asset saved as one table, with the date in its own column when there is one for each. None when it's no table."""
    import pandas as pd
    frames = []
    for date, path in files_of(folder, key):
        with path.open("rb") as f:
            frame = frame_of(pickle.load(f))
        if frame is None or not len(frame.columns):
            continue
        frame = frame.copy()
        frame.columns = [str(c) for c in frame.columns]
        if date is not None and DATE not in frame.columns:
            frame.insert(0, DATE, date)
        frames.append(frame)
    if not frames:
        return None
    table = pd.concat(frames, ignore_index=True) if len(frames) > 1 else frames[0].reset_index(drop=True)
    for c in table.columns:
        kind = table[c].dtype
        if pd.api.types.is_datetime64_any_dtype(kind):
            # A date sorts and compares as text, and one without a time is written without.
            whole = table[c].dropna()
            table[c] = table[c].dt.strftime("%Y-%m-%d" if (whole == whole.dt.normalize()).all() else "%Y-%m-%d %H:%M:%S")
        elif pd.api.types.is_bool_dtype(kind):
            table[c] = table[c].astype("Int64")
        elif not pd.api.types.is_numeric_dtype(kind):
            table[c] = table[c].astype(object).where(table[c].notna(), None).map(_cell)
    return table


class _Numbers:
    """The aggregates people ask for that SQLite doesn't have."""
    def __init__(self):
        self.all = []

    def step(self, v):
        if isinstance(v, (int, float)):
            self.all.append(v)


class Median(_Numbers):
    def finalize(self):
        return statistics.median(self.all) if self.all else None


class Stddev(_Numbers):
    def finalize(self):
        return statistics.stdev(self.all) if len(self.all) > 1 else None


def main(ask: dict) -> dict:
    sql, names = (ask.get("sql") or "").strip().rstrip(";"), ask["tables"]
    saved = {n: k for n, k in names.items() if files_of(ask["folder"], k)}
    if sql:
        used = {n: k for n, k in saved.items() if re.search(rf"\b{re.escape(n)}\b", sql, re.IGNORECASE)}
    else:
        used = saved
    db = sqlite3.connect(":memory:")
    listed, problems = [], {}
    for name, key in used.items():
        try:
            table = load(ask["folder"], key)
            if table is None:
                continue
            table.to_sql(name, db, index=False)
        except Exception as e:  # one result that can't be opened mustn't hide the others
            problems[name] = str(e)[:200]
            continue
        if not sql:
            row = {"table": name, "rows": len(table), "columns": {c: str(t) for c, t in db.execute("SELECT name, type FROM pragma_table_info(?)", (name,))}}
            if len(table):
                row["for_example"] = {c: v[:80] + "…" if isinstance(v, str) and len(v) > 80 else v
                                      for c, v in zip(table.columns, db.execute(f'SELECT * FROM "{name}" LIMIT 1').fetchone())}
            listed.append(row)
    if not sql:
        return {"tables": listed, **({"could_not_open": problems} if problems else {})}

    db.create_aggregate("median", 1, Median)
    db.create_aggregate("stddev", 1, Stddev)
    db.commit()
    db.set_authorizer(lambda action, *_: sqlite3.SQLITE_OK if action in _READS else sqlite3.SQLITE_DENY)
    until = time.monotonic() + MAX_SECONDS
    db.set_progress_handler(lambda: time.monotonic() > until, 10000)
    try:
        found = db.execute(sql)
        if not found.description:
            return {"error": "Only questions work here: write a SELECT."}
        rows, total = found.fetchmany(ask["rows"]), 0
        total = len(rows)
        while more := found.fetchmany(5000):
            total += len(more)
    except sqlite3.Error as e:
        said = str(e)
        if said == "interrupted":
            said = f"That took more than {MAX_SECONDS} seconds. Ask for less, or group it."
        elif "not authorized" in said or "prohibited" in said:
            said = "Only questions work here: write a SELECT."
        elif problems:
            said += f". Couldn't be opened: {problems}"
        return {"error": said}
    clean = [[None if isinstance(v, float) and not math.isfinite(v) else v if isinstance(v, (int, float, str, type(None))) else str(v) for v in r] for r in rows]
    return {"columns": [d[0] for d in found.description], "rows": clean, "row_count": total}


if __name__ == "__main__":
    warnings.filterwarnings("ignore")
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        out = main(json.load(sys.stdin))
    except Exception as e:
        out = {"error": f"{type(e).__name__}: {e}"}
    print("\n" + json.dumps(out, ensure_ascii=False, default=str))
