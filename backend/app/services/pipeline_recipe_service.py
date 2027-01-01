"""Recipes are pipeline operations: the Transform editor reads and writes the `operations:` list of a
pandas_pipeline / polars_pipeline / warehouse_pipeline component from Eric's component library.

The editor used to save a Designer-only DataFrameTransformerComponent (~33 flat fields applied in a fixed order) that
could never be reopened. A recipe is now the same thing the AI planners and the starter projects already produce: an
ordered list of ops such as `{op: filter, predicate: ...}` or `{op: sort, by: [...]}`. This module only knows the
YAML shapes; the endpoints live in api/assets.py and the preview runs in scripts/preview_pipeline_ops.py.

The editor edits one step's ops at a time. A pipeline is a list of steps (the flat shape is one step), each with a
`source` and `operations`, run in order the way the library runs them:
  * flat:  `upstream_asset_key: x` or `source: {...}` + `operations: [...]`
  * steps: `steps: [{id, source, operations}, ...]`; a step's source can be another asset (`kind: upstream`), a file
    or URL (`kind: file|url`), rows in the YAML (`kind: inline`) or an earlier step (`kind: ref`). A step can also be
    `{name, op, ...}` (write, call_python, until, ...): those have no operations, so the editor only names them.
A step can be edited when the preview can build its input: every source it depends on (itself, the steps it refers
to, and the steps its join/union ops pull in) is one of those kinds, or a query on a database (`sql`, `jdbc`), which is read
through the project's own connection. A source that needs a key (`encrypted_file`) can't be previewed, nor can SQL that does
more than read, so steps that depend on those are reported with the reason.

warehouse_pipeline (SQL ops run in the warehouse) reads a table instead of an asset, so its upstream is
`source: {upstream_table: t}` / `{kind: table, table: t}` (flat, or the one step of a one-sink steps/sinks shape), and
the asset it waits on is its single `deps` entry. Its ops are the SQL vocabulary (filter, select, group_by, sort,
dedup, top_n, rank, sql, ...); see services/warehouse_recipe_service.py for where its table and connection come from.
It opens as a single step. One with several steps, or one that starts from a query, opens step by step like the others.
"""
from __future__ import annotations

import copy
import json
import re

import yaml
from pathlib import Path
from typing import Any

PANDAS_PIPELINE_TYPE = "dagster_community_components.PandasPipelineComponent"
POLARS_PIPELINE_TYPE = "dagster_community_components.PolarsPipelineComponent"
WAREHOUSE_PIPELINE_TYPE = "dagster_community_components.WarehousePipelineComponent"

# Class name (the last segment of `type:`) -> engine. Matches package-mode and vendored types alike
# (`<module>.components.polars_pipeline.PolarsPipelineComponent`).
_ENGINES = {"PandasPipelineComponent": "pandas", "PolarsPipelineComponent": "polars",
            "WarehousePipelineComponent": "warehouse"}

# Source kinds the preview can load, per engine (the library's own readers do the loading).
_PREVIEWABLE_SOURCES = {
    "pandas": {"upstream", "upstream_asset", "file", "url", "inline", "ref", "sql", "jdbc"},
    "polars": {"upstream", "upstream_asset", "file", "url", "inline", "ref", "sql", "jdbc"},
}
# Ops that read another step's output name it as `{ref: <step id>}` in one of these fields (join/lookup: right,
# union: other). A `sql` op can query any earlier step by name, so it depends on all of them.
_STEP_REF_FIELDS = ("right", "other")


def step_id(step: dict, index: int) -> str:
    return str(step.get("id") or step.get("name") or f"step_{index + 1}")


def _is_data_step(step: dict) -> bool:
    return str(step.get("op") or "data").lower() == "data"


def engine_for_type(component_type: str | None) -> str | None:
    """'pandas' / 'polars' / 'warehouse' for a pipeline component type, else None."""
    if not component_type:
        return None
    return _ENGINES.get(str(component_type).rsplit(".", 1)[-1])


def find_defs_yaml(project_dir: Path, component_id: str) -> Path | None:
    for pattern in (f"src/*/defs/{component_id}/defs.yaml", f"*/defs/{component_id}/defs.yaml"):
        for p in project_dir.glob(pattern):
            return p
    return None


def _upstream_of(source: Any) -> str | None:
    if isinstance(source, dict) and source.get("kind", "upstream") in ("upstream", "upstream_asset"):
        key = source.get("upstream_asset_key")
        return key if isinstance(key, str) and key else None
    return None


