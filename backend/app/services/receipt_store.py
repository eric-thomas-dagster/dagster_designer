"""The project's receipt store: what was looked up for each run, and whether the answer was any good.

It is the library's own store (resources/context_receipt_store), a small SQLite file in the project. The search tool agents use writes a
receipt there for every lookup; a rating given in Designer is put on those, so each passage gets its share of the credit or the blame, and
on a receipt for the answer itself. The library's own reports read the same file, so the names and tables here are theirs."""
import json
import sqlite3
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .receipt_health_service import _connect_readonly, _has_tables

DEFAULT = "./.designer_dagster_home/context-receipts.sqlite3"  # next to the runs it is about; core/uv_binary.py tells the tools
REF = "designer"  # one rating for each run: giving another replaces it
NOTE = 2000

# The library's tables, with its keys (its search tool makes them the same way).
_TABLES = """
CREATE TABLE IF NOT EXISTS context_receipts (receipt_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, context_name TEXT NOT NULL, context_version TEXT, policy_version TEXT,
  caller_id TEXT, purpose TEXT, query_hash TEXT, eligible_count INTEGER, excluded_count INTEGER, dagster_asset_key TEXT,
  dagster_run_id TEXT, trace_id TEXT, mcp_session_id TEXT, mcp_request_id TEXT, dagster_partition_key TEXT);
CREATE TABLE IF NOT EXISTS context_receipt_items (receipt_id TEXT NOT NULL, item_id TEXT NOT NULL, source_asset_key TEXT, source_version TEXT, source_partition TEXT,
  source_code_version TEXT, rank INTEGER, score REAL, selection TEXT, PRIMARY KEY (receipt_id, item_id, rank));
CREATE TABLE IF NOT EXISTS context_receipt_excluded (receipt_id TEXT NOT NULL, item_id TEXT NOT NULL, reason TEXT NOT NULL, source_asset_key TEXT, source_version TEXT,
  source_partition TEXT, source_code_version TEXT, PRIMARY KEY (receipt_id, item_id));
CREATE TABLE IF NOT EXISTS context_receipt_events (event_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS context_item_scores (item_id TEXT PRIMARY KEY, retrievals INTEGER NOT NULL, outcome_weight REAL NOT NULL, outcome_sum REAL NOT NULL, prior REAL NOT NULL,
  updated_at TEXT NOT NULL);
"""


def is_store(component: Any) -> bool:
    return "contextreceiptstore" in (component.component_type or "").lower().replace("_", "")


def place(project: Any, folder: Path) -> Path:
    """Where this project keeps its receipts: what its own store says, or else its search tools. One kept in a warehouse isn't read here."""
    own = next((c.attributes or {} for c in project.components if is_store(c)), {})
    raw = own.get("database_path") if str(own.get("backend") or "sqlite").lower() == "sqlite" else None
    set_ = [str(p) for c in project.components if (p := (c.attributes or {}).get("receipts_db_path")) and "{{ env" not in str(p)]
    raw = str(raw or (set_ or [DEFAULT])[0]).replace("{{ project_root }}", str(folder))
    path = Path(raw).expanduser()
    return path if path.is_absolute() else folder / path


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def claim(path: Path, run_id: str, start: float, end: float, asked: set[str]) -> None:
    """Says of which run some lookups were. The library doesn't tell a tool that an agent such as Claude Code starts, so those are found by
    when they were and what was asked (as its fingerprint, which is all the store keeps of a question)."""
    if not asked or not path.exists():
        return
    first, last = (datetime.fromtimestamp(t, timezone.utc).isoformat() for t in (start - 1, end + 1))
    with closing(sqlite3.connect(path, timeout=10)) as db, db:
        if _has_tables(db):
            db.execute(f"UPDATE context_receipts SET dagster_run_id = ? WHERE dagster_run_id = '{{run_id}}' AND created_at BETWEEN ? AND ? AND query_hash IN ({','.join('?' * len(asked))})",
                       (run_id, first, last, *asked))


