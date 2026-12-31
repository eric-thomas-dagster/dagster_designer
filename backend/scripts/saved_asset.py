"""What an asset's last run saved, read straight from its file: `python -m scripts.saved_asset FILE LIMIT AI`.
Runs in the project's Python, without loading the project."""

import json
import pickle
import sys

from scripts.preview_asset import _is_table, as_shown, as_table, polars_result_for_preview


def shown(path: str, limit: int, ai: bool) -> dict:
    with open(path, "rb") as f:
        value, rows, dtypes = polars_result_for_preview(pickle.load(f), limit)
    if value is None:
        return {"success": False}
    out = as_table(value, limit) if ai or _is_table(value) else as_shown(value, limit)
    if dtypes:
        out |= {"dtypes": dtypes, "row_count": rows, "shape": [rows, len(out["columns"])]}
    # `table`: a next step can take it as its input. A list of rows looks the same in the preview, and can't be taken.
    return {**out, "table": _is_table(value), "kind": type(value).__name__, "from_last_run": True}


if __name__ == "__main__":
    print(json.dumps(shown(sys.argv[1], int(sys.argv[2]), sys.argv[3] == "1"), default=str))
