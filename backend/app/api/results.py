""""See the result": what a pipeline produced, in plain terms.

After a run, people who aren't data engineers want to see what they made: the
first rows, how many rows there are, and -- when the pipeline writes a file --
where that file is, with a way to open it. Table rows for assets that don't
write a file still come from the existing `/assets/{id}/{key}/preview`
endpoint; this module adds what that one can't tell you:

* the files an asset writes, read from its component's own config
  (`sinks: [{kind: csv, path: ...}]` on pandas/polars pipelines, `file_path`
  on the dataframe_to_csv / parquet / excel / json writers), and
* the rows and row count read straight from that written file, so the view
  shows what actually landed on disk rather than re-running the asset.

Opening a file goes through the desktop shell first (frontend); `open` here is
the fallback, and only ever opens a path that is one of the asset's declared
outputs, never an arbitrary path from the request.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import pickle
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

import yaml
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from ..core.console_isolation import isolated_console_kwargs
from ..core.uv_binary import project_subprocess_env
from ..services import step_settings
from ..services.project_service import project_service
from .assets import remember_schema

router = APIRouter(prefix="/results", tags=["results"])

# Sink kinds that write a file (`table` writes to a database, not a file).
_FILE_SINK_KINDS = {"csv", "parquet", "ndjson", "json", "jsonl", "excel", "xlsx", "avro", "encrypted_file", "file"}
# Writer components whose `file_path` attribute is the file they write (rather than read).
_WRITER_TYPE_HINTS = ("dataframeto", "dataframe_to", "tocsv", "toparquet", "toexcel", "tojson", "toavro", "sink", "writer", "export")
_READABLE = {".csv", ".tsv", ".txt", ".parquet", ".json", ".ndjson", ".jsonl", ".xlsx", ".xls"}
_SKIP_DIRS = {".venv", "venv", "node_modules", ".git", "__pycache__", ".local_defs_state"}


class OutputFile(BaseModel):
    path: str
    kind: str
    exists: bool
    size_bytes: int | None = None
    modified_at: str | None = None


class ResultTable(BaseModel):
    columns: list[str]
    rows: list[dict[str, Any]]
    row_count: int | None = None
    source_path: str
    error: str | None = None


class LastRun(BaseModel):
    ts: str
    status: str
    rows: int | None = None
    duration_ms: int | None = None
    metadata: list[dict[str, Any]] = []
    # The step's settings have been changed since. None when that isn't known (a schedule ran it, or an older Designer did).
    settings_changed: bool | None = None


class AssetResultResponse(BaseModel):
    asset_key: str
    files: list[OutputFile]
    # Rows read from the first readable output file; null when the asset writes no
    # file (the frontend then falls back to the regular preview endpoint).
    table: ResultTable | None = None
    # This asset's latest run through Designer (from the project's run history): when, whether it worked, and the
    # metadata it reported. For a step that makes no table -- sends a message, calls an API, returns nothing --
    # this is the whole result.
    last_run: LastRun | None = None
    # It made a website: the address of its first page here, below this API.
    site: str | None = None
    # What an AI step wrote, in full. (Its run records only the first 2,000 characters.)
    text: str | None = None


class _PlainOnly(pickle.Unpickler):
    """Reads text, numbers, lists and dicts. Anything else could run code, so it's refused."""

    def find_class(self, module: str, name: str):
        raise pickle.UnpicklingError(f"{module}.{name} is not plain data")


def saved_text(project_dir: Path, asset_key: str) -> str | None:
    """The text an AI step saved the last time it ran, or None when what it saved isn't text."""
    storage = (project_dir / ".designer_dagster_home" / "storage").resolve()
    p = (storage / asset_key).resolve()
    if storage not in p.parents:
        return None
    try:
        if p.is_dir():  # one file for each partition: the newest
            p = max((f for f in p.iterdir() if f.is_file()), key=lambda f: f.stat().st_mtime, default=p)
        if not p.is_file() or p.stat().st_size > 5_000_000:
            return None
        with p.open("rb") as f:
            value = _PlainOnly(f).load()
    except Exception:
        return None
    if isinstance(value, dict):
        value = value.get("text")
    return value if isinstance(value, str) else None