def _table_of(source: Any) -> str | None:
    """A warehouse_pipeline source's table: {upstream_table: t} or {kind: table, table: t}. None for kind sql/ref."""
    if not isinstance(source, dict):
        return None
    if "kind" not in source and source.get("upstream_table"):
        return str(source["upstream_table"])
    if source.get("kind", "table") == "table":
        t = source.get("table") or source.get("upstream_table")
        return str(t) if t else None
    return None


def _by_steps(attrs: dict) -> bool:
    """Whether a warehouse_pipeline is more than one chain of ops on one table: several steps, or one that starts from SQL."""
    steps = pipeline_steps(attrs)[1]
    return len(steps) > 1 or bool(steps and isinstance(steps[0].get("source"), dict) and steps[0]["source"].get("kind") == "sql")


def describe_warehouse_steps(attrs: dict, steps: list[dict]) -> list[dict]:
    """describe_steps for SQL that stays in the warehouse: each step is a table, a query, or an earlier step."""
    ids = [step_id(s, i) for i, s in enumerate(steps)]
    why: dict[str, str | None] = {}
    out = []
    for i, step in enumerate(steps):
        sid, source = ids[i], step.get("source") if isinstance(step.get("source"), dict) else {}
        kind = str(source.get("kind") or "table")
        sql, table = str(source.get("sql") or ""), _table_of(source)
        own = None if _is_data_step(step) else _why_no_operations(step, sid)
        if own:
            kind = str(step["op"]).lower()
            reason = own
        elif kind not in ("table", "sql", "ref") or (kind == "table" and not table):
            reason = f"Step {sid} doesn't say which table or query it reads. Edit it in its settings or YAML."
        elif kind == "sql" and not _READS.match(sql):
            reason = f"Step {sid} starts from SQL that does more than read rows, so the editor doesn't run it for a preview. Edit it in its settings or YAML."
        elif any("@{" in t or t.startswith("@") for t in (sql, table or "")):
            reason = f"The query of step {sid} is filled in while it runs, which a preview doesn't have. Edit it in its settings or YAML."
        else:
            reason = next((why[r] if r in why else f"Step {sid} reads step {r}, which doesn't come before it."
                           for r in sorted(step_refs(step, ids[:i])) if why.get(r, "") is not None), None)
        why[sid] = reason
        out.append({
            "index": i, "id": sid, "source_kind": kind,
            "source_label": f"a {kind} step" if own else f"table {table}" if kind == "table" else f"step {source.get('ref') or '?'}" if kind == "ref" else "a database query",
            "upstream_asset_key": None, "connection": attrs.get("resource_key"), "op_count": len(step.get("operations") or []),
            "editable": reason is None, "reason": reason,
        })
    return out


def _read_warehouse(attrs: dict, out: dict) -> dict:
    out.update(dialect=(str(attrs.get("dialect")).lower() if attrs.get("dialect") else None),
               database_url_env_var=attrs.get("database_url_env_var"), upstream_table=None)
    steps = attrs.get("steps")
    if steps:
        sinks = attrs.get("sinks") or []
        if not isinstance(steps, list) or len(steps) != 1 or not isinstance(steps[0], dict) or len(sinks) > 1:
            out["reason"] = ("This warehouse pipeline has several steps or outputs; the editor opens pipelines with one "
                             "chain of steps on one table. Edit it in its settings or YAML.")
            return out
        source, ops, shape = steps[0].get("source"), steps[0].get("operations"), "steps"
    else:
        source, ops, shape = attrs.get("source"), attrs.get("operations"), "flat"
    table = _table_of(source)
    deps = attrs.get("deps") or []
    if isinstance(deps, str):
        deps = [d.strip() for d in deps.split(",") if d.strip()]
    out.update(shape=shape, operations=list(ops or []), upstream_table=table,
               upstream_asset_key=deps[0] if len(deps) == 1 else None)
    if not table:
        out["reason"] = ("This warehouse pipeline starts from inline SQL rather than a table, so there's no table to "
                         "open the editor on. Edit its steps in its settings or YAML.")
        return out
    # One step, so the step-aware callers (picker, write_recipe) treat it like any other pipeline.
    label = f"table {table}"
    out.update(editable=True, step_index=0, source_kind="table", source_label=label, steps=[{
        "index": 0, "id": (steps[0].get("id") if steps else None) or "_default", "source_kind": "table",
        "source_label": label, "upstream_asset_key": out["upstream_asset_key"], "op_count": len(ops or []),
        "editable": True, "reason": None,
    }])
    return out


