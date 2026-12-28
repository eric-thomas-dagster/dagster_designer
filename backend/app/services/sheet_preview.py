"""The first rows of a spreadsheet, as they look in it."""
import datetime as dt
import zipfile
from pathlib import Path
from typing import Any

ROWS, COLUMNS, CHARS = 200, 60, 500


def _shown(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, dt.datetime):
        return value.strftime("%Y-%m-%d") if value.time() == dt.time() else value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e15:
        return str(int(value))
    return str(value)[:CHARS]


def _open(path: Path):
    if path.suffix.lower() not in (".xlsx", ".xlsm"):
        raise ValueError("This kind of file can't be shown here.")
    from openpyxl import load_workbook
    from openpyxl.utils.exceptions import InvalidFileException
    try:
        return load_workbook(path, read_only=True, data_only=True)  # what the formulas came to
    except (InvalidFileException, zipfile.BadZipFile, KeyError, ValueError) as e:
        raise ValueError("This file couldn't be read as a spreadsheet. It may be damaged, or protected with a password.") from e
    except PermissionError as e:
        raise ValueError("Another program has this file open. Close it there and try again.") from e


def preview(path: Path, sheet: str | None = None) -> dict[str, Any]:
    """{sheets, sheet, rows, total_rows, more_columns}. ValueError says why it can't be shown."""
    book = _open(path)
    try:
        names = [w.title for w in book.worksheets]
        if not names:
            raise ValueError("This file has no sheets with cells.")
        name = sheet if sheet in names else names[0]
        page = book[name]
        page.reset_dimensions()  # what a file says about its own size is often wrong
        rows, total, wide = [], 0, 0
        for row in page.iter_rows(values_only=True):
            total += 1
            if len(rows) < ROWS:
                used = next((i for i in range(len(row), 0, -1) if row[i - 1] is not None), 0)
                wide = max(wide, used)
                rows.append([_shown(v) for v in row[:min(used, COLUMNS)]])
            elif total >= 100_000:
                break  # enough to know it's long
        while len(rows) == total and rows and not any(rows[-1]):
            rows.pop()
            total -= 1
        return {"sheets": names, "sheet": name, "rows": [r + [""] * (min(wide, COLUMNS) - len(r)) for r in rows], "total_rows": total, "more_columns": max(0, wide - COLUMNS)}
    finally:
        book.close()


def tabs(path: Path) -> list[dict[str, Any]]:
    """Each tab with its column names: the first row, as the steps read it. A CSV file is one tab without a name."""
    if path.suffix.lower() in (".csv", ".tsv"):
        import csv
        with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
            first = next(csv.reader(f, delimiter="\t" if path.suffix.lower() == ".tsv" else ","), [])
        return [{"name": "", "columns": [c for c in first if c][:COLUMNS * 5]}]
    book = _open(path)
    try:
        found = []
        for page in book.worksheets:
            page.reset_dimensions()
            first = next(page.iter_rows(max_row=1, values_only=True), ())
            found.append({"name": page.title, "columns": [_shown(v) for v in first if v is not None][:COLUMNS * 5]})
        return found
    finally:
        book.close()
