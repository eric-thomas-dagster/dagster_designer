"""dbt models made with steps (filter, add up, rename...) instead of typed SQL. The steps become plain dbt SQL, one named part for each, that
reads the model they start from with `ref()`. They are also kept in the model's own dbt `meta`, so they can be opened again. A model whose SQL
somebody changed by hand since then opens as SQL: its steps no longer say what it does."""

import hashlib
import json
import re
from typing import Any

MADE = ("model", "seed", "snapshot")
_EXCLUDE = {"duckdb": "exclude", "snowflake": "exclude", "bigquery": "except", "databricks": "except"}
_NO_NULLS_ORDER = ("mssql", "mysql")
_RANDOM = {"bigquery": "rand()", "databricks": "rand()", "mysql": "rand()", "mssql": "newid()"}
_AGGS = {"sum": "sum({})", "mean": "avg({})", "avg": "avg({})", "min": "min({})", "max": "max({})", "count": "count({})", "nunique": "count(distinct {})",
         "median": "median({})"}
_HEAD = re.compile(r"\A\s*(\{\{\s*config\(.*?\)\s*\}\})", re.S)
_TAIL = re.compile(r"\{\{\s*config\(\s*meta\s*=\s*(\{.*\})\s*\)\s*\}\}\s*\Z", re.S)


class StepsError(ValueError):
    """Said to the user as it is."""


# --- what the steps start from ------------------------------------------------------------------------------------------------------------

def start_of(manifest: dict, uid: str) -> tuple[str, str]:
    """(what dbt calls it in SQL, its name) for a model, seed, snapshot or source."""
    def said(*names: str) -> str:
        return ", ".join(f"'{n}'" for n in names)

    source = (manifest.get("sources") or {}).get(uid)
    if source:
        return f"{{{{ source({said(source['source_name'], source['name'])}) }}}}", source["name"]
    node = (manifest.get("nodes") or {}).get(uid) or (manifest.get("borrowed") or {}).get(uid)
    if not node or node.get("resource_type") not in MADE:
        raise StepsError("The model these steps start from isn't in this dbt project any more.")
    own = (manifest.get("metadata") or {}).get("project_name")
    names = [node["name"]] if not own or node.get("package_name") == own else [node["package_name"], node["name"]]
    version = f", v={node['version']!r}" if node.get("version") else ""
    return f"{{{{ ref({said(*names)}{version}) }}}}", node["name"]


# --- steps to SQL -------------------------------------------------------------------------------------------------------------------------

def _q(name: Any, dialect: str) -> str:
    a, b = {"mssql": "[]", "mysql": "``", "bigquery": "``", "databricks": "``"}.get(dialect, '""')
    return f"{a}{str(name).replace(b, b * 2)}{b}"


def _text(value: Any) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def _order(op: dict, dialect: str) -> str:
    by = op["by"] if isinstance(op["by"], list) else [op["by"]]
    down, last = ([v] * len(by) if not isinstance(v, list) else v for v in (op.get("descending", False), op.get("nulls_last", False)))
    parts = []
    for c, d, end in zip(by, down, last):
        col, way = _q(c, dialect), "desc" if d else "asc"
        if dialect in _NO_NULLS_ORDER:
            parts += [f"case when {col} is null then {int(end)} else {int(not end)} end", f"{col} {way}"]
        else:
            parts.append(f"{col} {way} nulls {'last' if end else 'first'}")
    return ", ".join(parts)


def _over(op: dict, group: list, order: list, dialect: str, up: list[bool]) -> str:
    part = f"partition by {', '.join(_q(c, dialect) for c in group)} " if group else ""
    return f"over ({part}order by {', '.join(_q(c, dialect) + (' asc' if a else ' desc') for c, a in zip(order, up))})"


def _without(names: list[str], prev: str, dialect: str, columns: list[str] | None) -> str | None:
    """`select` of everything but some columns, when this warehouse or what is known about the columns allows it."""
    if dialect in _EXCLUDE:
        return f"select * {_EXCLUDE[dialect]} ({', '.join(_q(n, dialect) for n in names)}) from {prev}"
    return f"select {', '.join(_q(c, dialect) for c in columns if c not in names)} from {prev}" if columns else None


