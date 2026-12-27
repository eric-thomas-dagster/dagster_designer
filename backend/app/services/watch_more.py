"""Checks someone adds to a watched table, beyond the suggested ones.

Each one is a query that counts what is wrong, so 0 passes. It runs inside the database, and it can be tried before it is
saved. What it checks is written in front of the query, which is also how the screen knows it again."""
import re
from decimal import Decimal, InvalidOperation
from typing import Any

from . import watch

LOOKS = {
    "email": ("an email address", "^[^@ ]+@[^@ ]+[.][^@ ]+$"),
    "web": ("a web address", "^https?.//[^ ]+$"),
    "phone": ("a phone number", "^[+]?[0-9 ().-]+$"),
    "digits": ("only digits", "^[0-9]+$"),
}
_ACROSS = "SELECT CASE WHEN {wrong} THEN 1 ELSE 0 END FROM {table}"


class CannotCheck(ValueError):
    """Said to the person as it is."""


def plain(text: str) -> str:
    """Words that can stand in front of a query, without what means something to the settings, a driver or SQL."""
    return re.sub(r"\s+", " ", re.sub(r"[{}%:]|\*/|/\*", " ", text)).strip()[:200]


def _number(value: Any, what: str) -> str | None:
    if value is None or not str(value).strip():
        return None
    try:
        number = Decimal(str(value).strip().replace(",", ""))
        if not number.is_finite():
            raise InvalidOperation
    except InvalidOperation:
        raise CannotCheck(f"{what} has to be a number.") from None
    text = f"{number:f}"
    return text.rstrip("0").rstrip(".") if "." in text else text


def _percent(asked: dict[str, Any], most: int) -> str:
    number = _number(asked.get("percent"), "The percentage")
    if number is None or not 0 <= Decimal(number) <= most:
        raise CannotCheck(f"The percentage has to be between 0 and {most}.")
    return number


def _own_query(sql: str) -> str:
    sql = sql.strip().rstrip(";").strip()
    if not re.match(r"(select|with)\b", sql, re.I):
        raise CannotCheck("The query has to start with SELECT. It finds the rows that are wrong.")
    if ";" in sql:
        raise CannotCheck("Only one query fits here, without a ; in it.")
    if re.search(r"\{[{%#]", sql):
        raise CannotCheck("The query can't have {{, {% or {# in it.")
    return sql


def build(database: str, schema: str, name: str, asked: dict[str, Any], taken: list[str] | None = None) -> dict[str, Any]:
    """The check for what was asked, as the screen and the settings take it. `taken`: ids this table's checks have already."""
    def q(column: Any) -> str:
        if not column or not watch._database._usable(str(column)):
            raise CannotCheck("Pick a column.")
        return watch._database.quoted(database, str(column))

    def table_of(s: str, n: str) -> str:
        return ".".join(watch._database.quoted(database, p) for p in (s, n) if p)

    kind, column, table = asked.get("kind"), asked.get("column"), table_of(schema, name)
    counts = True  # whether the answer is a number of rows
    if kind == "unique":
        return {"id": f"no_repeats_in_{watch.slug(q(column) and column)}", "kind": "unique", "column": column, "on": True}
    if kind == "values":
        values = list(dict.fromkeys(v.strip() for v in asked.get("values") or [] if v.strip()))
        if not values:
            raise CannotCheck("Fill in at least one value.")
        if any(set(v) & set("{}%:\\") for v in values):
            raise CannotCheck("The values can't have { } % : or \\ in them.")
        return {"id": f"known_values_in_{watch.slug(q(column) and column)}", "kind": "values", "column": column, "values": values, "on": True}
    if kind == "between":
        low, high = _number(asked.get("low"), "The lowest"), _number(asked.get("high"), "The highest")
        if low is None and high is None:
            raise CannotCheck("Fill in the lowest or the highest.")
        if low is not None and high is not None and Decimal(low) > Decimal(high):
            raise CannotCheck("The lowest is higher than the highest.")
        wrong = " OR ".join([*([f"{q(column)} < {low}"] if low is not None else []), *([f"{q(column)} > {high}"] if high is not None else [])])
        text = f"{column} is between {low} and {high}" if low is not None and high is not None else f"{column} is at least {low}" if low is not None else f"{column} is at most {high}"
        key, sql = f"{column}_in_range", f"SELECT COUNT(*) FROM {table} WHERE {wrong}"
    elif kind == "filled":
        most = _percent(asked, 100)
        text = f"{column} is never blank" if most == "0" else f"{column} is blank in at most {most} percent of the rows"
        key, counts = f"{column}_filled_in", False
        sql = _ACROSS.format(wrong=f"(COUNT(*) - COUNT({q(column)})) * 100 > {most} * COUNT(*)", table=table)
    elif kind == "looks":
        if asked.get("looks") not in LOOKS:
            raise CannotCheck("Pick what it should look like.")
        words, pattern = LOOKS[asked["looks"]]
        wrong = {"postgresql": f"{q(column)} !~ '{pattern}'", "duckdb": f"NOT regexp_matches({q(column)}, '{pattern}')",
                 "snowflake": f"NOT REGEXP_LIKE({q(column)}, '{pattern}')"}[database]
        text, key, sql = f"{column} is always {words}", f"{column}_looks_right", f"SELECT COUNT(*) FROM {table} WHERE {wrong}"
    elif kind == "found":
        other = asked.get("other") or {}
        if not other.get("name"):
            raise CannotCheck("Pick the other table.")
        text, key = f"{column} is always in {other['name']}", f"{column}_in_{other['name']}"
        sql = (f"SELECT COUNT(*) FROM {table} AS a WHERE a.{q(column)} IS NOT NULL AND NOT EXISTS "
               f"(SELECT 1 FROM {table_of(other.get('schema') or '', other['name'])} AS b WHERE b.{q(other.get('column'))} = a.{q(column)})")
    elif kind == "order":
        if column == asked.get("second"):
            raise CannotCheck("Pick two different columns.")
        text, key = f"{column} is never after {asked.get('second')}", f"{column}_before_{asked.get('second')}"
        sql = f"SELECT COUNT(*) FROM {table} WHERE {q(column)} > {q(asked.get('second'))}"
    elif kind == "usual":
        when, percent, counts = q(asked.get("time")), _percent(asked, 1000), False
        def back(days: int) -> str:
            return f"CURRENT_DATE - INTERVAL '{days} days'"
        measure = f"COALESCE({q(column)}, 0)" if column else "1"
        week, before = f"SUM(CASE WHEN {when} >= {back(7)} THEN {measure} ELSE 0 END)", f"SUM(CASE WHEN {when} < {back(7)} THEN {measure} ELSE 0 END)"
        text = f"{f'The total of {column}' if column else 'The number of new rows'} in a week stays within {percent} percent of usual"
        key = f"usual_{column or 'new_rows'}"
        # Usual is the average of the four weeks before. A table without that much history yet has no usual.
        sql = _ACROSS.format(table=table, wrong=f"MIN({when}) < {back(28)} AND ABS({week} * 4 - {before}) * 100 > {percent} * ABS({before})")
        sql += f" WHERE {when} >= {back(35)} AND {when} < CURRENT_DATE"
    elif kind == "columns":
        names = [str(c) for c in asked.get("columns") or [] if watch._database._usable(str(c))]
        if not names:
            raise CannotCheck("This table has no columns that can be checked.")
        def text_of(value: str) -> str:
            return "'" + value.replace("'", "''") + "'"
        text, key, counts = f"None of its {len(names)} columns disappear" if len(names) > 1 else f"{names[0]} doesn't disappear", "columns_still_there", False
        sql = (f"SELECT {len(names)} - COUNT(*) FROM information_schema.columns WHERE table_schema = {text_of(schema)} AND table_name = {text_of(name)} "
               f"AND column_name IN ({', '.join(text_of(n) for n in names)})")
    elif kind == "sql":
        text = plain(str(asked.get("text") or ""))
        if not text:
            raise CannotCheck("Say in a few words what should be true.")
        key, sql = text, f"SELECT COUNT(*) FROM (\n{_own_query(str(asked.get('sql') or ''))}\n) AS wrong_rows"
    else:
        raise CannotCheck("That kind of check doesn't exist.")
    base = check_id = re.sub(r"^(?=\d)", "check_", watch.slug(str(asked.get("id") or key).lower())[:60])
    n = 2
    while check_id in (taken or []):
        check_id, n = f"{base}_{n}", n + 1
    return {"id": check_id, "kind": "added", "text": plain(text), "sql": sql, "counts": counts, "on": True}


