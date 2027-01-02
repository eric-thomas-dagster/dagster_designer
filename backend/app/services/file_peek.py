"""The first rows of a file somebody is about to add, and how it has to be read.

Excel saves "CSV" with semicolons in much of Europe and in the Windows alphabet unless told otherwise. The file step expects commas and
UTF-8, so such a file came in as one column, or failed on its first accent with "'utf-8' codec can't decode byte". """
import csv
import io
from pathlib import Path

START = 200_000  # enough for the first rows and a good guess, however large the file is
SEPARATORS = ",;\t|"


def _encoding(raw: bytes, whole: bool) -> str:
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    try:
        raw.decode("utf-8")
    except UnicodeDecodeError as e:
        # A letter cut in two at the end of what was read says nothing about the file.
        if whole or e.start < len(raw) - 3:
            return "cp1252"
    return "utf-8"


def _separator(text: str) -> str:
    """The one that splits every line into the same number of columns. A comma wins a tie: it is what people mean by CSV."""
    best, most = ",", 1
    for sep in SEPARATORS:
        rows = [r for r in csv.reader(io.StringIO(text), delimiter=sep) if r][:20]
        widths = {len(r) for r in rows}
        if rows and len(widths) == 1 and (n := widths.pop()) > most:
            best, most = sep, n
    return best


def read_as(path: Path) -> dict[str, str]:
    """The settings this text file needs beyond the usual comma and UTF-8; empty when it needs none."""
    with open(path, "rb") as f:
        raw = f.read(START)
    whole = len(raw) < START
    encoding = _encoding(raw, whole)
    lines = raw.decode(encoding, errors="replace").splitlines()
    text = "\n".join(lines if whole else lines[:-1])
    separator = _separator(text)
    return {**({"delimiter": separator} if separator != "," else {}), **({"encoding": encoding} if encoding != "utf-8" else {})}


def problem(path: Path) -> str | None:
    """Why there is nothing to show, in words."""
    if path.is_dir():
        return "This is a folder. Choose a file in it."
    if not path.exists():
        return "There is no file at this address on this computer."
    if path.stat().st_size == 0:
        return "This file is empty."
    return None