def _one(op: dict, prev: str, dialect: str, columns: list[str] | None) -> tuple[str, list[str] | None]:
    """(the SQL of one step, the columns it gives when they are known)."""
    kind = str(op.get("op") or "").lower()

    def cols(names: list) -> str:
        return ", ".join(_q(c, dialect) for c in names)

    if kind == "sql":
        return str(op["sql"]).replace("<<self>>", prev).strip().rstrip(";"), None
    if kind == "filter":
        return f"select * from {prev}\n    where {op['predicate']}", columns
    if kind == "distinct" or kind == "dedup" and not op.get("subset"):
        return f"select distinct * from {prev}", columns
    if kind == "select":
        return f"select {cols(op['columns'])} from {prev}", list(op["columns"])
    if kind == "drop":
        sql = _without(op["columns"], prev, dialect, columns)
        if sql:
            return sql, [c for c in columns if c not in op["columns"]] if columns else None
    if kind == "with_columns":
        new = {str(c): f"({e}) as {_q(c, dialect)}" for c, e in op["expressions"].items()}
        if columns is None or not set(new) & set(columns):
            return f"select *,\n        {(',' + chr(10) + '        ').join(new.values())}\n    from {prev}", columns and [*columns, *new]
        every = [new.pop(c) if c in new else _q(c, dialect) for c in columns]
        return f"select {', '.join([*every, *new.values()])} from {prev}", [*columns, *new]
    if kind == "group_by":
        made = {}
        for out, spec in op["aggregations"].items():
            col, agg = (spec["col"], spec["agg"]) if isinstance(spec, dict) else (out, spec)
            if str(agg).lower() not in _AGGS:
                raise StepsError(f"dbt can't add up with “{agg}” here.")
            made[out] = f"{_AGGS[str(agg).lower()].format(_q(col, dialect))} as {_q(out, dialect)}"
        by = cols(op["group_by"])
        return f"select {', '.join([by, *made.values()])}\n    from {prev}\n    group by {by}", [*op["group_by"], *made]
    if kind == "sort":
        return f"select * from {prev}\n    order by {_order(op, dialect)}", columns
    if kind == "limit":
        n = int(op["n"])
        return (f"select top ({n}) * from {prev}" if dialect == "mssql" else f"select * from {prev}\n    limit {n}"), columns
    if kind == "sample":
        by = f"\n    order by {_RANDOM.get(dialect, 'random()')}" if op.get("random", True) else ""
        if op.get("n") is not None:
            n = int(op["n"])
            return (f"select top ({n}) * from {prev}{by}" if dialect == "mssql" else f"select * from {prev}{by}\n    limit {n}"), columns
        rand = _RANDOM.get(dialect, "random()") if op.get("random", True) else "0"
        inner = f"(select *, row_number() over (order by _key) as _row, count(*) over () as _all from (select *, {rand} as _key from {prev}) as s) as t"
        tidy = _without(["_key", "_row", "_all"], inner, dialect, columns)
        if tidy:
            return f"{tidy}\n    where _row <= _all * {float(op['fraction'])!r}", columns
    if kind == "top_n_per_group":
        inner = f"(select *, row_number() {_over(op, op['group_by'], [op['sort_by']], dialect, [bool(op.get('ascending'))])} as _row from {prev}) as t"
        return f"{_without(['_row'], inner, dialect, columns) or f'select * from {inner}'}\n    where _row <= {int(op['n'])}", columns
    if kind == "rank":
        order = op["order_by"] if isinstance(op["order_by"], list) else [op["order_by"]]
        up = op.get("ascending", True)
        name = op.get("output_column") or op.get("method") or "rank"
        fn = {"row_number": "row_number()", "dense_rank": "dense_rank()"}.get(str(op.get("method")), "rank()")
        over = _over(op, op.get("group_by") or [], order, dialect, up if isinstance(up, list) else [up] * len(order))
        return f"select *, {fn} {over} as {_q(name, dialect)}\n    from {prev}", columns and [*columns, name]
    if kind == "unpivot":
        var, val = op.get("var_column") or "variable", op.get("value_column") or "value"
        ids = op["id_columns"]
        each = [f"select {cols(ids)}, {_text(c)} as {_q(var, dialect)}, {_q(c, dialect)} as {_q(val, dialect)} from {prev}" for c in op["value_columns"]]
        return "\n    union all\n    ".join(each), [*ids, var, val]
    raise StepsError(f"The step “{kind.replace('_', ' ')}” can't be written as dbt SQL for this warehouse yet.")


