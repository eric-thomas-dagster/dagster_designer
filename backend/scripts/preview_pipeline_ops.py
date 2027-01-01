"""Apply pandas_pipeline / polars_pipeline operations to a preview sample, in the project's own Python.

Used by the Transform editor to preview a pipeline component's existing steps. The ops run through the library
component's own `_apply_op`, so what you see is what a run does -- including ops the editor has no form for.

Two inputs:
  * one upstream asset: the backend previews it (scripts/preview_asset.py) and pipes the rows here with the ops:
    {engine, rows, columns, dtypes, operations, sample_limit}
  * one step of a pipeline: {engine, operations, sample_limit, project_dir,
                             pipeline: {steps: [{id, source, operations}], target: int, run: [int, ...],
                                        upstreams: {asset_key: {rows, columns, dtypes}}, source_row_cap: int}}
    The steps in `run` (earlier steps the target reads) run in full first, then the target step's source is loaded
    and `operations` (the target's ops, or the first few of them) applied. Sources load through the library's own
    readers: `file`/`url` (`_read_file_source`), `inline`, `ref` (an earlier step), `upstream` (the rows
    the backend sent), `sql`/`jdbc` (the first rows of the query, through the project's own connection; nothing is committed). Expressions in a step (`@{env('FOLDER')}/orders.csv`, a parameter's default) get their value the way
    a run gives it, and an earlier `call_python` step whose rows are read is called. Each loaded source is cut to `source_row_cap` rows so a big file still previews quickly.
Output (stdout, last line, JSON): the same shape preview_asset.py prints ({success, data, columns, dtypes, ...}), plus
`failed_step` (0-based, in `operations`) when one of the target's ops raises.
"""
from __future__ import annotations

import json
import os
import sys
import traceback


class EarlierStepFailed(Exception):
    pass


def _frame(payload):
    import pandas as pd

    columns = payload.get("columns") or []
    df = pd.DataFrame.from_records(payload.get("rows") or [], columns=columns or None)
    # The upstream preview sends datetimes as strings; give them back their type so date ops behave as in a run.
    for col, dtype in (payload.get("dtypes") or {}).items():
        if col in df.columns and str(dtype).startswith("datetime"):
            try:
                df[col] = pd.to_datetime(df[col])
            except Exception:
                pass
    return df


def _pandas_out(df, sample_limit):
    import pandas as pd

    display = df.head(sample_limit).copy()
    for col in display.columns:
        if pd.api.types.is_datetime64_any_dtype(display[col]):
            display[col] = display[col].astype(str)
    display = display.astype(object).where(display.notna(), None)
    return {
        "columns": [str(c) for c in df.columns],
        "dtypes": {str(c): str(t) for c, t in df.dtypes.items()},
        "data": display.to_dict("records"),
        "row_count": len(df),
    }


def _polars_out(df, sample_limit):
    display = df.head(sample_limit)
    rows = []
    for r in display.to_dicts():
        rows.append({k: (v.isoformat() if hasattr(v, "isoformat") else v) for k, v in r.items()})
    return {
        "columns": list(df.columns),
        "dtypes": {c: str(t) for c, t in zip(df.columns, df.dtypes)},
        "data": rows,
        "row_count": df.height,
    }


def _filler(lib, spec):
    """(source, op): the same step with its `@{...}` expressions filled in by the library. Older libraries have none."""
    if not hasattr(lib, "_resolve_source"):
        return (lambda src: src), (lambda op: {k: v for k, v in op.items() if k != "label"})
    params = {n: (d or {}).get("default") if isinstance(d, dict) else d for n, d in (spec.get("parameters") or {}).items()}
    variables = {n: (d or {}).get("default") if isinstance(d, dict) else d for n, d in (spec.get("variables") or {}).items()}
    run, scope = lib.Run("preview", params, variables, None, None, "preview"), lib.Scope()
    sql_fields, literal = getattr(lib, "_SQL_OP_FIELDS", {}), getattr(lib, "_LITERAL_OP_FIELDS", ())

    def fill_op(op):
        in_sql = sql_fields.get(str(op.get("op", "")).lower(), ())
        return {k: v if k in literal else lib._resolve_sql(v, run, scope) if k in in_sql else lib._resolve(v, run, scope)
                for k, v in op.items() if k != "label"}

    return (lambda src: lib._resolve_source(src, run, scope)), fill_op


