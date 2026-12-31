"""A plan is tried before it's shown (scripts/check_plan.py). What a step can't do goes back to the AI once, with the settings
it does have; what is still wrong then is said in the notes. Before this, a plan looked fine, was added, and was undone, or
failed in its first run."""

import asyncio
import json
import re
import subprocess
from pathlib import Path
from typing import Any

SYSTEM = """You correct steps of a data pipeline. Each step was tried and something in its settings doesn't work. Change only what \
the problem needs, and keep the step's name and what it is for. Never invent a column or a setting: use the ones that are listed.
Answer with only a JSON object: {"steps": [{"name": "...", "component": "...", "config": {...the whole config...}}]}, with the steps you changed."""

_IN_A_DATABASE = ("This project has no database, so this step can't run: its table comes straight from the step before it. Use the component `polars_pipeline` "
                  "instead, with config {\"asset_name\", \"upstream_asset_key\", \"operations\": [{\"op\": \"sql\", \"sql\": \"...\"}]}. The table is called `self` in that SQL. It is Polars SQL: "
                  "take days off a date with INTERVAL '7 days', and use strftime(day, '%A') for a weekday's name.")


def _new_steps(plan: Any) -> list[Any]:
    return [p for p in plan.picks if (p.action or "add") == "add" and isinstance(p.config, dict)]


def _in_order(picks: list[Any]) -> list[Any]:
    """Each step after the ones it reads."""
    left, out = list(picks), []
    while left:
        names = {p.asset_name for p in left}
        ready = [p for p in left if not (set(p.upstream_asset_names or []) - {p.asset_name}) & names] or left[:1]
        out += ready
        left = [p for p in left if p not in ready]
    return out


async def try_out(picks: list[Any], project: Any, project_dir: Path, types: dict[str, str]) -> dict[str, Any]:
    from ..api.results import saved_file
    from ..core.console_isolation import isolated_console_kwargs
    from ..core.uv_binary import project_subprocess_env
    from .project_service import project_service
    from .warehouse_recipe_service import read_env_file

    steps = [{"name": p.asset_name, "type": types[p.component_type], "config": p.config, "upstreams": p.upstream_asset_names or []}
             for p in _in_order(picks) if types.get(p.component_type)]
    if not steps:
        return {}

    def go() -> dict[str, Any]:
        new = {s["name"] for s in steps}
        read = {u for s in steps for u in s["upstreams"]} - new
        saved = {u: str(f) for u in read if (f := saved_file(project_dir, u))}
        done = subprocess.run(
            [str(project_service._get_project_python_path(project)), "-W", "ignore", "-m", "scripts.check_plan"],
            input=json.dumps({"steps": steps, "saved": saved, "env": list(read_env_file(project_dir))}, default=str),
            cwd=Path(__file__).resolve().parents[2], env=project_subprocess_env(project_dir, fast_load=True),
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=40, **isolated_console_kwargs(),
        )
        return json.loads(done.stdout.strip().splitlines()[-1]) if done.returncode == 0 else {}

    try:
        return await asyncio.to_thread(go)
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError):
        return {}


def _question(task: str, picks: list[Any], problems: list[dict[str, Any]]) -> str:
    wrong = {p["step"] for p in problems}
    lines = [f"What the person asked for: {task}", "", "The plan's steps, in order:"]
    lines += [json.dumps({"name": p.asset_name, "component": p.component_type, "reads": p.upstream_asset_names, "config": p.config, **({"to_correct": True} if p.asset_name in wrong else {})},
                         ensure_ascii=False, default=str) for p in _in_order(picks)]
    lines += ["", "What doesn't work:"]
    told: set[str] = set()
    for p in problems:
        lines.append(f"- {p['step']}: {_IN_A_DATABASE if p['problem'] == 'database' else p['problem']}")
        for table, columns in (p.get("columns") or {}).items():
            lines.append(f"  {table} has the columns: {', '.join(columns)}")
        fields = "\n".join(f"    {k}: {v}" for k, v in (p.get("fields") or {}).items())
        if fields and fields not in told:
            told.add(fields)
            lines.append(f"  The settings that exist there:\n{fields[:6000]}")
    return "\n".join(lines)


def _put_back(answer: str, picks: list[Any], known: set[str]) -> bool:
    found = re.search(r"\{.*\}", answer, re.S)
    steps = json.loads(found.group(0)).get("steps") if found else None
    by_name = {p.asset_name: p for p in picks}
    changed = False
    for s in steps or []:
        p = by_name.get(s.get("name")) if isinstance(s, dict) else None
        if p and isinstance(s.get("config"), dict):
            p.config, changed = s["config"], True
            if s.get("component") in known:
                p.component_type = s["component"]
    return changed


async def check(plan: Any, project_id: str | None, components: dict[str, dict[str, Any]], ask: Any = None) -> None:
    """Tries the plan's new steps, and has the AI correct them once. Changes `plan` in place."""
    from . import plan_summary
    from .project_service import project_service

    types = {cid: str(c["component_type"]) for cid, c in components.items() if c.get("component_type")}
    picks = _new_steps(plan)
    project = project_service.get_project(project_id) if project_id and picks else None
    if not project or project.is_dagster_plus:
        return
    folder = project_service._get_project_dir(project)
    found = await try_out(picks, project, folder, types)
    if not (problems := found.get("problems")):
        return
    before = [(p, p.config, p.component_type) for p in picks]
    try:
        if ask is None:
            from ..api.projects import _call_llm as ask  # lazy: the API module imports half the app
        if _put_back(await ask(SYSTEM, _question(plan.task, picks, problems)), picks, set(types)):
            again = (await try_out(picks, project, folder, types)).get("problems")
            if again is not None and len(again) < len(problems):
                problems = again
            else:
                for p, config, kind in before:
                    p.config, p.component_type = config, kind
    except Exception as e:  # noqa: BLE001 -- the plan is still shown, with what is wrong
        print(f"[plan] couldn't correct the plan: {e}")
    for p, _config, kind in before:
        if p.component_type != kind:
            p.display_name = plan_summary.display_name(p.component_type, components)
    for step in dict.fromkeys(p["step"] for p in problems):
        why = next(p["problem"] for p in problems if p["step"] == step)
        plan.notes.append(f"⚠︎ '{step}' doesn't work yet: " + ("it needs a database, and this project has none." if why == "database" else why[:300]))
