"""Made-up rows for trying a pipeline out: the same request always gives the same rows."""

import json
import random
from datetime import date, datetime, timedelta
from typing import Any

FIRST = "Ada Ben Carla Diego Emma Farid Grace Hiro Ines Jonas Kira Leo Maya Noah Olga Priya Quinn Rosa Sam Tara".split()
LAST = "Adams Brown Costa Diaz Evans Fischer Garcia Hall Ito Jones Khan Lopez Moore Novak Olsen Patel Rossi Smith Tan Weber".split()
COMPANIES = ["Acorn Supply", "Blue Harbor", "Cedar Labs", "Delta Foods", "Evergreen Co", "Foxglove", "Granite Works", "Hilltop"]
CITIES = [("Austin", "United States"), ("Berlin", "Germany"), ("Chicago", "United States"), ("Lagos", "Nigeria"),
          ("Lyon", "France"), ("Osaka", "Japan"), ("Porto", "Portugal"), ("Toronto", "Canada")]
WORDS = "amber basic cotton daily extra fresh garden heavy ivory jumbo large mini".split()
KINDS = ("id", "name", "email", "company", "city", "country", "integer", "number", "date", "datetime", "yes_no", "choice", "text")
MAX_ROWS = 10_000


def _day(value: Any, default: date) -> date:
    return date.fromisoformat(str(value)[:10]) if value else default


def _value(kind: str, spec: dict[str, Any], i: int, person: tuple[str, str], place: tuple[str, str], rng: random.Random) -> Any:
    lo, hi = spec.get("min"), spec.get("max")
    if kind == "id":
        return (int(lo) if lo is not None else 1) + i
    if kind == "name":
        return " ".join(person)
    if kind == "email":
        return f"{person[0]}.{person[1]}@example.com".lower()
    if kind == "company":
        return rng.choice(COMPANIES)
    if kind == "city":
        return place[0]
    if kind == "country":
        return place[1]
    if kind == "integer":
        lo = int(lo if lo is not None else 1)
        return rng.randint(lo, int(hi if hi is not None else lo + 99))
    if kind == "number":
        lo = float(lo if lo is not None else 1)
        return round(rng.uniform(lo, float(hi if hi is not None else lo + 499)), 2)
    if kind in ("date", "datetime"):
        start = _day(spec.get("start"), date(2025, 1, 1))
        end = _day(spec.get("end"), start + timedelta(days=364))
        day = start + timedelta(days=rng.randint(0, max(0, (end - start).days)))
        if kind == "date":
            return day.isoformat()
        return datetime(day.year, day.month, day.day, rng.randint(0, 23), rng.randint(0, 59), rng.randint(0, 59)).isoformat(sep=" ")
    if kind == "yes_no":
        return rng.random() < 0.5
    if kind == "choice":
        return rng.choice(spec["values"])
    return f"{rng.choice(WORDS)} {rng.choice(WORDS)}"


def make_rows(columns: list[dict[str, Any]], count: int) -> list[dict[str, Any]]:
    """`count` rows of `columns` ([{name, kind, min?, max?, start?, end?, values?, blank_percent?}]). ValueError says what's wrong."""
    if not 1 <= count <= MAX_ROWS:
        raise ValueError(f"rows must be between 1 and {MAX_ROWS:,}")
    seen: set[str] = set()
    for c in columns:
        name = c.get("name") if isinstance(c, dict) else None
        if not isinstance(name, str) or not name.strip():
            raise ValueError("every column needs a name")
        if name in seen:
            raise ValueError(f"there are two columns called '{name}'")
        seen.add(name)
        if c.get("kind") not in KINDS:
            raise ValueError(f"column '{name}': kind must be one of {', '.join(KINDS)}")
        if c["kind"] == "choice" and not (isinstance(c.get("values"), list) and c["values"]):
            raise ValueError(f"column '{name}': a choice needs a list of values")
    if not columns:
        raise ValueError("give at least one column")
    rng = random.Random(json.dumps(columns, sort_keys=True, default=str))
    rows = []
    for i in range(count):
        person, place = (rng.choice(FIRST), rng.choice(LAST)), rng.choice(CITIES)
        row = {}
        for c in columns:
            value = _value(c["kind"], c, i, person, place, rng)
            row[c["name"]] = None if rng.random() * 100 < float(c.get("blank_percent") or 0) else value
        rows.append(row)
    return rows