def _connection_named(key, project_dir):
    """The project's resources with `key` in them, set up as a run does. Only the component that makes it is loaded: the whole
    project, which can take long, is next when that doesn't work (a resource written in Python, an older Dagster)."""
    import glob
    import importlib
    from pathlib import Path

    import dagster as dg
    import yaml

    for path in glob.glob(os.path.join(project_dir, "src", "*", "defs", "**", "defs.yaml"), recursive=True):
        try:
            with open(path, encoding="utf-8") as f:
                found = yaml.safe_load(f)
            attrs = found.get("attributes") if isinstance(found, dict) else None
            if not isinstance(attrs, dict) or attrs.get("resource_key") != key or "Resource" not in str(found.get("type")):
                continue
            made = dg.ComponentTree.for_project(Path(project_dir)).build_defs(Path(path).parent).resources or {}
            if key in made:
                return {key: made[key]}
        except Exception:  # noqa: BLE001
            break
    for package in glob.glob(os.path.join(project_dir, "src", "*", "definitions.py")):
        defs = importlib.import_module(f"{os.path.basename(os.path.dirname(package))}.definitions").defs
        made = (defs if isinstance(defs, dg.Definitions) else defs()).resources or {}
        if key in made:
            return {key: made[key]}
    raise ValueError(f"this project has no connection named {key!r}")


def _why_not_read(error):
    """What went wrong with a connection, without the stack traces and links that come with it."""
    import re

    text = str(error)
    unset = re.search(r"environment variable \"([^\"]+)\" which is not set|env var '([^']+)' is unset or empty", text)
    if unset:
        return f"{unset[1] or unset[2]} has no value yet. Fill it in on the Connections page, then open these steps again."
    return re.split(r"\n\[SQL:|\n\(Background|\n\nStack Trace", text)[0].strip()


def _first_rows(engine, lib, src, project_dir, cap):
    """The first rows of a database source, through the library's own connection code. Reads only: nothing is committed."""
    from types import SimpleNamespace

    import dagster as dg

    connect = getattr(lib, "_sql_source_connection", None)
    if connect is None:
        raise ValueError("this needs a newer version of the component library")
    query = (src.get("query") or f"SELECT * FROM {src['table']}").strip().rstrip(";")
    key = src.get("resource_key")
    with dg.build_resources(_connection_named(key, project_dir) if key else {}) as resources:
        with connect(src, SimpleNamespace(resources=resources), "The step's") as conn:
            if hasattr(conn, "execute") and hasattr(conn, "register"):  # DuckDB
                df = conn.execute(f"SELECT * FROM ({query}\n) LIMIT {int(cap)}")
                return df.pl().lazy() if engine == "polars" else df.df()
            if hasattr(conn, "execution_options") and hasattr(conn, "connect"):  # don't fetch a whole table to show its start
                conn = conn.execution_options(stream_results=True)
            if engine == "polars":
                import polars as pl

                parts = pl.read_database(query, conn, iter_batches=True, batch_size=cap)
                first = next(iter(parts), None)
                return (pl.read_database(query, conn) if first is None else first).lazy()
            import pandas as pd

            parts = pd.read_sql_query(query, conn, chunksize=cap)
            try:
                return next(parts)
            finally:
                parts.close()