def pipeline_steps(attrs: dict) -> tuple[str, list[dict]]:
    """('flat' | 'steps', steps) the way the library normalizes them: the flat shape is one step with id `_default`.
    Steps are returned as written (copies of the dicts are not made), each with at least `source` and `operations`."""
    steps = attrs.get("steps")
    if steps:
        return "steps", [s if isinstance(s, dict) else {} for s in (steps if isinstance(steps, list) else [])]
    upstream = attrs.get("upstream_asset_key")
    if isinstance(upstream, list):
        upstream = upstream[0] if len(upstream) == 1 else None
    if upstream:
        source: Any = {"kind": "upstream", "upstream_asset_key": upstream}
    else:
        source = attrs.get("source") or {}
    return "flat", [{"id": "_default", "source": source, "operations": attrs.get("operations") or []}]


def step_refs(step: dict, earlier_ids: list[str]) -> set[str]:
    """Ids of earlier steps this step reads: its `kind: ref` source plus any join/union/lookup op naming a step
    (a `sql` op: every earlier step its text names), and what a write or call_python step takes in. `<step>.<lane>` refs (route lanes) count as `<step>`."""
    refs: set[str] = set()
    src = step.get("source") or {}
    if isinstance(src, dict) and src.get("kind") == "ref" and src.get("ref"):
        refs.add(str(src["ref"]).split(".", 1)[0])
    takes = step.get("inputs")
    for name in [step.get("input"), *(takes.values() if isinstance(takes, dict) else [])]:
        if isinstance(name, str) and name:
            refs.add(name.split(".", 1)[0])
    for op in step.get("operations") or []:
        if not isinstance(op, dict):
            continue
        if str(op.get("op", "")).lower() == "sql":
            text = str(op.get("sql") or op.get("query") or "")
            refs.update(i for i in earlier_ids if re.search(rf"(?<!\w){re.escape(i)}(?!\w)", text, re.IGNORECASE))
        for field in _STEP_REF_FIELDS:
            spec = op.get(field)
            name = spec.get("ref") if isinstance(spec, dict) else None
            if isinstance(name, str) and name:
                refs.add(name.split(".", 1)[0])
    return refs


def steps_needed(steps: list[dict], index: int) -> list[int]:
    """Indexes of the earlier steps that step `index` depends on, directly or through other steps, in run order."""
    ids = [step_id(s, i) for i, s in enumerate(steps)]
    needed: set[int] = set()
    todo = [index]
    while todo:
        i = todo.pop()
        for ref in step_refs(steps[i], ids[:i]):
            j = ids.index(ref) if ref in ids[:i] else None
            if j is not None and j not in needed:
                needed.add(j)
                todo.append(j)
    return sorted(needed)


def _source_label(source: Any) -> str:
    if not isinstance(source, dict):
        return "no source"
    kind = source.get("kind", "upstream")
    if kind in ("upstream", "upstream_asset"):
        return f"asset {source.get('upstream_asset_key') or '?'}"
    if kind == "ref":
        return f"step {source.get('ref') or '?'}"
    if kind == "file":
        return f"file {Path(str(source.get('path') or '?')).name}"
    if kind == "url":
        url = str(source.get("url") or "?")
        return f"URL {url.rstrip('/').rsplit('/', 1)[-1] or url}"
    if kind == "inline":
        return "rows typed in here"
    if kind in ("sql", "jdbc"):
        return f"table {source['table']}" if source.get("table") and not source.get("query") else "a database query"
    return f"{kind} source"


# A query that only reads: SELECT, or WITH ... SELECT, after any comments.
_READS = re.compile(r"(?:\s|--[^\n]*(?:\n|$)|/\*.*?\*/|\()*(?:select|with)\b", re.IGNORECASE | re.DOTALL)