def saved_file(project_dir: Path, asset_key: str) -> Path | None:
    """The file this step's last run saved, or None when that run saved its result somewhere else."""
    home = (project_dir / ".designer_dagster_home").resolve()
    p = (home / "storage" / asset_key).resolve()
    if home / "storage" not in p.parents:
        return None
    if p.is_dir():  # one file for each partition: the newest
        p = max((f for f in p.iterdir() if f.is_file()), key=lambda f: f.stat().st_mtime, default=p)
    if not p.is_file() or p.stat().st_size > 200_000_000:
        return None
    try:
        with contextlib.closing(sqlite3.connect(f"{(home / 'history' / 'runs' / 'index.db').as_uri()}?mode=ro", uri=True, timeout=2)) as db:
            row = db.execute("select last_materialization_timestamp from asset_keys where asset_key = ?", (json.dumps(asset_key.split("/")),)).fetchone()
        ran = datetime.fromisoformat(row[0]).replace(tzinfo=timezone.utc).timestamp()
    except (sqlite3.Error, TypeError, ValueError, IndexError):
        return None
    return p if p.stat().st_mtime > ran - 60 else None


def _saved_after(project_dir: Path, asset_key: str, ts: str) -> bool:
    """Something else, such as a schedule, ran the step after the run Designer knows of."""
    p = project_dir / ".designer_dagster_home" / "storage" / asset_key
    try:
        return p.stat().st_mtime > datetime.fromisoformat(ts).timestamp() + 5
    except (OSError, ValueError):
        return False


def latest_run(project_dir: Path, asset_key: str, settings: str | None = None) -> LastRun | None:
    from ..services.ingestion_history import read_events
    runs = [ev for ev in read_events(project_dir) if ev.get("type") == "materialize" and ev.get("asset_key") == asset_key and ev.get("ts")]
    if not runs:
        return None
    ev = runs[-1]
    # A run that failed made nothing: what is shown is still from the one before it.
    made = next((r for r in reversed(runs) if (r.get("status") or "success") == "success"), None)
    known = settings and made and made.get("settings") and not _saved_after(project_dir, asset_key, made["ts"])
    return LastRun(
        ts=ev["ts"], status=ev.get("status") or "success", rows=ev.get("rows"),
        duration_ms=ev.get("duration_ms"), metadata=ev.get("metadata") or [],
        settings_changed=made["settings"] != settings if known else None,
    )


class OpenRequest(BaseModel):
    asset_key: str
    path: str
    reveal: bool = False


def _iter_defs_yaml(root: Path):
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in _SKIP_DIRS]
        if "defs.yaml" in files:
            yield Path(dirpath) / "defs.yaml"


def _asset_names(attrs: dict) -> set[str]:
    names: set[str] = set()
    for k in ("asset_name", "asset_key", "name"):
        v = attrs.get(k)
        if isinstance(v, str) and v:
            names.add(v)
    return names


def _component_configs(project, project_dir: Path, asset_key: str) -> list[tuple[str, dict]]:
    """(component_type, attributes) for every component that produces `asset_key`."""
    found: list[tuple[str, dict]] = []
    last = asset_key.split("/")[-1]
    for node in getattr(project.graph, "nodes", None) or []:
        data = node.data or {}
        if (data.get("asset_key") or node.id) == asset_key and isinstance(data.get("component_attributes"), dict):
            found.append((str(data.get("component_type") or ""), data["component_attributes"]))
    if found:
        return found
    # The saved graph can lag behind defs.yaml (e.g. right after an AI plan is applied), so read the files too.
    for f in _iter_defs_yaml(project_dir / "src"):
        try:
            docs = list(yaml.safe_load_all(f.read_text(encoding="utf-8")))
        except Exception:
            continue
        for doc in docs:
            if not isinstance(doc, dict) or not isinstance(doc.get("attributes"), dict):
                continue
            attrs = doc["attributes"]
            if asset_key in _asset_names(attrs) or last in _asset_names(attrs):
                found.append((str(doc.get("type") or ""), attrs))
    return found


def _resolve(raw: str, project_dir: Path) -> Path | None:
    if not isinstance(raw, str) or not raw.strip() or "://" in raw:
        return None  # cloud paths (s3://, gs://...) can't be opened locally
    p = Path(os.path.expanduser(os.path.expandvars(raw.strip())))
    return p if p.is_absolute() else (project_dir / p).resolve()