def _call_python(step, outputs, fill, project_dir):
    """An earlier call_python step whose rows a later one reads, as the library calls it."""
    import importlib

    for folder in (project_dir, os.path.join(project_dir or "", "src")):
        if folder and folder not in sys.path:
            sys.path.insert(0, folder)
    step = fill({k: v for k, v in step.items() if k != "op"})
    ref = str(step["function"])
    module, _, name = ref.partition(":") if ":" in ref else ref.rpartition(".")
    rows = {k: outputs[v] for k, v in (step.get("inputs") or {}).items()}
    first = [outputs[step["input"]]] if step.get("input") else []
    if step.get("pass_context"):
        raise ValueError("it uses the run's context, which a preview doesn't have")
    made = getattr(importlib.import_module(module), name)(*first, *(step.get("args") or []), **{**(step.get("kwargs") or {}), **rows})
    if type(made).__name__ not in ("DataFrame", "LazyFrame"):
        raise ValueError("it doesn't return rows")
    return made


def _run_pipeline(engine, payload, sample_limit):
    """The target step's output (pandas DataFrame or polars DataFrame), running the earlier steps it needs first.
    Raises EarlierStepFailed for an error before the target's own ops; _StepError for one of them."""
    spec = payload["pipeline"]
    steps = spec.get("steps") or []
    target = int(spec.get("target") or 0)
    cap = int(spec.get("source_row_cap") or 5000)
    upstreams = spec.get("upstreams") or {}
    if payload.get("project_dir"):
        os.chdir(payload["project_dir"])  # relative file paths resolve the way a run in the project resolves them

    if engine == "polars":
        import polars as pl
        from dagster_community_components.assets.transforms.polars_pipeline import component as lib

        def load(src):
            kind = src.get("kind", "upstream")
            if kind in ("upstream", "upstream_asset"):
                return pl.from_pandas(_frame(upstreams.get(src.get("upstream_asset_key")) or {})).lazy()
            if kind in ("file", "url"):
                return lib._read_file_source(pl, src, None, {}).head(cap).collect().lazy()
            if kind == "inline":
                return lib._read_inline_source(pl, src).head(cap)
            if kind in ("sql", "jdbc"):
                return _first_rows(engine, lib, src, payload.get("project_dir") or os.getcwd(), cap)
            raise ValueError(f"a {kind} source can't be previewed")

        def apply(frame, op, outputs):
            out = lib._apply_op(pl, frame, op, outputs)
            if isinstance(out, dict):
                raise ValueError("A `route` op splits the data into lanes; the preview can't show lanes.")
            return out.collect().lazy()  # collect per op so an error names the step that raised
    else:
        from dagster_community_components.assets.transforms.pandas_pipeline import component as lib

        def load(src):
            kind = src.get("kind", "upstream")
            if kind in ("upstream", "upstream_asset"):
                return _frame(upstreams.get(src.get("upstream_asset_key")) or {})
            if kind in ("file", "url"):
                return lib._read_file_source(src, None, {}).head(cap)
            if kind == "inline":
                return lib._read_inline_source(src).head(cap)
            if kind in ("sql", "jdbc"):
                return _first_rows(engine, lib, src, payload.get("project_dir") or os.getcwd(), cap)
            raise ValueError(f"a {kind} source can't be previewed")

        def apply(frame, op, outputs):
            return lib._apply_op(frame, op, outputs)

    outputs = {}
    fill_source, fill_op = _filler(lib, spec)

    def called(step):
        as_pandas = {k: f.collect().to_pandas() if engine == "polars" else f for k, f in outputs.items()}
        made = _call_python(step, as_pandas, fill_op, payload.get("project_dir"))
        if engine != "polars":
            return made.to_pandas() if hasattr(made, "to_pandas") else made
        return made.lazy() if hasattr(made, "lazy") else pl.from_pandas(made).lazy()

    def source_of(step):
        src = fill_source(step.get("source") or {})
        if src.get("kind") == "ref":
            ref = src.get("ref") or ""
            if ref not in outputs:
                raise ValueError(f"it reads step {ref!r}, which hasn't run")
            return outputs[ref]
        return load(src)

    for i in spec.get("run") or []:
        step = steps[i]
        sid = step.get("id") or step.get("name") or f"step_{i + 1}"
        try:
            if step.get("op") == "call_python":
                outputs[sid] = called(step)
                continue
            frame = source_of(step)
            for op in step.get("operations") or []:
                frame = apply(frame, fill_op(op), outputs)
        except ModuleNotFoundError:
            raise
        except Exception as e:  # noqa: BLE001
            raise EarlierStepFailed(f"Step {sid}, which this step reads, failed: {_why_not_read(e)}") from e
        outputs[sid] = frame

    step = steps[target]
    sid = step.get("id") or step.get("name") or f"step_{target + 1}"
    try:
        frame = source_of(step)
    except ModuleNotFoundError:
        raise
    except Exception as e:  # noqa: BLE001
        raise EarlierStepFailed(f"Couldn't read the data step {sid} starts from: {_why_not_read(e)}") from e
    ops = payload.get("operations") or []
    for n, op in enumerate(ops):
        try:
            frame = apply(frame, fill_op(op), outputs)
        except Exception as e:  # noqa: BLE001
            raise _StepError(n, e) from e
    return frame.collect() if engine == "polars" else frame


