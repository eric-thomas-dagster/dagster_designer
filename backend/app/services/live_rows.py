"""The first rows of a table that a project on Dagster+ made. Dagster keeps the table's name with its last run (`dagster/table_name`), and
the rows are read from this computer with a database key that was copied to the project's sandbox."""
import asyncio
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any

from ..core.uv_binary import find_uv_binary
from .warehouse_recipe_service import DRIVER_PACKAGES, dialect_from_url, read_env_file

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "live_rows.py"
# BigQuery is left out: it charges for the whole table, however few rows are asked for. A DuckDB file is on the machine that made it.
_CAN = {"postgres", "snowflake", "redshift", "databricks", "mssql", "mysql"}


def _folder(project_id: str) -> Path | None:
    from . import designer_loc_service
    sandbox = designer_loc_service.get_state(project_id)
    return sandbox.dir() if sandbox.is_scaffolded() else None


def keys(project_id: str) -> list[str]:
    """The names of the database addresses among the sandbox's keys."""
    folder = _folder(project_id)
    return sorted(n for n, v in read_env_file(folder).items() if dialect_from_url(v) in _CAN) if folder else []


def _without(text: str, url: str) -> str:
    """An error, with the address and its password taken out."""
    for secret in {url, *re.findall(r"://[^:/@]*:([^@]+)@", url)}:
        text = text.replace(secret, "…")
    return text


async def read(project_id: str, table: str, key: str, limit: int = 100) -> dict[str, Any]:
    if key not in keys(project_id):
        raise ValueError(f"The sandbox has no database address called {key}.")
    url = read_env_file(_folder(project_id))[key]  # type: ignore[arg-type]
    # The drivers that come along, by name: which one a bare address means differs between versions of SQLAlchemy.
    url = re.sub(r"^mysql://", "mysql+pymysql://", re.sub(r"^postgres(ql)?://", "postgresql+psycopg2://", url))
    needs = [x for p in ["sqlalchemy>=2,<2.1", *DRIVER_PACKAGES[dialect_from_url(url)]] for x in ("--with", p)]
    command = [find_uv_binary(), "run", "--no-project", "--python", "3.12", *needs, "python", str(SCRIPT)]
    env = {k: v for k, v in os.environ.items() if k not in ("VIRTUAL_ENV", "PYTHONPATH", "PYTHONHOME")}
    try:
        done = await asyncio.to_thread(subprocess.run, command, input=json.dumps({"url": url, "table": table, "limit": max(1, min(limit, 1000))}), env=env, capture_output=True,
                                       text=True, encoding="utf-8", errors="replace", timeout=90, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        raise ValueError("The database took longer than 90 seconds to answer.")
    try:
        said = json.loads((done.stdout.strip().splitlines() or [""])[-1])
    except ValueError:
        said = {"error": (done.stderr.strip().splitlines() or ["It couldn't be started."])[-1]}
    if said.get("error"):
        raise ValueError(f"Couldn't read {table} with {key}: {_without(said['error'], url)}")
    return said


TABLE_QUERY = """
query DesignerTableOf($key: AssetKeyInput!) {
  assetNodeOrError(assetKey: $key) {
    __typename
    ... on AssetNode { metadataEntries { __typename label ... on TextMetadataEntry { text } } }
  }
}
"""


async def table_of(project: Any, asset_key: str) -> str | None:
    """The table a live step says it makes (dbt models and most ingestions do), for when its last run didn't record one."""
    from .dagster_plus_client import query
    from .dagster_plus_token import project_token
    said = await query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project), TABLE_QUERY, {"key": {"path": asset_key.split("/")}}, region=project.dagster_plus_region)
    return next((e.get("text") for e in (said.get("assetNodeOrError") or {}).get("metadataEntries") or [] if e.get("label") == "dagster/table_name"), None)