def declared_output_files(component_type: str, attrs: dict, project_dir: Path) -> list[tuple[Path, str]]:
    """Files a component writes, as (absolute path, kind)."""
    out: list[tuple[Path, str]] = []
    for sink in attrs.get("sinks") or []:
        if not isinstance(sink, dict):
            continue
        kind = str(sink.get("kind") or "").lower()
        raw = sink.get("path") or sink.get("file_path")
        if kind in _FILE_SINK_KINDS or (raw and kind != "table"):
            p = _resolve(raw, project_dir) if raw else None
            if p:
                out.append((p, kind or p.suffix.lstrip(".") or "file"))
    t = component_type.lower().replace(".", "")
    if any(h in t for h in _WRITER_TYPE_HINTS):
        for k in ("file_path", "output_path", "path"):
            p = _resolve(attrs.get(k), project_dir) if attrs.get(k) else None
            if p:
                out.append((p, p.suffix.lstrip(".").lower() or "file"))
                break
    seen: set[str] = set()
    uniq = []
    for p, kind in out:
        if str(p) not in seen:
            seen.add(str(p))
            uniq.append((p, kind))
    return uniq


def _file_info(p: Path, kind: str) -> OutputFile:
    if p.is_file():
        st = p.stat()
        return OutputFile(
            path=str(p), kind=kind, exists=True, size_bytes=st.st_size,
            modified_at=datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
        )
    return OutputFile(path=str(p), kind=kind, exists=False)


def read_table(p: Path, limit: int) -> ResultTable:
    """First `limit` rows plus the total row count of a written file, as they are in it: a zip code or phone number keeps its
    zeros, which pandas drops when it takes them for numbers."""
    import pandas as pd

    ext = p.suffix.lower()
    as_written = {"dtype": False, "convert_dates": False}
    try:
        if ext == ".parquet":
            df = pd.read_parquet(p)
        elif ext in (".ndjson", ".jsonl"):
            df = pd.read_json(p, lines=True, **as_written)
        elif ext == ".json":
            try:
                df = pd.read_json(p, **as_written)
            except ValueError:
                df = pd.read_json(p, lines=True, **as_written)
        elif ext in (".xlsx", ".xls"):
            df = pd.read_excel(p, dtype=object)
        else:
            sep = "\t" if ext == ".tsv" else ","
            df = pd.read_csv(p, sep=sep)
            text = pd.read_csv(p, sep=sep, dtype=str, nrows=limit)
            for c in df.columns:
                if pd.api.types.is_numeric_dtype(df[c]) and text[c].str.match(r"\s*(\+|-?0\d)", na=False).any():
                    df[c] = text[c].reindex(df.index)
        head = df.head(limit)
        return ResultTable(
            columns=[str(c) for c in head.columns],
            rows=json.loads(head.to_json(orient="records", date_format="iso")),
            row_count=int(len(df)),
            source_path=str(p),
        )
    except Exception as e:  # unreadable/locked file: still show the path
        return ResultTable(columns=[], rows=[], row_count=None, source_path=str(p), error=str(e)[:500])


def site_folder(project, project_dir: Path, asset_key: str) -> Path | None:
    """The folder of the website this step makes, once there is one."""
    for _type, attrs in _component_configs(project, project_dir, asset_key):
        # A site that is published to a folder is there as well.
        made = attrs.get("output_dir") or (attrs.get("dest_dir") if attrs.get("target") == "local" else None)
        folder = _resolve(made, project_dir) if made else None
        if folder and (folder / "index.html").is_file():
            return folder.resolve()
    return None


