"""Watching a database nothing in the project makes: its tables as external assets, checks on them, and when those run.

One connection has the list of its tables (external_asset_catalog), their checks (enhanced_data_quality_checks, run as
queries through the connection), a schedule (cron_schedule), and one more schedule for each other time some checks run at. The checks on the screen are built from what is saved
in those steps, so nothing else has to be kept."""
import importlib.util
import re
from typing import Any

from . import connections

_spec = importlib.util.spec_from_file_location("list_database", connections._SCRIPT)
_database = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_database)

CATALOG, CHECKS, SCHEDULE = "external_asset_catalog", "enhanced_data_quality_checks", "cron_schedule"
OWN = "own_schedules"
_CLASSES = {CATALOG: "ExternalAssetCatalogComponent", CHECKS: "EnhancedDataQualityChecks", SCHEDULE: "CronScheduleComponent"}
_KINDS = {"postgresql": "postgres", "duckdb": "duckdb", "snowflake": "snowflake"}
VERY_LARGE = 50_000_000
_LEADING = re.compile(r'(?:(?:"(?:[^"]|"")*"|[^".]+)\.)*')  # the schema in front of a table's own name
_NEVER_BLANK = ("email", "status", "name", "amount", "total", "price", "date", "created", "type", "state")
_COUNTED = ("amount", "price", "total", "quantity", "qty", "cost", "revenue", "subtotal", "count", "units")
_LISTED = ("status", "state", "type", "kind", "category", "currency", "country", "region", "tier", "plan", "channel", "priority", "stage", "level")


def slug(text: str) -> str:
    return re.sub(r"\W+", "_", text, flags=re.ASCII).strip("_") or "table"


def step_names(connection: str) -> dict[str, str]:
    base = f"watch_{slug(connection).lower()}"
    return {CATALOG: base, CHECKS: f"{base}_checks", SCHEDULE: f"{base}_schedule"}


def own_schedule(connection: str, cron: str) -> str:
    """The step for checks that run at another time than the rest."""
    said = cron.strip().replace("*", "x").replace("/", "per").replace(",", "and").replace("-", "to")
    return f"{step_names(connection)[SCHEDULE]}_{slug(said).lower()}"


# --- What to suggest ----------------------------------------------------------------------------------------------------

def _has(name: str, words: tuple[str, ...]) -> bool:
    parts = re.split(r"[^a-z0-9]+", re.sub(r"([a-z])([A-Z])", r"\1_\2", name).lower())
    return any(w in parts for w in words)


def _is_id(name: str) -> bool:
    return bool(re.search(r"(^|[_\s])(id|uuid|key)$", name.lower()) or re.search(r"[a-z]I[dD]$", name))