def _why_no_query(source: dict, sid: str) -> str | None:
    """Why a preview can't run this database source, or None. It must not change anything in the person's database."""
    if not (source.get("resource_key") or source.get("url_env_var")):
        return f"Step {sid} reads a database but names no connection."
    query = source.get("query")
    if not query:
        return None if source.get("table") else f"Step {sid} reads a database but names no table or query."
    if not _READS.match(str(query)):
        return f"Step {sid} starts from SQL that does more than read rows, so the editor doesn't run it for a preview. Edit it in its settings or YAML."
    if re.search(r"@\{?[^'\"]*\bactivity\(", str(query)):
        return f"The query of step {sid} uses a result of an earlier step, which a preview doesn't have. Edit it in its settings or YAML."
    return None


def _why_no_operations(step: dict, sid: str) -> str:
    op = str(step.get("op")).lower()
    if op == "write":
        return f"Step {sid} saves rows to a file or table, so it has no operations. Change where it saves in the component's settings."
    if op == "call_python":
        return f"Step {sid} runs the Python function {step.get('function') or '?'}. Change it in that file."
    return f"Step {sid} is a {op} step, which has no operations to edit here. Change it in the component's settings or YAML."


def describe_steps(engine: str, steps: list[dict]) -> list[dict]:
    """One entry per step for the editor's step picker: id, what it reads, op count, whether it can be edited."""
    ids = [step_id(s, i) for i, s in enumerate(steps)]
    out: list[dict] = []
    ok_so_far: dict[str, bool] = {}
    why_so_far: dict[str, str] = {}
    for i, step in enumerate(steps):
        sid = ids[i]
        source = step.get("source") or {}
        kind = source.get("kind", "upstream") if isinstance(source, dict) else None
        reason = None
        own = None  # why this step itself has nothing to edit, though a later one can read its rows
        if not _is_data_step(step):
            kind, own = str(step["op"]).lower(), _why_no_operations(step, sid)
        if own and kind != "call_python":
            reason = own  # Python is run for a preview when a later step reads its rows; another step may save, send or loop
        elif own is None and kind not in _PREVIEWABLE_SOURCES[engine]:
            reason = (f"Step {sid} reads a {kind or 'missing'} source, which needs a connection or a key the editor "
                      "can't use for a preview. Edit it in its settings or YAML.")
        elif own is None and kind in ("upstream", "upstream_asset") and not _upstream_of(source):
            reason = f"Step {sid} reads an upstream asset but doesn't name it."
        elif own is None and kind in ("sql", "jdbc") and _why_no_query(source, sid):
            reason = _why_no_query(source, sid)
        else:
            for ref in sorted(step_refs(step, ids[:i])):
                if ref not in ok_so_far:
                    reason = f"Step {sid} reads step {ref}, which doesn't come before it."
                    break
                if not ok_so_far[ref]:
                    reason = why_so_far[ref]
                    break
        ok_so_far[sid] = reason is None
        if reason:
            why_so_far[sid] = reason
        reason = own or reason
        out.append({
            "index": i,
            "id": sid,
            "source_kind": kind,
            "source_label": _source_label(source) if own is None else f"a {kind} step",
            "upstream_asset_key": _upstream_of(source) if own is None else None,
            "connection": source.get("resource_key") if own is None and isinstance(source, dict) else None,
            "op_count": len(step.get("operations") or []),
            "editable": reason is None,
            "reason": reason,
        })
    return out


def read_recipe(parsed: dict, step: int | None = None) -> dict:
    """What the editor needs to open a pipeline component: engine, its steps, and the ops of one step.

    `step` picks the step (0-based); by default the last step that can be edited. Returns {engine, shape, steps,
    step_index, step_id, source_kind, source_label, upstream_asset_key, operations, editable, reason}. `editable` is
    True when at least one step can be edited (the "Edit steps" button shows); the chosen step's own state is in
    `steps[step_index]`. `operations` is always the list as written (unknown ops included), so nothing is lost on a
    round trip."""
    component_type = parsed.get("type")
    engine = engine_for_type(component_type)
    attrs = parsed.get("attributes") or {}
    out: dict = {
        "component_type": component_type,
        "engine": engine,
        "asset_name": attrs.get("asset_name") if isinstance(attrs, dict) else None,
        "upstream_asset_key": None,
        "operations": [],
        "shape": None,
        "steps": [],
        "step_index": None,
        "step_id": None,
        "source_kind": None,
        "source_label": None,
        "editable": False,
        "reason": None,
    }
    if engine is None:
        out["reason"] = "Only pandas_pipeline, polars_pipeline and warehouse_pipeline components have editable steps."
        return out
    if not isinstance(attrs, dict):
        out["reason"] = "This component has no attributes."
        return out
    if engine == "warehouse" and not _by_steps(attrs):
        return _read_warehouse(attrs, out)

    shape, steps = pipeline_steps(attrs)
    if not steps:
        out["reason"] = "This pipeline has no steps."
        return out
    described = describe_warehouse_steps(attrs, steps) if engine == "warehouse" else describe_steps(engine, steps)
    if engine == "warehouse":
        out["dialect"] = str(attrs.get("dialect") or "").lower() or None
    out.update(shape=shape, steps=described)
    editable = [d for d in described if d["editable"]]
    if not editable:
        out["reason"] = described[-1]["reason"] or next(d["reason"] for d in described if d["reason"])
        return out
    if step is None:
        chosen = editable[-1]
    elif 0 <= step < len(described):
        chosen = described[step]
    else:
        raise ValueError(f"This pipeline has {len(described)} step(s); there's no step {step + 1}.")
    out.update(
        editable=True,
        step_index=chosen["index"],
        step_id=chosen["id"] if shape == "steps" else None,
        source_kind=chosen["source_kind"],
        source_label=chosen["source_label"],
        upstream_asset_key=chosen["upstream_asset_key"],
        operations=list(steps[chosen["index"]].get("operations") or []),
        reason=chosen["reason"],
    )
    return out


