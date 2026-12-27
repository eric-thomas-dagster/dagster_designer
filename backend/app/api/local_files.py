"""Looking through this computer's folders, for "Browse…" when Designer runs in a browser. A web page can't open the system's
own file window and learn where the file is, but this server runs on the same computer and can list folders."""
import os
import string
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request

from .mcp_server import require_local

router = APIRouter(prefix="/local-files", tags=["local-files"])
MOST = 1000


def _places() -> list[dict[str, str]]:
    home = Path.home()
    out = [{"name": "Home", "path": str(home)}]
    for name in ("Desktop", "Documents", "Downloads", "Videos", "Movies", "Music", "Pictures"):
        for folder in (home / name, home / "OneDrive" / name):
            if folder.is_dir():
                out.append({"name": name, "path": str(folder)})
                break
    if sys.platform == "win32":
        out += [{"name": f"{d}:", "path": f"{d}:\\"} for d in string.ascii_uppercase if os.path.exists(f"{d}:\\")]
    else:
        out.append({"name": "Computer", "path": "/"})
    return out


def _hidden(entry: os.DirEntry) -> bool:
    if entry.name.startswith((".", "$")):
        return True
    try:
        return bool(getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0) & 0x6)  # hidden or system, on Windows
    except OSError:
        return True


def look(path: str | None) -> dict[str, Any]:
    """The folders and files in `path`. A file, or a folder that isn't there, gives the nearest folder above it."""
    here = Path(path.strip().strip('"')).expanduser() if path and path.strip() else Path.home()
    if not here.is_absolute() or str(here).startswith(("\\\\", "//")):
        here = Path.home()  # "s3://...", a pattern, or another computer (asking for one would send it this account's sign-in)
    while not here.is_dir() and here != here.parent:
        here = here.parent
    folders, files = [], []
    try:
        with os.scandir(here) as entries:
            for e in entries:
                if _hidden(e):
                    continue
                try:
                    if e.is_dir():
                        folders.append({"name": e.name, "path": str(here / e.name)})
                    else:
                        files.append({"name": e.name, "path": str(here / e.name), "size": e.stat().st_size})
                except OSError:
                    continue
    except PermissionError:
        raise HTTPException(status_code=403, detail="This computer doesn't let Designer look in that folder.")
    except OSError:
        raise HTTPException(status_code=404, detail="That folder can't be opened.")
    by_name = lambda x: x["name"].lower()  # noqa: E731
    return {
        "path": str(here), "parent": str(here.parent) if here.parent != here else None, "places": _places(),
        "folders": sorted(folders, key=by_name)[:MOST], "files": sorted(files, key=by_name)[:MOST],
        "more": len(folders) > MOST or len(files) > MOST,
    }


@router.get("")
def list_folder(request: Request, path: str | None = None) -> dict[str, Any]:
    require_local(request)
    return look(path)