def query_of(database: str, schema: str, name: str, check: dict[str, Any]) -> str:
    """The query that answers a new check with 0 when all is well."""
    if check["kind"] == "added":
        return check["sql"]
    table = ".".join(watch._database.quoted(database, p) for p in (schema, name) if p)
    return watch._entry(database, table, check)[1]["sql_query"]


def note(check: dict[str, Any], found: Any) -> str | None:
    """What trying it showed, when it isn't so now."""
    wrong = int(found or 0)
    if not wrong:
        return None
    if check.get("counts", True):
        return f"{wrong:,} {'row breaks' if wrong == 1 else 'rows break'} this now, so it would fail today."
    return "This isn't so now, so it would fail today."


def from_monitor(kind: str, params: dict[str, Any], table: dict[str, Any]) -> dict[str, Any]:
    """What to build for a check from the screens that suggest checks for any asset. `table`: how its data looks now."""
    column = params.get("column")
    if kind in ("not_null", "null_ratio"):
        return {"kind": "filled", "column": column, "percent": float(params.get("max_null_ratio") or 0) * 100 if kind == "null_ratio" else 0}
    if kind in ("uniqueness", "duplicate_count"):
        return {"kind": "unique", "column": column or next(iter(params.get("columns") or []), None)}
    if kind == "accepted_values":
        return {"kind": "values", "column": column, "values": [str(v) for v in params.get("values") or []]}
    if kind in ("accepted_range", "min_max_check"):
        return {"kind": "between", "column": column, "low": params.get("min_value", params.get("min_of_min")), "high": params.get("max_value", params.get("max_of_max"))}
    if kind == "schema_change":
        return {"kind": "columns", "columns": [c["name"] for c in table["columns"]]}
    if kind == "custom" and params.get("sql"):
        name = ".".join(p for p in (table["schema"], table["name"]) if p)
        return {"kind": "sql", "sql": re.sub(r"\{\{\s*ref\([^)]*\)\s*\}\}", name, params["sql"]), "text": params.get("text") or "Nothing is wrong"}
    if kind == "row_count" and params.get("min_row_count") is not None:
        return {"kind": "sql", "text": f"Has at least {params['min_row_count']} rows",
                "sql": f"SELECT 1 FROM {table['table']} HAVING COUNT(*) < {int(params['min_row_count'])}"}
    if kind in ("row_count", "anomaly_detection", "mean_shift"):
        if not table["times"]:
            raise CannotCheck("This table has no column with a date in it, so what is usual for it can't be told.")
        return {"kind": "usual", "time": next(iter(table["times"])), "percent": params.get("max_delta_pct") or 50, "column": column if kind == "mean_shift" else None}
    raise CannotCheck("This kind of check can't be used on a table from a watched database. Pick another one under New monitor.")
