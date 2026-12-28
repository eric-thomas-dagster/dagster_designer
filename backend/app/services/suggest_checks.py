"""Checks that fit a step's data, from the rows it gave last."""
import json
from typing import Any

from . import watch

FEW = 8


def _number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v


def profile(rows: list[dict[str, Any]], names: list[str], total: int | None) -> dict[str, Any]:
    """What the checks for a database table are suggested from, for any rows."""
    columns = []
    for name in names:
        there = [r.get(name) for r in rows if r.get(name) not in (None, "") and r.get(name) == r.get(name)]
        numbers = bool(there) and all(_number(v) for v in there)
        kinds = {json.dumps(v, default=str, sort_keys=True) for v in there}
        words = bool(there) and all(isinstance(v, str) for v in there)
        columns.append({"name": name, "type": "number" if numbers else "text", "family": "number" if numbers else "text", "filled": len(there), "different": len(kinds),
                        "lowest": min(there) if numbers else None,
                        "values": sorted(set(there)) if words and len(kinds) <= FEW and len(there) >= 5 * len(kinds) else None})
    return {"looked_at": len(rows), "rows": max(total or 0, len(rows)), "columns": columns, "times": {}}


def suggest(rows: list[dict[str, Any]], names: list[str], total: int | None) -> list[dict[str, Any]]:
    """{check_kind, description, rationale, on, and that kind's settings}, the ones worth having first."""
    found = profile(rows, names, total)
    out: list[dict[str, Any]] = []
    for c in watch.suggest(found):
        kind, note = c["kind"], c.get("note")
        if kind == "rows":
            out.append({"id": c["id"], "check_kind": "row_count", "min_row_count": c["min_rows"], "description": watch.words(c), "rationale": note, "on": c["on"]})
        elif kind == "blank":
            out += [{"id": f"{col['name']}_not_blank", "check_kind": "not_null", "target_column": col["name"], "description": f"{col['name']} is never blank",
                     "rationale": "It is always filled in now.", "on": col["on"]} for col in c["columns"][:12]]
        elif kind == "unique":
            out.append({"id": c["id"], "check_kind": "uniqueness", "target_column": c["column"], "description": watch.words(c), "rationale": "Every row has its own now.", "on": c["on"]})
        elif kind == "positive":
            out.append({"id": c["id"], "check_kind": "accepted_range", "target_column": c["column"], "min_value": 0, "description": watch.words(c), "rationale": "It never is now.", "on": c["on"]})
        elif kind == "values":
            out.append({"id": c["id"], "check_kind": "accepted_values", "target_column": c["column"], "accepted_values": c["values"], "description": watch.words(c),
                        "rationale": "These are the only values in it now. A new one would fail.", "on": False})
    return out