def write_recipe(parsed: dict, operations: list[dict], step: int | None = None) -> dict:
    """A copy of `parsed` with one step's ops replaced (by default the step read_recipe opens). Everything else is
    kept as is."""
    info = read_recipe(parsed, step)
    if not info["editable"] or not info["steps"][info["step_index"]]["editable"]:
        raise ValueError(info["reason"] or "This component's steps can't be edited here.")
    new = copy.deepcopy(parsed)
    attrs = new["attributes"]
    if info["shape"] == "steps":
        attrs["steps"][info["step_index"]]["operations"] = list(operations)
    else:
        attrs["operations"] = list(operations)
    return new


def _last_line(node) -> int:
    """The last line a YAML node's own text is on. The end of a block is where the next thing starts, past any comments."""
    if isinstance(node, yaml.CollectionNode) and not node.flow_style and node.value:
        last = node.value[-1]
        return _last_line(last[1] if isinstance(last, tuple) else last)
    return node.end_mark.line if node.end_mark.column else max(node.end_mark.line - 1, node.start_mark.line)


def _child(node, key):
    """The key and value nodes of `key` in a mapping node."""
    return next(((k, v) for k, v in node.value if k.value == key), (None, None)) if isinstance(node, yaml.MappingNode) else (None, None)


class _Readable(yaml.SafeDumper):
    """Text of several lines as a block, so a table typed into a step stays a table."""


_Readable.add_representer(str, lambda d, v: d.represent_scalar(
    "tag:yaml.org,2002:str", v, style="|" if "\n" in v and not any(line != line.rstrip() for line in v.split("\n")) else None))


def _dump(value) -> str:
    return yaml.dump(value, Dumper=_Readable, sort_keys=False, allow_unicode=True, width=120)


def recipe_text(original: str, operations: list[dict], step: int | None = None) -> str:
    """The component's defs.yaml with one step's ops replaced, and everything else as it was written: the comments, the
    layout, and the text of every op that didn't change."""
    parsed = yaml.safe_load(original) or {}
    updated = write_recipe(parsed, operations, step)
    try:
        text = _replace_ops(original, operations, read_recipe(parsed, step))
        if text is not None and yaml.safe_load(text) == updated:
            return text
    except (yaml.YAMLError, IndexError, AttributeError, TypeError):
        pass
    return _dump(updated)


def _renamed(holder: dict, connection: str) -> None:
    """`resource_key` in the place of whatever named the connection."""
    names = ("resource_key", "url_env_var", "database_url_env_var", "database_url")
    kept, put = [], False
    for k, v in holder.items():
        if k not in names:
            kept.append((k, v))
        elif not put:
            kept.append(("resource_key", connection))
            put = True
    holder.clear()
    holder.update(kept)


