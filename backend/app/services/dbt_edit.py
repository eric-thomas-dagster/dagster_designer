"""Changes to a dbt project's own files from the dbt page: descriptions and tests in its yml files, and dbt itself, to read the
project again after a change. Comments and layout of a file somebody wrote by hand are kept."""

import json
import re
import subprocess
from io import StringIO
from pathlib import Path
from typing import Any

from ..core.console_isolation import isolated_console_kwargs
from ..core.uv_binary import project_subprocess_env, venv_bin_path

_LIST_OF = {"model": "models", "seed": "seeds", "snapshot": "snapshots"}


class DbtEditError(Exception):
    """In words for the person who asked for the change."""


def _yaml(text: str):
    from ruamel.yaml import YAML

    y = YAML()
    y.preserve_quotes = True
    y.width = 4096
    # Lists start under their key in some projects, and further in in others.
    flush = re.search(r"^(\s*)[\w-]+:[ \t]*\n\1- ", text, re.M)
    y.indent(mapping=2, sequence=2 if flush else 4, offset=0 if flush else 2)
    return y


def load(path: Path) -> tuple[Any, Any]:
    text = path.read_text(encoding="utf-8") if path.exists() else ""
    y = _yaml(text)
    try:
        doc = y.load(text)
    except Exception as e:
        raise DbtEditError(f"{path.name} can't be read, so nothing was changed in it: {e}") from e
    return y, doc if doc is not None else {"version": 2}


def save(path: Path, y: Any, doc: Any) -> None:
    out = StringIO()
    y.dump(doc, out)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(out.getvalue(), encoding="utf-8")


def file_of(dbt_root: Path, node: dict) -> Path:
    """The yml file that describes a model, or the one next to it where that can go."""
    described = node.get("patch_path")
    if described:
        return dbt_root / described.split("://", 1)[-1]
    sql = node.get("original_file_path") or ""
    return dbt_root / (Path(sql.replace("\\", "/")).parent / "schema.yml" if sql else "models/schema.yml")


def _entry(items: list, name: str) -> dict:
    for item in items:
        if item.get("name") == name:
            return item
    items.append({"name": name})
    return items[-1]


def _list(holder: dict, key: str) -> list:
    if holder.get(key) is None:
        holder[key] = []
    return holder[key]


def _set_description(holder: dict, text: str) -> None:
    if "description" in holder or not hasattr(holder, "insert"):
        holder["description"] = text
    else:
        holder.insert(1, "description", text)  # right under the name


def add_test(holder: dict, test: Any) -> bool:
    """Puts a test on a model or column, unless it has the very same one."""
    key = "data_tests" if holder.get("data_tests") is not None else "tests"
    have = _list(holder, key)
    if any(json.dumps(t, sort_keys=True, default=str) == json.dumps(test, sort_keys=True, default=str) for t in have):
        return False
    have.append(test)
    return True


def test_entry(kind: str, *, values: list[str] | None = None, to_model: str | None = None, to_field: str | None = None) -> Any:
    if kind in ("not_null", "unique"):
        return kind
    if kind == "accepted_values":
        if not values:
            raise DbtEditError("accepted_values needs at least one value.")
        return {"accepted_values": {"values": list(values)}}
    if kind == "relationships":
        if not to_model or not to_field:
            raise DbtEditError("relationships needs to_model_name + to_field.")
        return {"relationships": {"to": f"ref('{to_model}')", "field": to_field}}
    raise DbtEditError(f"Unknown test kind: {kind}")


def change_model(dbt_root: Path, node: dict, *, description: str | None = None, columns: dict[str, str] | None = None,
                 tests: list[tuple[str | None, Any]] | None = None) -> Path:
    """Writes what is given about one model, seed or snapshot; everything else in the file stays. `tests`: (column or None, entry)."""
    path = file_of(dbt_root, node)
    y, doc = load(path)
    model = _entry(_list(doc, _LIST_OF.get(node.get("resource_type") or "model", "models")), node["name"])
    if description is not None:
        _set_description(model, description)
    for name, text in (columns or {}).items():
        if text or any(c.get("name") == name for c in model.get("columns") or []):
            _set_description(_entry(_list(model, "columns"), name), text)
    for column, test in tests or []:
        add_test(_entry(_list(model, "columns"), column) if column else model, test)
    save(path, y, doc)
    return path