def rate(path: Path, run_id: str, asset: str, good: bool | None, note: str = "", version: str | None = None) -> None:
    """Says whether what a run answered was good. None takes it back. `asset`: the agent, by the first thing it saves."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=10)) as db, db:
        db.executescript(_TABLES)
        mine = db.execute("SELECT receipt_id FROM context_receipts WHERE dagster_run_id = ? AND dagster_asset_key = ?", (run_id, asset)).fetchone()
        if mine is None and good is not None:
            rid = str(uuid.uuid4())
            # The same shape as the receipt an agent writes for itself when `receipts` is set on it.
            db.execute("INSERT INTO context_receipts (receipt_id, created_at, context_name, purpose, dagster_asset_key, dagster_run_id) VALUES (?, ?, ?, 'generation', ?, ?)",
                       (rid, _now(), asset, asset, run_id))
            db.execute("INSERT INTO context_receipt_items (receipt_id, item_id, source_asset_key, source_code_version, rank, selection) VALUES (?, ?, ?, ?, 1, 'ranked')",
                       (rid, f"{asset}:{run_id}", asset, version))
        for (rid,) in db.execute("SELECT receipt_id FROM context_receipts WHERE dagster_run_id = ? AND (dagster_asset_key = ? OR dagster_asset_key IS NULL)", (run_id, asset)).fetchall():
            what = "outcome" if good is not None else "outcome_retraction"
            says = {"signal": "thumbs_up" if good else "thumbs_down", "value": 1.0 if good else -1.0, "source": "designer", "outcome_ref": f"{REF}:{run_id}",
                    "pending": False, **({"note": note.strip()[:NOTE]} if note.strip() else {})} if good is not None else {"outcome_ref": f"{REF}:{run_id}", "actor": "designer"}
            db.execute("INSERT INTO context_receipt_events VALUES (?, ?, ?, ?, ?)", (str(uuid.uuid4()), rid, what, _now(), json.dumps(says)))


def ratings(path: Path) -> dict[str, dict[str, dict[str, Any]]]:
    """{agent: {run: {good, note, at}}}, of the ratings people gave here."""
    if not path.exists():
        return {}
    out: dict[str, dict[str, dict[str, Any]]] = {}
    with closing(_connect_readonly(path)) as db:
        if not _has_tables(db):
            return {}
        rows = db.execute("SELECT r.dagster_asset_key AS asset, r.dagster_run_id AS run, e.event_type AS what, e.occurred_at AS at, e.payload_json AS says FROM context_receipt_events e "
                          "JOIN context_receipts r ON r.receipt_id = e.receipt_id WHERE r.dagster_asset_key IS NOT NULL AND r.dagster_run_id IS NOT NULL "
                          "AND e.event_type IN ('outcome', 'outcome_retraction') ORDER BY e.rowid").fetchall()
    for row in rows:
        says = json.loads(row["says"])
        if says.get("outcome_ref") != f"{REF}:{row['run']}":
            continue
        of = out.setdefault(row["asset"], {})
        if row["what"] == "outcome":
            of[row["run"]] = {"good": float(says.get("value") or 0) > 0, "note": says.get("note") or "", "at": row["at"]}
        else:
            of.pop(row["run"], None)
    return {asset: of for asset, of in out.items() if of}


def lookups(path: Path, runs: list[str]) -> list[dict[str, Any]]:
    """What was looked up during these runs, first to last: [{knowledge, at, passages: [ids, the closest first]}]."""
    if not path.exists() or not runs:
        return []
    with closing(_connect_readonly(path)) as db:
        if not _has_tables(db):
            return []
        rows = db.execute("SELECT r.receipt_id AS id, r.context_name AS name, r.created_at AS at, i.item_id AS item FROM context_receipts r "
                          "LEFT JOIN context_receipt_items i ON i.receipt_id = r.receipt_id "
                          f"WHERE r.dagster_asset_key IS NULL AND r.dagster_run_id IN ({','.join('?' * len(runs))}) ORDER BY r.created_at, r.receipt_id, i.rank", runs).fetchall()
    out: dict[str, dict[str, Any]] = {}
    for row in rows:
        one = out.setdefault(row["id"], {"knowledge": row["name"], "at": row["at"], "passages": []})
        if row["item"]:
            one["passages"].append(row["item"])
    return list(out.values())