class _StepError(Exception):
    def __init__(self, step, error):
        super().__init__(str(error))
        self.step = step
        self.error = error


def main() -> None:
    payload = json.loads(sys.stdin.read() or "{}")
    engine = payload.get("engine") or "pandas"
    ops = payload.get("operations") or []
    sample_limit = int(payload.get("sample_limit") or 100)
    df = _frame(payload) if not payload.get("pipeline") else None

    step = -1
    try:
        if payload.get("pipeline"):
            try:
                result = _run_pipeline(engine, payload, sample_limit)
            except _StepError as e:
                step = e.step
                raise e.error
            out = _polars_out(result, sample_limit) if engine == "polars" else _pandas_out(result, sample_limit)
        elif engine == "polars":
            import polars as pl
            from dagster_community_components.assets.transforms.polars_pipeline.component import _apply_op

            lf = pl.from_pandas(df).lazy()
            for step, op in enumerate(ops):
                lf = _apply_op(pl, lf, op, {})
                if isinstance(lf, dict):
                    raise ValueError("A `route` op splits the data into lanes; the preview can't show lanes.")
                # Collect per op so an error names the step that raised, not the last one.
                lf = lf.collect().lazy()
            out = _polars_out(lf.collect(), sample_limit)
        else:
            from dagster_community_components.assets.transforms.pandas_pipeline.component import _apply_op

            for step, op in enumerate(ops):
                df = _apply_op(df, op, {})
            out = _pandas_out(df, sample_limit)
    except ModuleNotFoundError as e:
        print(json.dumps({"success": False, "error": f"Can't preview these steps: {e}. Run the asset once so its "
                                                     "packages get installed, then reopen the editor."}))
        return
    except EarlierStepFailed as e:
        print(json.dumps({"success": False, "failed_step": None, "error": str(e),
                          "traceback": traceback.format_exc()[-2000:]}, default=str))
        return
    except Exception as e:  # noqa: BLE001
        label = ops[step].get("op") if 0 <= step < len(ops) and isinstance(ops[step], dict) else "?"
        print(json.dumps({
            "success": False,
            "failed_step": step if step >= 0 else None,
            "error": f"Step {step + 1} ({label}) failed: {e}",
            "traceback": traceback.format_exc()[-2000:],
        }, default=str))
        return

    out.update({
        "success": True,
        "column_count": len(out["columns"]),
        "shape": [out["row_count"], len(out["columns"])],
        "sample_limit": sample_limit if len(out["data"]) < out["row_count"] else None,
    })
    print(json.dumps(out, default=str))


if __name__ == "__main__":
    main()
