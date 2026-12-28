"""List a database's tables, or one table's columns. Runs in the project's own Python, which has its database drivers.

Reads {"kind", "connect", "what", "inside"} as JSON on stdin (it holds a password, so never the command line) and prints
{"rows": [...]} or {"error": "..."} as the last line. For watching a database, "overview" lists its tables and views with
the size the database already knows, "profile" looks at the data of the tables in "inside", and "columns_of" only names their columns."""
import datetime as dt
import json
import sys

_SYSTEM = ("information_schema", "pg_catalog", "performance_schema", "mysql", "sys", "pg_internal", "INFORMATION_SCHEMA")
_DRIVERS = {
    "postgresql": ["psycopg2", "psycopg", "pg8000"],
    "mysql": ["pymysql", "mysqlconnector", "MySQLdb"],
    "mssql": ["pymssql", "pyodbc"],
}
_MODULES = {"mysqlconnector": "mysql.connector"}
LIMIT = 5000


def _runner(kind, connect):
    """A function that runs a query with named parameters and returns its rows."""
    if kind == "sqlite":
        import pathlib
        import sqlite3
        path = pathlib.Path(connect["database"])
        if not path.is_file():
            raise FileNotFoundError(f"There is no database file at {connect['database']} yet")
        con = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
        return lambda sql, args: con.execute(sql, args).fetchmany(LIMIT)
    if kind == "duckdb":
        import duckdb
        con = duckdb.connect(connect["database"], read_only=not connect["database"].startswith("md:"))
        return lambda sql, args: con.execute(_dollars(sql, args), args).fetchmany(LIMIT)
    if kind == "snowflake":
        import snowflake.connector
        con = snowflake.connector.connect(login_timeout=20, **connect)
        return lambda sql, args: con.cursor().execute(_percents(sql, args), args or None).fetchmany(LIMIT)

    import importlib.util

    import sqlalchemy as sa
    url = sa.engine.make_url(connect["url"]) if "url" in connect else sa.URL.create(kind, **connect)
    base = url.get_backend_name()
    if url.drivername == base and base in _DRIVERS:
        def there(d):
            try:
                return importlib.util.find_spec(_MODULES.get(d, d)) is not None
            except ModuleNotFoundError:
                return False
        driver = next((d for d in _DRIVERS[base] if there(d)), None)
        if driver is None:
            raise ModuleNotFoundError(f"This project has no {base} driver installed yet. Adding a step that uses the database installs it")
        url = url.set(drivername=f"{base}+{driver}")
    con = sa.create_engine(url).connect()
    return lambda sql, args: con.execute(sa.text(sql), args).fetchmany(LIMIT)


def _dollars(sql, args):
    for name in args:
        sql = sql.replace(f":{name}", f"${name}")
    return sql


def _percents(sql, args):
    for name in args:
        sql = sql.replace(f":{name}", f"%({name})s")
    return sql


def look(kind, connect, what, inside):
    if kind == "url" and connect["url"].startswith(("sqlite:///", "duckdb:///")):
        kind, connect = connect["url"].split(":", 1)[0], {"database": connect["url"].split(":///", 1)[1].split("?")[0]}
    run = _runner(kind, connect)
    if kind == "sqlite":
        if what == "tables":
            rows = run("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name", {})
            return [{"name": r[0]} for r in rows]
        return [{"name": r[0], "type": r[1]} for r in run("SELECT name, type FROM pragma_table_info(:t)", {"t": inside})]
    if what == "tables":
        rows = run("SELECT table_schema, table_name FROM information_schema.tables ORDER BY table_schema, table_name", {})
        return [{"name": r[1], "schema": r[0]} for r in rows if r[0] not in _SYSTEM and (not inside or r[0].lower() == inside.lower())]
    schema, _, table = inside.rpartition(".")
    where, args = "lower(table_name) = lower(:t)", {"t": table}
    if schema:
        where, args = where + " AND lower(table_schema) = lower(:s)", {**args, "s": schema.rpartition(".")[2]}
    rows = run("SELECT table_schema, column_name, data_type FROM information_schema.columns WHERE " + where + " ORDER BY table_schema, ordinal_position", args)
    many = len({r[0] for r in rows}) > 1
    return [{"name": r[1], "type": r[2], **({"schema": r[0]} if many else {})} for r in rows]


