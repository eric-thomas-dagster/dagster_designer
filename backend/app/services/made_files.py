"""The charts and files an agent made in a run (the library's report_tools_server, "Charts and files" in Designer). The library keeps a
list of them next to them, one folder for each run, and takes them away after a day."""
import base64
import json
import re
from pathlib import Path
from typing import Any

TOOL = "ReportToolsServerComponent"
PICTURES = ("image/png", "image/jpeg")
_MOST_PICTURES, _LARGEST = 6, 2_000_000


def in_folder(folder: Path) -> list[dict[str, Any]]:
    """What the list in this run's folder names. Nothing outside the folder."""
    root = folder.resolve()
    try:
        entries = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    out = []
    for e in entries if isinstance(entries, list) else []:
        path = Path(str(e.get("path") or "")).resolve()
        if path.is_file() and path.is_relative_to(root):
            out.append({"id": str(e.get("file_id")), "name": str(e.get("name") or path.name), "type": str(e.get("media_type") or ""), "path": path})
    return out


def of_run(project: Any, folder: Path, run_id: str) -> list[dict[str, Any]]:
    """What one real run on this computer made and that is still there."""
    if project.is_dagster_plus or not re.fullmatch(r"[0-9a-fA-F-]{8,64}", run_id):
        return []
    places = {str((c.attributes or {}).get("files_dir") or "") for c in project.components if str(c.component_type).rsplit(".", 1)[-1] == TOOL}
    return [f for at in sorted(places) if at and "{{" not in at for f in in_folder(Path(folder) / Path(at).expanduser() / run_id)]


def shown(files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{k: v for k, v in f.items() if k != "path"} for f in files]


class WithPictures:
    """An answer to an AI app with its charts, which the app can look at and show."""

    def __init__(self, answer: dict[str, Any], files: list[dict[str, Any]]):
        pictures = [f for f in files if f["type"] in PICTURES and f["path"].is_file() and f["path"].stat().st_size <= _LARGEST][:_MOST_PICTURES]
        self.pictures = [{"type": "image", "data": base64.b64encode(f["path"].read_bytes()).decode("ascii"), "mimeType": f["type"]} for f in pictures]
        self.answer = {**answer, "files": [{"name": f["name"], "saved_at": str(f["path"])} for f in files],
                       "about_files": "Made by the agent, and kept for a day. Tell the user about them, and where they are."
                                      + (" The charts come with this answer." if pictures else "")}


def with_files(answer: dict[str, Any], files: list[dict[str, Any]]) -> Any:
    return WithPictures(answer, files) if files else answer