def _about_half(rows: int) -> int:
    half = rows // 2
    digits = max(len(str(half)) - 2, 0)
    return max(half // 10**digits * 10**digits, 1)


def _join(words: list[str]) -> str:
    return words[0] if len(words) == 1 else f"{', '.join(words[:-1])} and {words[-1]}"


def _ago(hours: float) -> str:
    return f"{round(hours / 24)} days" if hours >= 48 else f"{round(hours)} hours"


def _new_rows(table: dict[str, Any]) -> dict[str, Any] | None:
    types = {c["name"]: c["type"].lower() for c in table["columns"]}
    found = []
    for name, t in table["times"].items():
        wait = t["longest_wait"]
        if t["days"] < 5 or not wait or wait > 35 or t["hours_old"] < -24:
            continue  # too little to go on, or dates that lie ahead, like when something is due
        hours = wait * 24 + (35 if types[name] == "date" else 12)  # a date is midnight; the odd hours tell the two apart later
        late = t["hours_old"] > hours
        found.append({"id": "new_rows_arriving", "kind": "fresh", "column": name, "hours": hours, "days": wait, "on": not late,
                      "clock": "zoned" if re.search(r"with time zone|_l?tz", types[name]) and "without" not in types[name] else "utc",
                      **({"note": f"The newest row is {_ago(t['hours_old'])} old, so this would fail today."} if late else {})})
    return next((f for f in found if f["on"]), found[0] if found else None)


def suggest(table: dict[str, Any]) -> list[dict[str, Any]]:
    """Checks that fit what a table's data looks like now, the ones worth having switched on."""
    seen, rows, columns = table["looked_at"], table["rows"], table["columns"]
    out: list[dict[str, Any]] = []
    if not seen:
        return [{"id": "enough_rows", "kind": "rows", "min_rows": 1, "on": False, "note": "It's empty now, so this would fail today."}]
    huge = (rows or 0) > VERY_LARGE
    fresh = _new_rows(table)
    if fresh:
        out.append(fresh)
    out.append({"id": "enough_rows", "kind": "rows", "min_rows": _about_half(rows or seen), "on": True,
                "note": f"It has {rows:,} now." if rows else f"It has {seen:,} or more now."})
    full = [c["name"] for c in columns if c["filled"] == seen]
    if full:
        likely = [n for n in full if _is_id(n)] + [n for n in full if not _is_id(n) and _has(n, _NEVER_BLANK)]
        chosen = likely[:4]
        out.append({"id": "nothing_blank", "kind": "blank", "on": bool(chosen) and not huge,
                    "columns": [{"name": n, "on": n in chosen} for n in [*chosen, *(n for n in full if n not in chosen)][:20]]})
    # The first column that has a different id on every row is the table's own.
    own = next((c["name"] for c in columns if _is_id(c["name"]) and seen > 1 and c.get("different") == seen), None)
    if own:
        out.append({"id": f"no_repeats_in_{slug(own)}", "kind": "unique", "column": own, "on": not huge})
    for c in columns:
        if c["family"] == "number" and _has(c["name"], _COUNTED) and c.get("lowest") is not None and c["lowest"] >= 0:
            out.append({"id": f"{slug(c['name'])}_not_negative", "kind": "positive", "column": c["name"], "on": not huge})
        values = c.get("values")
        if values and _has(c["name"], _LISTED) and all(len(v) <= 40 and not set(v) & set("{}%:\\") for v in values):
            out.append({"id": f"known_values_in_{slug(c['name'])}", "kind": "values", "column": c["name"], "values": values, "on": False})
    return out


def words(check: dict[str, Any]) -> str:
    """A check in a sentence."""
    kind, column = check["kind"], check.get("column")
    if kind == "fresh":
        days = check["days"]
        return "New rows arrive every day" if days <= 1 else f"New rows arrive at least every {days} days"
    if kind == "rows":
        return f"Has at least {check['min_rows']:,} rows" if check["min_rows"] > 1 else "Isn't empty"
    if kind == "blank":
        chosen = [c["name"] for c in check["columns"] if c["on"]]
        return f"{_join(chosen)} {'is' if len(chosen) == 1 else 'are'} never blank" if chosen else "Nothing important is blank"
    if kind == "unique":
        return f"No two rows have the same {column}"
    if kind == "positive":
        return f"{column} is never negative"
    if kind == "values":
        return f"{column} is always {_join(check['values']).replace(' and ', ' or ')}"
    return check.get("text") or check["id"].replace("_", " ").capitalize()


# --- To and from the steps' settings ---------------------------------------------------------------------------------------

def _setting(kind: str, table: str, column: str) -> str:
    """A column as the settings take it. Dagster drops the quotes of a value that is nothing but a quoted name, so a name that
    needs them comes with its table: customers."Full Name"."""
    q = _database.quoted(kind, column)
    return f"{table.removeprefix(_LEADING.match(table)[0])}.{q}" if q.startswith('"') else q


def _entry(kind: str, table: str, check: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    """(kind of check, its settings) for the checks step. They all run inside the database, so a big table is never copied out."""
    base = {"name": check["id"], "severity": "ERROR"}
    q = _database.quoted(kind, check["column"]) if check.get("column") else ""
    if check["kind"] == "added":
        return "custom_sql_check", {**base, "sql_query": f"/* {check['text']} */ {check['sql']}", "comparison": "equals", "expected_result": 0}
    if check["kind"] == "rows":
        return "row_count_check", {**base, "min_rows": max(int(check["min_rows"]), 1)}
    if check["kind"] == "blank":
        columns = [_setting(kind, table, c["name"]) for c in check["columns"] if c["on"]]
        return ("null_check", {**base, "columns": columns}) if columns else None
    if check["kind"] == "positive":
        return "range_check", {**base, "columns": [{"column": _setting(kind, table, check["column"]), "min_value": 0}]}
    if check["kind"] == "fresh":
        now = "CURRENT_TIMESTAMP" if check["clock"] == "zoned" else "SYSDATE()" if kind == "snowflake" else "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')"
        return "custom_sql_check", {**base, "sql_query": f"SELECT COUNT(*) FROM {table} WHERE {q} >= {now} - INTERVAL '{int(check['hours'])} hours'",
                                    "comparison": "greater_than", "expected_result": 0}
    if check["kind"] == "unique":
        return "custom_sql_check", {**base, "sql_query": f"SELECT COUNT({q}) - COUNT(DISTINCT {q}) FROM {table}", "comparison": "equals", "expected_result": 0}
    if check["kind"] == "values":
        listed = ", ".join("'" + v.replace("'", "''") + "'" for v in check["values"])
        return "custom_sql_check", {**base, "sql_query": f"SELECT COUNT(*) FROM {table} WHERE {q} NOT IN ({listed})", "comparison": "equals", "expected_result": 0}
    return None


def _bare(name: str) -> str:
    quoted = re.search(r'"((?:[^"]|"")*)"$', name)
    return quoted[1].replace('""', '"') if quoted else name


def _read_back(kind: str, entry: dict[str, Any]) -> dict[str, Any]:
    """The check as it is on the screen, from its settings. One that was written by hand keeps its settings as they are."""
    base, sql = {"id": str(entry.get("name") or kind), "on": True}, str(entry.get("sql_query") or "")
    if m := re.match(r"/\* (.+?) \*/ ", sql):
        return {**base, "kind": "kept", "text": m[1]}
    if kind == "row_count_check" and "min_rows" in entry:
        return {**base, "kind": "rows", "min_rows": entry["min_rows"]}
    if kind == "null_check":
        return {**base, "kind": "blank", "columns": [{"name": _bare(c), "on": True} for c in entry.get("columns") or []]}
    if kind == "range_check" and base["id"].endswith("_not_negative"):
        return {**base, "kind": "positive", "column": _bare(entry["columns"][0]["column"])}
    if m := re.search(r" WHERE (.+) >= .*INTERVAL '(\d+) hours'$", sql):
        return {**base, "kind": "fresh", "column": _bare(m[1]), "hours": int(m[2]), "days": max((int(m[2]) - (35 if int(m[2]) % 24 == 11 else 12)) // 24, 1),
                "clock": "zoned" if ">= CURRENT_TIMESTAMP" in sql else "utc"}
    if m := re.match(r"SELECT COUNT\((.+)\) - COUNT\(DISTINCT ", sql):
        return {**base, "kind": "unique", "column": _bare(m[1])}
    if m := re.search(r" WHERE (.+) NOT IN \((.+)\)$", sql):
        return {**base, "kind": "values", "column": _bare(m[1]), "values": [v.replace("''", "'") for v in re.findall(r"'((?:[^']|'')*)'", m[2])]}
    return {**base, "kind": "kept"}


def _find(project: Any, step: str, component: str) -> Any | None:
    return next((c for c in project.components if c.id == step and c.component_type.split(".")[-1] == _CLASSES[component]), None)


def _own_schedules(project: Any, connection: str) -> dict[str, Any]:
    """The steps that run some checks at another time than the rest."""
    # By its name, not by its time: the time can have been changed since. The rest of the name is a time, not another connection's.
    name = re.compile(re.escape(step_names(connection)[SCHEDULE]) + r"_(?:\d|x|per|and|to|_)+")
    return {c.id: c.attributes or {} for c in project.components
            if c.component_type.split(".")[-1] == _CLASSES[SCHEDULE] and name.fullmatch(c.id)}


def steps_of(project: Any, connection: str) -> list[str]:
    """Every step that watching this connection made."""
    return [*(step for part, step in step_names(connection).items() if _find(project, step, part)), *_own_schedules(project, connection)]


def wanted_steps(connection: str, settings: dict[str, Any]) -> dict[str, tuple[str, dict[str, Any]]]:
    """{step: (component, its settings)} for what settings_for says."""
    names = step_names(connection)
    return {**{names[part]: (part, s) for part, s in settings.items() if part in names}, **{step: (SCHEDULE, s) for step, s in settings.get(OWN, {}).items()}}


def watched(project: Any, connection: str) -> dict[str, Any]:
    """What is being watched through a connection: its tables with their checks, and when they are checked."""
    names = step_names(connection)
    found = {part: _find(project, step, part) for part, step in names.items()}
    checks = (found[CHECKS].attributes or {}).get("assets") or {} if found[CHECKS] else {}
    own = _own_schedules(project, connection)
    other_time = {key: s["cron_expression"] for s in own.values() for key in s.get("asset_check_keys") or []}
    tables = []
    for a in ((found[CATALOG].attributes or {}).get("assets") or []) if found[CATALOG] else []:
        about = a.get("metadata") or {}
        if not about.get("table"):
            continue
        settings = checks.get(a["key"]) or {}
        found_checks = [_read_back(kind, e) for kind, entries in settings.items() if isinstance(entries, list) for e in entries]
        for c in found_checks:
            if cron := other_time.get(f"{a['key']}:{c['id']}"):
                c["cron"] = cron
        tables.append({"schema": about.get("schema") or "", "name": about["table"], "view": "view" in (a.get("kinds") or []), "key": a["key"],
                       "checks": found_checks})
    when = (found[SCHEDULE].attributes or {}) if found[SCHEDULE] else {}
    timezone = when.get("execution_timezone") or next((s.get("execution_timezone") for s in own.values()), None)
    return {"connection": connection, "tables": tables, "cron": when.get("cron_expression"), "timezone": timezone}


def table_of(project: Any, asset: str) -> tuple[str, dict[str, Any]] | None:
    """(connection, table) for an asset that is a watched table."""
    return next(((connections.key_of(c), t) for c in project.components if connections.is_connection(c)
                 for t in watched(project, connections.key_of(c))["tables"] if t["key"] == asset), None)


def with_saved(suggested: list[dict[str, Any]], saved: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Fresh suggestions for a table that is watched already: on is what was chosen before, with the numbers chosen then."""
    before = {c["id"]: c for c in saved}
    out = []
    for s in suggested:
        old = before.pop(s["id"], None)
        merged = {**s, "on": old is not None}
        if old and s["kind"] == old["kind"] == "rows":
            merged["min_rows"] = old["min_rows"]
        if old and s["kind"] == old["kind"] == "blank":
            chosen = [c["name"] for c in old["columns"]]
            merged["columns"] = [{"name": n, "on": True} for n in chosen] + [{**c, "on": False} for c in s["columns"] if c["name"] not in chosen]
        if old and s["kind"] == old["kind"] == "fresh":
            merged = {**old, **({"note": s["note"]} if "note" in s else {})}
        if old and s["kind"] == old["kind"] == "values":
            merged["values"] = old["values"]  # not what is in the data now: that may be the very thing that is wrong
        if old and old.get("cron"):
            merged["cron"] = old["cron"]
        out.append(merged)
    return out + list(before.values())


def settings_for(project: Any, connection: str, kind: str, tables: list[dict[str, Any]], cron: str, timezone: str) -> dict[str, dict[str, Any]]:
    """The steps' settings, with the extra schedules under OWN. No tables: nothing to keep."""
    if not tables:
        return {}
    names, catalog, checks, run = step_names(connection), [], {}, {}
    before = watched(project, connection)["tables"]
    keys = {(t["schema"], t["name"]): t["key"] for t in before}
    saved = ((_find(project, names[CHECKS], CHECKS) or type("", (), {"attributes": {}})).attributes or {}).get("assets") or {}
    taken = set(keys.values())
    for t in tables:
        key = keys.get((t["schema"], t["name"]))
        if key is None:
            base = key = "/".join(slug(p) for p in (connection, t["schema"], t["name"]) if p)
            n = 2
            while key in taken:
                key, n = f"{base}_{n}", n + 1
            taken.add(key)
        table = ".".join(_database.quoted(kind, p) for p in (t["schema"], t["name"]) if p)
        catalog.append({"key": key, "kinds": [_KINDS[kind], "view" if t.get("view") else "table"], "group_name": slug(connection).lower(),
                        "description": f"{t['name']} in {t['schema'] or connection}, watched through {connection}. Nothing in this project makes it.",
                        "metadata": {"connection": connection, "schema": t["schema"], "table": t["name"], "dagster/table_name": f"{t['schema']}.{t['name']}".strip(".")}})
        settings: dict[str, Any] = {}
        for c in t["checks"]:
            if not c.get("on"):
                continue
            if c["kind"] == "kept":
                made = next(((k, e) for k, entries in (saved.get(key) or {}).items() if isinstance(entries, list) for e in entries if e.get("name") == c["id"]), None)
            else:
                made = _entry(kind, table, c)
            if made:
                settings.setdefault(made[0], []).append(made[1])
                run.setdefault(c.get("cron") or cron, []).append(f"{key}:{made[1]['name']}")
        if settings:
            checks[key] = {"data_source_type": "database", "table_name": table, "database_resource_key": connection, **settings}
    out: dict[str, dict[str, Any]] = {CATALOG: {"assets": catalog}}
    if checks:
        out[CHECKS] = {"assets": checks}
        for at, keys in run.items():
            step = names[SCHEDULE] if at == cron else own_schedule(connection, at)
            made = {"schedule_name": step, "cron_expression": at, "execution_timezone": timezone, "default_status": "RUNNING",
                    "asset_check_keys": keys, "description": f"Checks the tables watched through {connection}."}
            if at == cron:
                out[SCHEDULE] = made
            else:
                out.setdefault(OWN, {})[step] = made
    return out


def alerts_after(project: Any, before: list[str], now: list[str]) -> dict[str, dict[str, Any] | None]:
    """Messages about these checks, kept in step with them: their new settings, or None for one with nothing left to tell about."""
    out: dict[str, dict[str, Any] | None] = {}
    for c in project.components:
        told = (c.attributes or {}).get("checks")
        if not c.component_type.endswith("FailureAlertSensorComponent") or not isinstance(told, list) or not set(told) & set(before):
            continue
        checks = [k for k in told if k not in before] + now
        if checks != told:
            out[c.id] = {**c.attributes, "checks": checks} if checks or c.attributes.get("assets") else None
    return out


def sentences(project: Any) -> dict[tuple[str, str], str]:
    """{(asset, check): what it checks, in words} for every watched table."""
    out = {}
    for c in project.components:
        if connections.is_connection(c):
            for t in watched(project, connections.key_of(c))["tables"]:
                for check in t["checks"]:
                    if check["kind"] != "kept" or check.get("text"):
                        out[(t["key"], check["id"])] = words(check)
    return out