_WORDS = {"sql": "change", "with_columns": "add_columns", "group_by": "add_up", "select": "choose_columns", "drop": "remove_columns", "distinct": "no_repeats",
          "limit": "first_rows", "top_n_per_group": "top_of_each", "unpivot": "columns_to_rows"}


def _plain(sql: str) -> str:
    """A `{{` somebody typed in a step is text for the warehouse, not an instruction for dbt."""
    return re.sub(r"\{[{%#]", lambda m: "{{ '" + m[0] + "' }}", sql)


def sql_of(start: str, name: str, operations: list[dict], dialect: str, columns: list[str] | None = None, counted: bool = False) -> str:
    """The dbt SQL of some steps. `start`: what dbt calls the model they start from, `name`: its name. `columns`: the ones it has, when known.
    `counted`: with the number of all rows next to each, for a preview."""
    first = re.sub(r"\W", "_", name).lower()
    if re.fullmatch(r"(?i)step_\d.*|result|\d.*|select|from|order|group|table|user|end|values?|rows?", first):
        first = f"from_{first}"
    parts, prev = [(first, f"select * from {start}")], first
    for i, op in enumerate(operations, 1):
        try:
            body, columns = _one(op, prev, dialect, columns)
        except (KeyError, TypeError, AttributeError):
            raise StepsError(f"Step {i} ({str(op.get('op')).replace('_', ' ')}) isn't filled in.") from None
        prev = f"step_{i}_{_WORDS.get(op['op'], op['op'])}"
        parts.append((prev, _plain(body)))
    ctes = ",\n\n".join(f"{n} as (\n\n    {body}\n\n)" for n, body in parts)
    if not counted:
        return f"with {ctes}\n\nselect * from {prev}"
    last = operations[-1] if operations else {}  # counting can lose the order the last step gave
    return f"with {ctes}\n\nselect *, count(*) over () as rows_in_all from {prev}" + (f" order by {_order(last, dialect)}" if last.get("op") == "sort" else "")


# --- the model's file ---------------------------------------------------------------------------------------------------------------------

def _seal(sql: str) -> str:
    return hashlib.sha256(re.sub(r"\s+", " ", sql).strip().encode()).hexdigest()[:12]


def _jinja(value: Any) -> str:
    """A value as dbt reads it in `config(...)`."""
    if isinstance(value, dict):
        return "{" + ", ".join(f"{_jinja(str(k))}: {_jinja(v)}" for k, v in value.items()) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(map(_jinja, value)) + "]"
    if value is None or isinstance(value, bool):
        return {None: "none", True: "true", False: "false"}[value]
    return json.dumps(value, ensure_ascii=False)


def file_text(sql: str, start_uid: str, operations: list[dict], *, built_as: str = "view", was: str | None = None) -> str:
    """The whole .sql file. `was`: what it replaces; its own settings at the top stay as they are."""
    head = _HEAD.match(was or "") if was and not _TAIL.fullmatch(was.strip()) else None
    top = head[1] if head else f"{{{{ config(materialized='{built_as}') }}}}"
    kept = _jinja({"steps": {"start": start_uid, "operations": operations, "sql": _seal(sql)}})
    return f"{top}\n\n{sql.strip()}\n\n{{{{ config(meta={kept}) }}}}\n"


def steps_in(meta: Any) -> dict | None:
    """The steps dbt read from a model: {start, operations, sql}."""
    steps = (meta or {}).get("steps") if isinstance(meta, dict) else None
    return steps if isinstance(steps, dict) and isinstance(steps.get("operations"), list) and steps.get("start") else None


def by_hand(text: str, steps: dict) -> bool:
    """Whether somebody changed the SQL since the steps were saved. The settings at the top don't count."""
    tail = _TAIL.search(text)
    body = text[:tail.start()] if tail else text
    head = _HEAD.match(body)
    return _seal(body[head.end():] if head else body) != steps.get("sql")