# --- Watching a database: what is in it, and what its data usually looks like (Postgres, DuckDB, Snowflake) ---------------

SAMPLE = 50_000
_WIDEST = 60
_OVERVIEW = {
    "postgresql": "SELECT n.nspname, c.relname, c.relkind IN ('v', 'm'), CASE WHEN c.reltuples >= 0 AND c.relkind <> 'v' THEN CAST(c.reltuples AS BIGINT) END, NULL "
                  "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition "
                  "AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' ORDER BY 1, 2",
    "duckdb": "SELECT schema_name, table_name, false, estimated_size, NULL FROM duckdb_tables() WHERE database_name = current_database() AND NOT internal "
              "UNION ALL SELECT schema_name, view_name, true, NULL, NULL FROM duckdb_views() WHERE database_name = current_database() AND NOT internal ORDER BY 1, 2",
    "snowflake": "SELECT table_schema, table_name, table_type LIKE '%VIEW%', row_count, last_altered FROM information_schema.tables "
                 "WHERE table_schema <> 'INFORMATION_SCHEMA' ORDER BY 1, 2",
}


def quoted(kind, name):
    """A name as it has to be written in a query: only in quotes when the database would otherwise read another one."""
    import re
    plain = r"[A-Z_][A-Z0-9_$]*" if kind == "snowflake" else r"[a-z_][a-z0-9_]*"
    return name if re.fullmatch(plain, name) and name.lower() not in _RESERVED else '"' + name.replace('"', '""') + '"'


_RESERVED = set("""all analyse analyze and any array as asc between both by case cast check collate column constraint create cross current_date
current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign from full grant group having
ilike in initially inner intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on
only or order outer overlaps placing primary qualify references returning right rows sample select session_user similar some start symmetric table
then to trailing true union unique unpivot pivot user using values view when where window with""".split())


def _usable(name):
    return not set(name) & set("{}%:")  # these mean something else to a step's settings or to a database driver


def overview(kind, run):
    return [{"schema": r[0], "name": r[1], "view": bool(r[2]), "rows": None if r[3] is None else int(r[3]), "changed": r[4]}
            for r in run(_OVERVIEW[kind], {}) if _usable(r[0]) and _usable(r[1])]


def _family(data_type):
    t = data_type.lower()
    if t.startswith(("timestamp", "datetime")) or t == "date":
        return "time"
    if t.startswith(("int", "bigint", "smallint", "tinyint", "hugeint", "uint", "ubigint", "usmallint", "utinyint", "uhugeint", "number", "numeric", "decimal", "float", "double", "real")):
        return "number"
    if t.startswith(("varchar", "character", "text", "string", "char", "enum", "user-defined")):
        return "text"
    return "id" if t == "uuid" else "other"


def _days(run, table, column, newest):
    """The longest wait between two days with rows, over the 60 days before the newest one."""
    since = (newest.date() if isinstance(newest, dt.datetime) else newest) - dt.timedelta(days=60)
    rows = run(f"SELECT DISTINCT CAST({column} AS DATE) FROM {table} WHERE {column} >= CAST('{since.isoformat()}' AS DATE)", {})
    days = sorted(r[0] for r in rows if r[0])
    return {"days": len(days), "longest_wait": max(((b - a).days for a, b in zip(days, days[1:])), default=None)}


def _times(kind, run, table, columns):
    """How new the data is, by each column with a time in it."""
    now, out = dt.datetime.now(dt.timezone.utc), {}
    for c in columns:
        q = quoted(kind, c["name"])
        newest = run(f"SELECT MAX({q}) FROM {table}", {})[0][0]
        if newest is None:
            continue
        at = newest if isinstance(newest, dt.datetime) else dt.datetime.combine(newest, dt.time.min)
        at = at if at.tzinfo else at.replace(tzinfo=dt.timezone.utc)
        out[c["name"]] = {"newest": at.isoformat(), "hours_old": round((now - at).total_seconds() / 3600, 1), **_days(run, table, q, newest)}
    return out