def use_connection(parsed: dict, connection: str, step: int, dialect: str | None = None) -> dict:
    """A copy of `parsed` in which one step reads its rows through another of the project's connections. All steps of a
    warehouse_pipeline share one; `dialect` is the SQL the new one speaks, when that is known."""
    new = copy.deepcopy(parsed)
    attrs = new.get("attributes") or {}
    if engine_for_type(new.get("type")) == "warehouse":
        if not any(attrs.get(k) for k in ("resource_key", "database_url_env_var", "database_url")):
            attrs["resource_key"] = connection
        _renamed(attrs, connection)
        if dialect:
            attrs["dialect"] = dialect
        return new
    shape, steps = pipeline_steps(attrs)
    source = (steps[step].get("source") if 0 <= step < len(steps) else None) if shape == "steps" else attrs.get("source")
    if not isinstance(source, dict) or not (source.get("resource_key") or source.get("url_env_var")):
        raise ValueError("This step doesn't read through a connection.")
    if "resource_key" in source:
        source["resource_key"] = connection
        source.pop("url_env_var", None)
    else:  # in the same place
        kept = [("resource_key", connection) if k == "url_env_var" else (k, v) for k, v in source.items()]
        source.clear()
        source.update(kept)
    return new


def connection_text(original: str, connection: str, step: int, dialect: str | None = None) -> str:
    """The component's defs.yaml with only that name changed (and the dialect of a warehouse_pipeline)."""
    old = yaml.safe_load(original) or {}
    updated = use_connection(old, connection, step, dialect)
    try:
        if engine_for_type(old.get("type")) == "warehouse":
            attrs, text = _child(yaml.compose(original, Loader=yaml.SafeLoader), "attributes")[1], original
            edits = [(k.start_mark.index, v.end_mark.index, f"resource_key: {json.dumps(connection) if not connection.isidentifier() else connection}")
                     for k, v in attrs.value if k.value in ("resource_key", "database_url_env_var", "database_url")][:1]
            edits += [(k.start_mark.index, v.end_mark.index, f"dialect: {dialect}") for k, v in attrs.value if k.value == "dialect" and dialect]
            for start, end, put in sorted(edits, reverse=True):
                text = text[:start] + put + text[end:]
            return text if yaml.safe_load(text) == updated else _dump(updated)
        holder = _child(yaml.compose(original, Loader=yaml.SafeLoader), "attributes")[1]
        steps = _child(holder, "steps")[1]
        source = _child(steps.value[step] if steps else holder, "source")[1]
        key, value = _child(source, "resource_key")
        start = value.start_mark if key else (found := _child(source, "url_env_var"))[0].start_mark
        end = (value if key else found[1]).end_mark
        name = json.dumps(connection) if not re.fullmatch(r"[A-Za-z_]\w*", connection) or connection.lower() in ("yes", "no", "on", "off", "true", "false", "null", "y", "n") else connection
        text = original[:start.index] + ("" if key else "resource_key: ") + name + original[end.index:]
        if yaml.safe_load(text) == updated:
            return text
    except (yaml.YAMLError, IndexError, AttributeError, TypeError):
        pass
    return _dump(updated)


def _replace_ops(original: str, operations: list[dict], info: dict) -> str | None:
    holder = _child(yaml.compose(original, Loader=yaml.SafeLoader), "attributes")[1]
    if info["shape"] == "steps":
        holder = _child(holder, "steps")[1].value[info["step_index"]]
    key, seq = _child(holder, "operations")
    if seq is None or not isinstance(seq, yaml.SequenceNode):
        return None
    lines = original.splitlines(keepends=True)
    if lines and not lines[-1].endswith("\n"):
        lines[-1] += "\n"
    first, last = key.end_mark.line, _last_line(seq)
    before = lines[first][:key.end_mark.column]
    if not operations:
        return "".join([*lines[:first], f"{before}: []\n", *lines[last + 1:]])
    kept: list[tuple[dict, str]] = []
    if seq.value and not seq.flow_style:
        indent, start = seq.start_mark.column, seq.start_mark.line
        head = lines[first:start]  # "operations:" and what is written under it
        old = yaml.safe_load(yaml.serialize(seq))
        for op, node in zip(old, seq.value):
            kept.append((op, "".join(lines[start:_last_line(node) + 1])))
            start = _last_line(node) + 1
    else:
        indent, head = key.start_mark.column + 2, [f"{before}:\n"]
    body = []
    for op in operations:
        same = next((k for k in kept if k[0] == op), None)
        if same:
            kept.remove(same)
            body.append(same[1])
        else:
            body.append("".join(" " * indent + line if line.strip() else line for line in _dump([op]).splitlines(keepends=True)))
    return "".join([*lines[:first], *head, *body, *lines[last + 1:]])


