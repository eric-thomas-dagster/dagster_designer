"""Apply pandas_pipeline / polars_pipeline operations to a preview sample, in the project's own Python.

Used by the Transform editor to preview a pipeline component's existing steps: the backend first previews the
upstream asset (scripts/preview_asset.py), then pipes those rows here with the ops. The ops run through the library
component's own `_apply_op`, so what you see is what a run does -- including ops the editor has no form for.

Input (stdin, JSON): {engine: "pandas"|"polars", rows: [...], columns: [...], dtypes: {...}, operations: [...],
                      sample_limit: int}
Output (stdout, last line, JSON): the same shape preview_asset.py prints ({success, data, columns, dtypes, ...}), plus
`failed_step` (0-based) when an op raises.
"""
from __future__ import annotations

import json
import sys
import traceback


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


def main() -> None:
    payload = json.loads(sys.stdin.read() or "{}")
    engine = payload.get("engine") or "pandas"
    ops = payload.get("operations") or []
    sample_limit = int(payload.get("sample_limit") or 100)
    df = _frame(payload)

    step = -1
    try:
        if engine == "polars":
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
