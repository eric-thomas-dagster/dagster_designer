"""The first rows of a spreadsheet, as they look in it."""
import csv
import datetime as dt
import itertools
import zipfile
import zlib
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from xml.etree.ElementTree import ParseError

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
    except (InvalidFileException, zipfile.BadZipFile, KeyError, ValueError, TypeError, ParseError, EOFError, zlib.error) as e:
        raise ValueError("This file couldn't be read as a spreadsheet. It may be damaged, or protected with a password.") from e
    except PermissionError as e:
        raise ValueError("Another program has this file open. Close it there and try again.") from e


@contextmanager
def _readable():
    """Damage that only shows while reading the cells, in the same words as damage that shows at once."""
    try:
        yield
    except csv.Error as e:
        raise ValueError("This file couldn't be read as a table. A quotation mark may be missing somewhere in it.") from e
    except (ParseError, KeyError, EOFError, zlib.error, zipfile.BadZipFile) as e:
        raise ValueError("This file couldn't be read as a spreadsheet. It may be damaged.") from e


@_readable()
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


def _tab(name: str, rows) -> dict[str, Any]:
    """The column names, and which of them hold text in the first rows."""
    rows = iter(rows)
    named = [(i, _shown(v)) for i, v in enumerate(next(rows, ())) if v not in (None, "")][:COLUMNS * 5]
    text = set()
    for row in itertools.islice(rows, ROWS):
        text.update(i for i, _ in named if i < len(row) and isinstance(row[i], str) and not _number(row[i]))
    return {"name": name, "columns": [c for _, c in named], "text": [c for i, c in named if i in text]}


def _number(text: str) -> bool:
    try:
        float(text or 0)
        return True
    except ValueError:
        return False


@_readable()
def tabs(path: Path) -> list[dict[str, Any]]:
    """Each tab with its column names: the first row, as the steps read it. A CSV file is one tab without a name."""
    if path.suffix.lower() in (".csv", ".tsv"):
        with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
            return [_tab("", csv.reader(f, delimiter="\t" if path.suffix.lower() == ".tsv" else ","))]
    book = _open(path)
    try:
        found = []
        for page in book.worksheets:
            page.reset_dimensions()
            found.append(_tab(page.title, page.iter_rows(max_row=ROWS + 1, values_only=True)))
        return found
    finally:
        book.close()
