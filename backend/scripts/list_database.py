"""List a database's tables, or one table's columns. Runs in the project's own Python, which has its database drivers.

Reads {"kind", "connect", "what", "inside"} as JSON on stdin (it holds a password, so never the command line) and prints
{"rows": [...]} or {"error": "..."} as the last line."""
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
        return lambda sql, args: con.cursor().execute(_percents(sql, args), args).fetchmany(LIMIT)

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


if __name__ == "__main__":
    try:
        result = {"rows": look(**json.loads(sys.stdin.read()))}
    except Exception as e:  # noqa: BLE001 -- the caller shows it
        result = {"error": f"{type(e).__name__}: {e}"}
    print(json.dumps(result, default=str))
