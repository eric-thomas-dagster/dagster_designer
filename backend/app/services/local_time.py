"""The time zone of the computer Designer runs on, by the name schedules use (America/New_York)."""
import ctypes
import os
import re
import sys
from pathlib import Path


def _windows() -> str | None:
    # Windows has its own names ("Eastern Standard Time"); the ICU library it ships with knows the usual ones.
    try:
        icu = ctypes.WinDLL("icu.dll")
        name, status = ctypes.create_unicode_buffer(128), ctypes.c_int(0)
        icu.ucal_getDefaultTimeZone(name, 128, ctypes.byref(status))
        return name.value if status.value <= 0 else None
    except (OSError, AttributeError):
        return None


def _unix() -> str | None:
    try:
        return str(Path("/etc/localtime").resolve()).partition("zoneinfo/")[2] or None
    except OSError:
        return None


def time_zone() -> str | None:
    """None when it can't be told."""
    found = (os.environ.get("TZ") or "").lstrip(":") or (_windows() if sys.platform == "win32" else _unix())
    return found if found and re.fullmatch(r"UTC|[A-Za-z_]+(/[A-Za-z0-9_+\-]+){1,2}", found) else None
