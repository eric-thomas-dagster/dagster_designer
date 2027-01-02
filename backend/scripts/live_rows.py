"""The first rows of one table, read straight from its database. Only ever a SELECT with a limit, and nothing is counted: that could be
slow, or cost money, on a big table.

Input (stdin, JSON): {url, table: "schema.table", limit}. Output (last line, JSON): the shape a preview has."""
import base64
import datetime
import decimal
import json
import sys


def cell(v):
    if isinstance(v, (datetime.datetime, datetime.date, datetime.time)):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        return float(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(v)).decode()
    return v if v is None or isinstance(v, (bool, int, float, str, list, dict)) else str(v)


def kind(values):
    v = next((x for x in values if x is not None), None)
    return "bool" if isinstance(v, bool) else "int64" if isinstance(v, int) else "float64" if isinstance(v, float) else "object"


def main():
    asked = json.loads(sys.stdin.read())
    try:
        import sqlalchemy as sa
        *schema, name = asked["table"].split(".")
        engine = sa.create_engine(asked["url"])
        with engine.connect() as conn:
            found = conn.execute(sa.select(sa.text("*")).select_from(sa.table(name, schema=".".join(schema) or None)).limit(int(asked["limit"])))
            columns = [str(c) for c in found.keys()]
            rows = [dict(zip(columns, map(cell, r))) for r in found.fetchall()]
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": str(getattr(e, "orig", None) or e)}))
        return
    print(json.dumps({"success": True, "data": rows, "columns": columns, "dtypes": {c: kind([r[c] for r in rows]) for c in columns}, "shape": [len(rows), len(columns)],
                      "row_count": len(rows), "column_count": len(columns), "sample_limit": int(asked["limit"])}, default=str))


main()
