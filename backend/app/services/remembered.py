"""Answers about a local project's runs, kept in its .designer_dagster_home until a run changes them.

Reading the runs needs Dagster: about 4 s for the first question after the app starts, and up to half a minute for what only its
web server knows. Mostly nothing has run since the app was last open, so the answer from then is still the right one. What tells
is one line from runs.db, which takes 2 ms."""

import hashlib
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

FILE = "remembered.json"
VERSION = 1  # raise it when an answer gets another shape
_MOST = 24
_A_DAY = 86_400


def runs_mark(home: Path) -> str | None:
    """Changes with every new, updated or deleted run. None: can't be told, or a run is still going."""
    db = home / "history" / "runs.db"
    if not db.exists():
        return None
    try:
        conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True, timeout=1)
        try:
            count, last, changed, going = conn.execute(
                "SELECT count(*), max(id), max(update_timestamp), "
                "sum(status NOT IN ('SUCCESS', 'FAILURE', 'CANCELED') AND strftime('%s', update_timestamp) > ?) FROM runs", (str(int(time.time()) - _A_DAY),),
            ).fetchone()
        finally:
            conn.close()
    except sqlite3.Error:
        return None
    return None if going else f"{count}/{last}/{changed}"


def _key(name: str, asked: Any) -> str:
    return f"{name}:{hashlib.sha256(json.dumps(asked, sort_keys=True, default=str).encode()).hexdigest()[:16]}"


def _read(home: Path) -> dict[str, Any]:
    try:
        kept = json.loads((home / FILE).read_text(encoding="utf-8"))
        return kept["answers"] if kept.get("version") == VERSION else {}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {}


def recall(home: Path, name: str, asked: Any) -> Any:
    """The kept answer, or None when there is none or a run has come since."""
    kept = _read(home).get(_key(name, asked))
    return kept["answer"] if kept and kept["mark"] == runs_mark(home) else None


def keep(home: Path, name: str, asked: Any, answer: Any, mark: str | None) -> None:
    """`mark` is runs_mark from before the question was asked. Nothing is kept when a run came in between."""
    if mark is None or mark != runs_mark(home):
        return
    answers, key = _read(home), _key(name, asked)
    if (answers.get(key) or {}).get("mark") == mark and answers[key]["answer"] == answer:
        return
    answers.pop(key, None)
    answers = dict([*answers.items(), (key, {"mark": mark, "answer": answer})][-_MOST:])
    try:
        new = home / f"{FILE}.new"
        new.write_text(json.dumps({"version": VERSION, "answers": answers}, default=str), encoding="utf-8")
        new.replace(home / FILE)
    except OSError:
        pass  # only slower next time