def dbt_env(project_dir: Path, dbt_root: Path | None = None, _asking: tuple[str, ...] = ()) -> dict[str, str]:
    """What dbt runs with: the project's own saved keys too, as Dagster gives them. dbt doesn't read `.env` itself. With `dbt_root`, also
    where to find the other dbt projects it takes models from."""
    from . import dbt_mesh
    from .warehouse_recipe_service import read_env_file

    return {**project_subprocess_env(project_dir), **read_env_file(project_dir), **(dbt_mesh.settings_for(project_dir, dbt_root, _asking) if dbt_root else {})}


def run_dbt(project_dir: Path, dbt_root: Path, *args: str, timeout: int = 180, _asking: tuple[str, ...] = ()) -> subprocess.CompletedProcess | None:
    """None when this project has no dbt installed."""
    dbt = venv_bin_path(project_dir / ".venv", "dbt")
    if not dbt.exists():
        return None
    return subprocess.run([str(dbt), *args, "--no-use-colors"], cwd=str(dbt_root), env=dbt_env(project_dir, dbt_root, _asking), capture_output=True,
                          text=True, encoding="utf-8", errors="replace", timeout=timeout, **isolated_console_kwargs())


def what_it_said(r: subprocess.CompletedProcess) -> str:
    """The reason dbt gave, without its log lines."""
    lines = [re.sub(r"^\d\d:\d\d:\d\d\s*", "", line).rstrip() for line in ((r.stdout or "") + "\n" + (r.stderr or "")).splitlines()]
    start = next((i for i, line in enumerate(lines) if "Error" in line or "ERROR" in line), max(len(lines) - 8, 0))
    return "\n".join(line for line in lines[start:start + 14] if line.strip())[:1500]


def missing_values(project_dir: Path, dbt_root: Path) -> list[str]:
    """The settings dbt's own files ask for (env_var('NAME') without a default) that this project has no value for."""
    env = dbt_env(project_dir)
    names: list[str] = []
    for name in ("profiles.yml", "dbt_project.yml"):
        file = dbt_root / name
        text = file.read_text(encoding="utf-8", errors="replace") if file.exists() else ""
        names += re.findall(r"""env_var\(\s*['"](\w+)['"]\s*\)""", text)
    return [n for n in dict.fromkeys(names) if not env.get(n)]


def read_again(project_dir: Path, dbt_root: Path) -> str | None:
    """Has dbt read its project again, so the page shows a change. The reason when it can't."""
    try:
        r = run_dbt(project_dir, dbt_root, "parse")
    except subprocess.TimeoutExpired:
        return "dbt took too long to read the project."
    return what_it_said(r) if r is not None and r.returncode else None


def changing(project_dir: Path, dbt_root: Path, files: list[Path], change) -> None:
    """Makes a change and has dbt read it. When dbt can't any more, the files go back to how they were."""
    before = {f: f.read_bytes() if f.exists() else None for f in files}
    try:
        change()
        wrong = read_again(project_dir, dbt_root)
        if wrong:
            raise DbtEditError(f"dbt can't read the project with this change, so it isn't saved:\n{wrong}")
    except Exception:
        for f, was in before.items():
            if was is None:
                f.unlink(missing_ok=True)
            else:
                f.write_bytes(was)
        read_again(project_dir, dbt_root)
        raise


def chosen_by(project_dir: Path, dbt_root: Path, selector: str) -> list[str]:
    """Unique ids of the models, seeds and snapshots a saved selector picks."""
    r = run_dbt(project_dir, dbt_root, "ls", "--selector", selector, "--output", "json", "--output-keys", "unique_id resource_type", "--quiet")
    if r is None:
        raise DbtEditError("dbt isn't installed in this project yet.")
    if r.returncode:
        raise DbtEditError(what_it_said(r) or "dbt couldn't work out what this selects.")
    out = []
    for line in r.stdout.splitlines():
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if item.get("resource_type") in _LIST_OF:
            out.append(item["unique_id"])
    return out