def _time_order(name):
    """The columns that say when a row arrived come before the ones that say something about it, like a birthday."""
    n = name.lower()
    for i, words in enumerate((("updated", "modified", "changed", "loaded", "synced", "ingested", "inserted", "_fivetran", "_airbyte"), ("created", "added", "received", "occurred", "event", "logged"),
                               ("order", "placed", "purchase", "paid", "sent", "timestamp"), ("_at", "date", "time"))):
        if any(w in n for w in words):
            return i
    return 9


def profile(kind, run, schema, name, rows=None):
    """One table: its columns, how full and how varied each is, and when new rows come. Reads at most SAMPLE rows of it."""
    table = f"{quoted(kind, schema)}.{quoted(kind, name)}"
    found = run("SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = :s AND table_name = :t ORDER BY ordinal_position",
                {"s": schema, "t": name})
    columns = [{"name": c, "type": t, "family": _family(t)} for c, t in found if _usable(c)][:_WIDEST]
    if not columns:
        raise LookupError(f"{schema}.{name} has no columns this can look at")
    ask = ["COUNT(*)"]
    for c in columns:
        q = quoted(kind, c["name"])
        ask.append(f"COUNT({q})")
        if c["family"] in ("number", "text", "id"):
            ask.append(f"COUNT(DISTINCT {q})")
        if c["family"] == "number":
            ask.append(f"MIN({q})")
    names = ", ".join(quoted(kind, c["name"]) for c in columns)
    answer = iter(run(f"SELECT {', '.join(ask)} FROM (SELECT {names} FROM {table} LIMIT {SAMPLE}) AS looked_at", {})[0])
    seen = next(answer)
    for c in columns:
        c["filled"] = next(answer)
        if c["family"] in ("number", "text", "id"):
            c["different"] = next(answer)
        if c["family"] == "number":
            lowest = next(answer)
            c["lowest"] = None if lowest is None else float(lowest)
    for c in [c for c in columns if c["family"] == "text" and 1 < c["different"] <= 12 and seen >= 50][:6]:
        q = quoted(kind, c["name"])
        found = run(f"SELECT DISTINCT {q} FROM (SELECT {q} FROM {table} LIMIT {SAMPLE}) AS looked_at WHERE {q} IS NOT NULL", {})
        c["values"] = sorted(str(r[0]) for r in found)
    times = sorted((c for c in columns if c["family"] == "time" and c["filled"]), key=lambda c: _time_order(c["name"]))[:2]
    if seen < SAMPLE:
        rows = seen
    return {"schema": schema, "name": name, "table": table, "rows": rows, "looked_at": seen, "columns": columns, "times": _times(kind, run, table, times)}


def watch(kind, connect, what, inside):
    run = _runner(kind, connect)
    if what == "overview":
        return overview(kind, run)
    if what == "try":
        return [_answer(run, sql) for sql in inside]
    if what == "columns_of":  # names and types only: no data is read
        ask = "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = :s AND table_name = :t ORDER BY ordinal_position"
        return [{"schema": t["schema"], "name": t["name"], "columns": [{"name": c, "type": str(kind_of).lower()} for c, kind_of in run(ask, {"s": t["schema"], "t": t["name"]})]} for t in inside]
    out = []
    for t in inside:
        try:
            out.append(profile(kind, run, t["schema"], t["name"], t.get("rows")))
        except Exception as e:  # noqa: BLE001 -- one table nobody may read shouldn't hide the others
            out.append({"schema": t["schema"], "name": t["name"], "error": f"{type(e).__name__}: {str(e).strip().splitlines()[0][:300]}"})
            if kind == "postgresql":
                run = _runner(kind, connect)  # a failed query ends the transaction it was in
    return out


def _answer(run, sql):
    """The one number a query gives."""
    try:
        rows = run(sql, {})
        return {"found": rows[0][0] if rows else None}
    except Exception as e:  # noqa: BLE001 -- the database says what is wrong with it
        return {"error": str(getattr(e, "orig", None) or e).strip().splitlines()[0][:300]}


if __name__ == "__main__":
    try:
        asked = json.loads(sys.stdin.read())
        result = {"rows": (watch if asked["what"] in ("overview", "profile", "try", "columns_of") else look)(**asked)}
    except Exception as e:  # noqa: BLE001 -- the caller shows it
        result = {"error": f"{type(e).__name__}: {e}"}
    print(json.dumps(result, default=str))
