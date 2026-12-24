"""Try a project out with sample rows in place of everything outside this computer (see scripts/test_run.py for the run itself).

Here it is decided which steps may really run. That is a short list, on purpose: a component that isn't known to work only on
rows it is handed gets a stand-in, so a new kind of step is held back until someone says otherwise.
"""
import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from ..core.console_isolation import isolated_console_kwargs
from ..core.uv_binary import project_subprocess_env
from . import preview_store

TIMEOUT_SECONDS = 240
BLOCKED = "Held back in a test run"  # how scripts/test_run.py words what its guard refused

# Work on rows they are handed, or on files in the project.
_LOCAL_CATEGORIES = {"transformation", "analytics", "check"}
_LOCAL = {
    "python_asset", "python_callable_asset",
    "dataframe_from_csv", "dataframe_from_excel", "dataframe_from_file_list", "dataframe_from_spatial_file", "dataframe_from_yxdb",
    "polars_scan_parquet", "duckdb_query_reader", "file_lister", "inline_dataframe", "document_corpus",
    "parametric_data_generator", "synthetic_data_generator",
    "llm_output_parser", "text_chunker", "pii_detector", "pii_redactor",
}
_ELSEWHERE = re.compile(r"^(?!file:)[a-z][a-z0-9+.-]*://", re.I)
_LOGIN_NAME = re.compile(r"(^|_)(resource_key|connection|connection_string|database_url|password|api_key|token|secret|credentials?)$")


def _is_login(name: str, spec: dict[str, Any]) -> bool:
    return (spec.get("ui:widget") in ("resource-picker", "env_var", "password") or spec.get("format") == "password"
            or name.endswith("_env_var") or bool(_LOGIN_NAME.search(name)))


def _reaches_out(value: Any, name: str = "") -> bool:
    """Whether a setting, however deep, names an account, a key or an address."""
    if isinstance(value, dict):
        return any(_reaches_out(v, str(k)) for k, v in value.items())
    if isinstance(value, list):
        return any(_reaches_out(v, name) for v in value)
    if value in (None, "", False):
        return False
    return bool(_LOGIN_NAME.search(name) or name.endswith("_env_var") or (isinstance(value, str) and _ELSEWHERE.match(value.strip())))


def held_back(entry: dict[str, Any] | None, schema: dict[str, Any] | None, settings: dict[str, Any]) -> str | None:
    """Why a step gets a stand-in, or None when it can really run."""
    if entry is None or schema is None:
        return "it isn't a component from the library that Designer knows"
    attributes = schema.get("attributes") or {}
    if settings.get("demo_mode") is True or settings.get("dry_run") is True:
        return None  # it practises already
    if entry.get("category") not in _LOCAL_CATEGORIES and entry.get("id") not in _LOCAL:
        return "it works with something outside this project"
    if _reaches_out(settings) or any(spec.get("default") not in (None, "") and name not in settings and _is_login(name, spec)
                                     for name, spec in attributes.items()):
        return "it signs in to or reads from something outside this project"
    return None


def saved_rows(project_id: str, asset: str) -> dict[str, Any] | None:
    """The rows this asset last showed in Designer, which are better than made-up ones."""
    for limit in (100, 1000):
        copy = preview_store.load(project_id, asset, limit)
        if copy and copy.get("data"):
            return {"rows": copy["data"], "types": copy.get("dtypes") or {}}
    return None


def _run(python: str, project_dir: Path, module: str, variables: dict[str, str], plan: dict[str, Any]) -> dict[str, Any]:
    folder = Path(tempfile.mkdtemp(prefix="designer_test_"))
    try:
        plan_file, result_file = folder / "plan.json", folder / "result.json"
        plan_file.write_text(json.dumps({**plan, "project_dir": str(project_dir), "module": module, "scratch": str(folder)}, default=str), encoding="utf-8")
        env = project_subprocess_env(project_dir, fast_load=True)
        env = {**env, **{k: v for k, v in variables.items() if v and not env.get(k)}}
        env["PYTHONPATH"] = os.pathsep.join(p for p in (str(project_dir / "src"), str(project_dir), env.get("PYTHONPATH")) if p)
        try:
            done = subprocess.run([python, "-m", "scripts.test_run", str(plan_file), str(result_file)], cwd=Path(__file__).resolve().parents[2], env=env,
                                  capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=TIMEOUT_SECONDS, **isolated_console_kwargs())
        except subprocess.TimeoutExpired:
            return {"error": f"The test took more than {TIMEOUT_SECONDS // 60} minutes and was stopped. Test fewer assets at a time."}
        if not result_file.exists():
            return {"error": "The test couldn't start.", "log": f"{done.stdout}\n{done.stderr}"}
        return json.loads(result_file.read_text(encoding="utf-8"))
    finally:
        shutil.rmtree(folder, ignore_errors=True)


async def run(python: str, project_dir: Path, module: str, variables: dict[str, str], plan: dict[str, Any]) -> dict[str, Any]:
    return await asyncio.to_thread(_run, python, project_dir.absolute(), module, variables, plan)