# The pages can hold anything, from the project's data or written by an AI. Shown walled off: their scripts run, but as a
# site of their own that can't call Designer.
_WALLED_OFF = {"Content-Security-Policy": "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads",
               "Access-Control-Allow-Origin": "*", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff"}


def _project_and_dir(project_id: str):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return project, project_service._get_project_dir(project)


def _outputs_for(project, project_dir: Path, asset_key: str) -> list[tuple[Path, str]]:
    outs: list[tuple[Path, str]] = []
    for ctype, attrs in _component_configs(project, project_dir, asset_key):
        outs.extend(declared_output_files(ctype, attrs, project_dir))
    return outs


@router.get("/{project_id}/asset", response_model=AssetResultResponse)
async def asset_result(project_id: str, asset_key: str, limit: int = 50):
    """The files `asset_key` writes, and the first rows + row count of the first one that exists."""
    project, project_dir = _project_and_dir(project_id)
    limit = max(1, min(limit, 500))
    outs = _outputs_for(project, project_dir, asset_key)
    files = [_file_info(p, kind) for p, kind in outs]
    table = None
    for p, _kind in outs:
        if p.is_file() and p.suffix.lower() in _READABLE:
            table = await asyncio.to_thread(read_table, p, limit)
            break
    return AssetResultResponse(asset_key=asset_key, files=files, table=table, site=f"/results/{project_id}/site/{quote(asset_key.replace('/', '~'))}/" if site_folder(project, project_dir, asset_key) else None,
                               last_run=latest_run(project_dir, asset_key, step_settings.fingerprint(project, asset_key)),
                               text=saved_text(project_dir, asset_key))


@router.get("/{project_id}/saved")
async def saved_result(project_id: str, asset_key: str, limit: int = 50):
    """What the last run saved, in the preview's shape. Quick, as it doesn't load the project; `success` is False when
    there is nothing to read this way, and the regular preview has to answer."""
    project, project_dir = _project_and_dir(project_id)
    p = await asyncio.to_thread(saved_file, project_dir, asset_key)
    if p is None:
        return {"success": False}
    kinds = next(((n.data or {}).get("kinds") or [] for n in project.graph.nodes if ((n.data or {}).get("asset_key") or n.id) == asset_key), [])
    ai = bool({"llm", "agent", "ai"} & set(kinds))
    text = saved_text(project_dir, asset_key) if ai else None
    if text and text.lstrip()[:1] not in ("{", "["):
        return {"success": True, "value": text, "from_last_run": True}
    env = project_subprocess_env(project_dir, fast_load=True)
    env["PYTHONPATH"] = os.pathsep.join(filter(None, [str(project_dir / "src"), env.get("PYTHONPATH")]))
    try:
        done = await asyncio.to_thread(
            subprocess.run,
            [str(project_service._get_project_python_path(project)), "-m", "scripts.saved_asset", str(p), str(max(1, min(limit, 500))), "1" if ai else "0"],
            cwd=Path(__file__).resolve().parents[2], env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30, **isolated_console_kwargs(),
        )
        out = json.loads(done.stdout.strip().splitlines()[-1]) if done.returncode == 0 else {"success": False}
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError):
        return {"success": False}
    if out.get("columns"):
        remember_schema(project_id, asset_key, list(out["columns"]), dict(out.get("dtypes") or {}))
    return out


@router.get("/{project_id}/site/{asset}/{path:path}")
async def site_page(project_id: str, asset: str, path: str):
    """One file of the website a step made, so its links work. `asset`: its key, with ~ for each slash."""
    project, project_dir = _project_and_dir(project_id)
    root = site_folder(project, project_dir, asset.replace("~", "/"))
    if root is None:
        raise HTTPException(status_code=404, detail="This step hasn't made a site yet. Run it first.")
    p = (root / path).resolve()
    if p.is_dir():
        p = p / "index.html"
    if not p.is_relative_to(root) or not p.is_file():
        raise HTTPException(status_code=404, detail="The site has no such page")
    return FileResponse(str(p), headers=_WALLED_OFF)


@router.post("/{project_id}/open")
async def open_output(project_id: str, req: OpenRequest):
    """Open one of an asset's declared output files (or show it in its folder) with the OS.

    The desktop shell is tried first; this is the fallback. Only paths the asset's own config
    declares are accepted."""
    project, project_dir = _project_and_dir(project_id)
    allowed = {os.path.normcase(str(p)): p for p, _ in _outputs_for(project, project_dir, req.asset_key)}
    p = allowed.get(os.path.normcase(str(Path(req.path))))
    if p is None:
        raise HTTPException(status_code=400, detail="That file isn't one of this asset's outputs")
    if not p.exists():
        raise HTTPException(status_code=404, detail=f"The file isn't there yet: {p}")
    try:
        if sys.platform == "win32":
            if req.reveal:
                subprocess.Popen(["explorer", f"/select,{p}"])
            else:
                os.startfile(str(p))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(p)] if req.reveal else ["open", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p.parent if req.reveal else p)])
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Couldn't open it: {e}")
    return {"ok": True}
