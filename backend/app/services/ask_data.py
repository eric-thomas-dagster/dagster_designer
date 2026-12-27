"""Questions about a project's data: SQL over what its runs saved, the same tables its dashboards and workbooks are made from."""
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any

from ..core.console_isolation import isolated_console_kwargs
from ..core.uv_binary import project_subprocess_env
from .project_service import project_service

BACKEND = Path(__file__).resolve().parents[2]
_PAGES = {"StaticSiteComponent", "HtmlDashboardComponent"}


def table_names(keys: list[str]) -> dict[str, str]:
    """A name to use in SQL for each asset: sales/orders is sales_orders."""
    out: dict[str, str] = {}
    for key in sorted(keys):
        name = re.sub(r"\W+", "_", key)
        while name in out:
            name += "_2"
        out[name] = key
    return out


def pages_of(project) -> dict[str, list[str]]:
    """The dashboards and workbooks of a project, and the tables each one shows."""
    made = {k: n for n, k in table_names([a for c in project.components for a in _shown_by(c)]).items()}
    return {c.attributes.get("asset_name") or c.id: [made[k] for k in _shown_by(c)]
            for c in project.components if str(c.component_type).split(".")[-1] in _PAGES and _shown_by(c)}


def _shown_by(component) -> list[str]:
    if str(component.component_type).split(".")[-1] not in _PAGES:
        return []
    found: list[str] = []

    def walk(v: Any, key: str = "") -> None:
        if isinstance(v, dict):
            for k, x in v.items():
                walk(x, k)
        elif isinstance(v, list):
            for x in v:
                walk(x, key)
        elif isinstance(v, str) and key in ("upstream_asset_key", "upstream_asset_keys") and v not in found:
            found.append(v)
    walk(component.attributes)
    return found


def ask(project, keys: list[str], sql: str | None, rows: int) -> dict[str, Any]:
    folder = project_service._get_project_dir(project).absolute()
    env = project_subprocess_env(folder, fast_load=True)
    env["PYTHONPATH"] = os.pathsep.join(p for p in (str(folder / "src"), env.get("PYTHONPATH")) if p)
    given = {"folder": str(folder / ".designer_dagster_home" / "storage"), "tables": table_names(keys), "sql": sql, "rows": rows}
    try:
        r = subprocess.run([str(project_service._get_project_python_path(project)), "-m", "scripts.query_data"], cwd=BACKEND, env=env,
                           input=json.dumps(given), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, **isolated_console_kwargs())
    except subprocess.TimeoutExpired:
        return {"error": "That took more than two minutes."}
    try:
        return json.loads(r.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError):
        return {"error": r.stderr.strip()[-600:] or "It gave no answer."}