def _cols(value) -> list[str]:
    if isinstance(value, dict):
        return [str(k) for k in value]
    if isinstance(value, (list, tuple)):
        return [str(c) if not isinstance(c, dict) else str(c.get("name") or c.get("column") or "") for c in value]
    return [str(value)] if value else []


def _names(cols: list[str]) -> str:
    cols = [c for c in cols if c]
    if not cols:
        return "columns"
    return ", ".join(cols[:3]) + (f" and {len(cols) - 3} more" if len(cols) > 3 else "")


def describe_recipe(upstream_asset_key: str, operations: list[dict]) -> str:
    """A plain-English description of a saved recipe ("From sales_raw: removes duplicate rows; changes region."),
    so a new asset doesn't carry the component's generic, technical default description."""
    phrases: list[str] = []
    for op in operations or []:
        if not isinstance(op, dict):
            continue
        kind = str(op.get("op") or op.get("type") or "")
        cols = _cols(op.get("columns") or op.get("column") or op.get("subset"))
        if kind in ("unique", "dedupe", "drop_duplicates"):
            phrase = "removes duplicate rows"
        elif kind == "filter":
            phrase = "keeps only matching rows"
        elif kind == "with_columns":
            phrase = f"changes {_names(_cols(op.get('python_expressions') or op.get('expressions') or op.get('columns')))}"
        elif kind == "select":
            phrase = f"keeps {_names(cols)}"
        elif kind == "drop":
            phrase = f"removes {_names(cols)}"
        elif kind == "rename":
            phrase = f"renames {_names(_cols(op.get('mapping') or op.get('columns')))}"
        elif kind == "sort":
            phrase = f"sorts by {_names(_cols(op.get('by') or op.get('columns')))}"
        elif kind == "group_by":
            phrase = f"summarizes by {_names(_cols(op.get('by') or op.get('keys')))}"
        elif kind == "text_case":
            phrase = f"fixes the capitalization of {_names(cols)}"
        elif kind == "fill_null":
            phrase = f"fills blanks in {_names(cols)}" if cols else "fills blanks"
        elif kind == "drop_nulls":
            phrase = "removes rows with blanks"
        elif kind in ("head", "limit"):
            phrase = f"keeps the first {op.get('n', '')} rows".replace("first  rows", "first rows")
        elif kind == "sample":
            phrase = "takes a random sample"
        elif kind == "join":
            phrase = f"joins {op.get('right') or op.get('right_asset_key') or 'another table'}"
        elif kind:
            phrase = kind.replace("_", " ")
        else:
            continue
        if not phrases or phrases[-1] != phrase:
            phrases.append(phrase)
    if not phrases:
        return f"Built from {upstream_asset_key}."
    text = f"From {upstream_asset_key}: {'; '.join(phrases)}."
    return text if len(text) <= 240 else text[:237].rstrip("; ,") + "..."


def new_polars_pipeline_attributes(asset_name: str, upstream_asset_key: str, operations: list[dict],
                                   group_name: str | None = None) -> dict:
    """Attributes for a recipe saved as a new asset: flat shape, one upstream, the ops in order."""
    attrs: dict = {"asset_name": asset_name, "upstream_asset_key": upstream_asset_key, "operations": list(operations),
                   "description": describe_recipe(upstream_asset_key, operations)}
    if group_name:
        attrs["group_name"] = group_name
    attrs["include_preview_metadata"] = True
    attrs["kinds"] = ["polars"]
    return attrs


def new_warehouse_pipeline_attributes(asset_name: str, upstream_asset_key: str, upstream_table: str, dialect: str,
                                      operations: list[dict], connection: dict, output_table: str,
                                      group_name: str | None = None) -> dict:
    """Attributes for a recipe on a warehouse upstream saved as a new asset: flat shape, the upstream's table as the
    source, the upstream asset as the one dep (so lineage and run order hold), the result written next to it."""
    attrs: dict = {"asset_name": asset_name, "dialect": dialect, **connection,
                   "source": {"upstream_table": upstream_table}, "operations": list(operations),
                   "output_table": output_table, "mode": "replace", "deps": [upstream_asset_key],
                   "description": describe_recipe(upstream_asset_key, operations)}
    if group_name:
        attrs["group_name"] = group_name
    attrs["include_preview_metadata"] = True
    attrs["kinds"] = [dialect, "sql"]
    return attrs
