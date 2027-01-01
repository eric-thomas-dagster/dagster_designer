"""Preview warehouse_pipeline operations on their table, in the project's own Python, inside the warehouse.

Used by the Transform editor for a warehouse_pipeline's existing steps (and to preview a warehouse_pipeline asset's
output table). The ops are compiled by the library component's own `_compile_pipeline` -- the same CTE chain a run
executes -- with a LIMIT on top, so what you see is what a run writes. Nothing is created or changed in the warehouse.

Input (stdin, JSON): {url: "<SQLAlchemy URL>", dialect: "duckdb"|..., source: {upstream_table: ...}, operations: [...],
                      sample_limit: int, before: [steps it reads], step: its id, resource_key + project_dir: a connection of
                      the project in place of the url}
Output (stdout, last line, JSON): the shape preview_asset.py prints ({success, data, columns, dtypes, row_count, ...}),
plus `failed_step` (0-based) when an op is the one that fails.
"""
from __future__ import annotations

import datetime as _dt
import decimal
import json
import sys
import traceback


def _compiled(mod, source, ops, dialect, before=(), step="_default"):
    ctes, refs = mod._compile_pipeline([*before, {"id": step, "source": source, "operations": ops}], dialect)
    return mod._compile_select({"from": step}, refs, ctes, dialect)


def _through(key, project_dir, mod):
    """What runs SQL with one of the project's connections, the way a run does."""
    from types import SimpleNamespace

    import dagster as dg
    from scripts.preview_pipeline_ops import _connection_named

    built = dg.build_resources(_connection_named(key, project_dir))
    resources = built.__enter__()  # open until this program ends
    return mod._sql_engine(SimpleNamespace(resources=resources), key)


def _dtype(values):
    v = next((x for x in values if x is not None), None)
    if isinstance(v, bool):
        return "bool"
    if isinstance(v, int):
        return "int64"
    if isinstance(v, (float, decimal.Decimal)):
        return "float64"
    if isinstance(v, (_dt.datetime, _dt.date)):
        return "datetime64[ns]"
    return "object"


def _cell(v):
    if isinstance(v, (_dt.datetime, _dt.date, _dt.time)):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        return float(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        return bytes(v).hex()
    return v


def main() -> None:
    payload = json.loads(sys.stdin.read() or "{}")
    ops = list(payload.get("operations") or [])
    dialect = str(payload.get("dialect") or "").lower()
    source = payload.get("source") or {}
    sample_limit = int(payload.get("sample_limit") or 100)
    url, key = payload.get("url"), payload.get("resource_key")
    at = {"before": payload.get("before") or [], "step": payload.get("step") or "_default"}
    if not url and not key:
        print(json.dumps({"success": False, "error": "This warehouse pipeline's connection isn't set: set its "
                                                     "database_url_env_var in the project's .env."}))
        return
    try:
        import sqlalchemy
        from dagster_community_components.assets.transforms.warehouse_pipeline import component as mod
    except ModuleNotFoundError as e:
        print(json.dumps({"success": False, "error": f"Can't preview these steps: {e}. Run the asset once so its "
                                                     "packages get installed, then reopen the editor."}))
        return

    step = None
    try:
        # A preview only reads. DuckDB locks its file per process unless opened read-only, so two previews at once (or
        # a preview while another tool reads the file) would otherwise fail with "being used by another process".
        connect_args = {"read_only": True} if dialect == "duckdb" or str(url).startswith("duckdb:") else {}
        engine = _through(key, payload["project_dir"], mod) if key else sqlalchemy.create_engine(url, connect_args=connect_args)
    except Exception as e:  # noqa: BLE001
        if key:
            from scripts.preview_pipeline_ops import _why_not_read

            print(json.dumps({"success": False, "error": f"Couldn't read the data step {at['step']} starts from: {_why_not_read(e)}"}))
            return
        print(json.dumps({"success": False, "error": f"Couldn't connect to the warehouse: {e}"}))
        return
    try:
        try:
            with engine.connect() as conn:
                rows_sql = _compiled(mod, source, ops + [{"op": "limit", "n": sample_limit}], dialect, **at)
                result = conn.execute(sqlalchemy.text(rows_sql))
                columns = [str(c) for c in result.keys()]
                records = [dict(zip(columns, r)) for r in result.fetchall()]
                count_sql = _compiled(mod, source, ops + [{"op": "sql", "sql": "SELECT COUNT(*) AS n FROM <<self>>"}], dialect, **at)
                row_count = int(conn.execute(sqlalchemy.text(count_sql)).scalar() or 0)
        except Exception:
            # Find the first step that fails, so the editor can point at it. A fresh connection per probe: a failed
            # statement leaves the transaction aborted on most warehouses.
            for i in range(len(ops) + 1):  # none of them first: the data itself may be what can't be read
                try:
                    with engine.connect() as probe:
                        probe.execute(sqlalchemy.text(_compiled(mod, source, ops[:i] + [{"op": "limit", "n": 0}], dialect, **at))).fetchall()
                except Exception:  # noqa: BLE001
                    step = i - 1 if i else None
                    break
            raise
    except Exception as e:  # noqa: BLE001
        label = ops[step].get("op") if step is not None and isinstance(ops[step], dict) else None
        msg = str(e).strip().splitlines()[0] if str(e).strip() else type(e).__name__
        print(json.dumps({
            "success": False,
            "failed_step": step,
            "error": f"Step {step + 1} ({label}) failed: {msg}" if label else f"Couldn't read the data step {at['step']} starts from: {msg}" if key else f"Couldn't preview the table: {msg}",
            "traceback": traceback.format_exc()[-2000:],
        }, default=str))
        return
    finally:
        if hasattr(engine, "dispose"):
            engine.dispose()

    out = {
        "success": True,
        "columns": columns,
        "dtypes": {c: _dtype([r.get(c) for r in records]) for c in columns},
        "data": [{k: _cell(v) for k, v in r.items()} for r in records],
        "row_count": row_count,
        "column_count": len(columns),
        "shape": [row_count, len(columns)],
        "sample_limit": sample_limit if len(records) < row_count else None,
    }
    print(json.dumps(out, default=str))


if __name__ == "__main__":
    main()
