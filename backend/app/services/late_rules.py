"""When a table or file counts as late, for the steps someone picked.

A rule is kept with the step's other changes and written to the project's own defs.yaml, so Dagster applies it, also once the
project is on Dagster+. For a project that is on Dagster+ already, the same lines become a pull request."""
from typing import Any

from ..models.project import LateRule, Project

MODULE = "late_rules"
DAY = 24
KIND = "Late-data rules"

CODE = '''"""The late-data rules made in Dagster Designer, used by defs.yaml in this folder."""
from datetime import timedelta

import dagster as dg


@dg.template_var
def late_after():
    """Late once it is older than this many hours."""
    return lambda hours: dg.FreshnessPolicy.time_window(fail_window=timedelta(hours=hours))


@dg.template_var
def late_by():
    """Late when it wasn't updated in the day before each of these times."""
    return lambda cron, timezone: dg.FreshnessPolicy.cron(deadline_cron=cron, lower_bound_delta=timedelta(hours=24), timezone=timezone)
'''


def _cron(rule: LateRule) -> str:
    hour, minute = rule.by.split(":")
    return f"{int(minute)} {int(hour)} * * {'1-5' if rule.weekdays else '*'}"


def reference(rule: LateRule) -> str:
    """The rule as defs.yaml takes it."""
    return f"{{{{ late_by('{_cron(rule)}', '{rule.timezone}') }}}}" if rule.by else f"{{{{ late_after({rule.hours:g}) }}}}"


def policy(rule: LateRule) -> dict[str, Any]:
    """The same shape as a rule read from Dagster+."""
    if rule.by:
        return {"type": "cron", "deadline_cron": _cron(rule), "lower_bound_delta_seconds": DAY * 3600, "timezone": rule.timezone}
    return {"type": "time_window", "fail_window_seconds": int(rule.hours * 3600)}


def listed(project: Project) -> list[dict[str, Any]]:
    """The rules, for the page that lists them. When each was last updated comes from Dagster, later."""
    data = {n.data.get("asset_key", n.id): n.data for n in project.graph.nodes if n.node_kind == "asset"}
    return [{"name": key, "asset_key": key, "file": "N/A", "description": "", "status": None, "group": data[key].get("group_name"), "policy": policy(o.late), "rule": o.late.model_dump()}
            for key, o in project.asset_field_overrides.items() if o.late and key in data]


def in_repository(defs_yaml: str | None, module: str | None, assets: list[str], rule: LateRule | None, off: list[str] | None = None) -> tuple[str, str]:
    """The defs folder's own defs.yaml and late_rules.py with this rule on `assets` and none on `off`. Every other line stays as it was."""
    import yaml

    from .plus_change import ChangeError
    from .yaml_patch import patched
    empty = not (defs_yaml or "").strip()
    try:
        doc = {"type": "dagster.DefsFolderComponent"} if empty else yaml.safe_load(defs_yaml)
    except yaml.YAMLError:
        doc = None
    if not isinstance(doc, dict) or not str(doc.get("type", "")).endswith("DefsFolderComponent"):
        raise ChangeError("The defs.yaml at the top of this project's defs folder is written in a way a rule can't be added to from here.")
    if doc.get("template_vars_module") not in (None, f".{MODULE}") or (module and ("def late_after" not in module or "def late_by" not in module)):
        raise ChangeError("This project already has its own functions for its defs.yaml, so a late-data rule has to be added to them in its code.")
    entries = (doc.get("post_processing") or {}).get("assets") or []
    if not isinstance(entries, list):
        raise ChangeError("The defs.yaml at the top of this project's defs folder is written in a way a rule can't be added to from here.")

    def of(key: str) -> Any:
        return next((e for e in entries if isinstance(e, dict) and e.get("target") == f"key:{key}" and isinstance(e.get("attributes"), dict)), None)

    for key in [*(off or []), *(assets if rule is None else [])]:
        entry = of(key)
        if not entry or "freshness_policy" not in entry["attributes"]:
            raise ChangeError(f"The rule on {key} is set in this project's Python code, so it can only be taken off there. You can change it from here.")
        del entry["attributes"]["freshness_policy"]
        if not entry["attributes"]:
            entries.remove(entry)
    for key in assets if rule else []:
        entry = of(key)
        if entry:
            entry["attributes"]["freshness_policy"] = reference(rule)
        else:
            entries.append({"target": f"key:{key}", "attributes": {"freshness_policy": reference(rule)}})
    doc["template_vars_module"] = f".{MODULE}"
    if not doc.get("post_processing"):
        doc["post_processing"] = {}
    doc["post_processing"]["assets"] = entries
    if empty:
        return yaml.safe_dump(doc, sort_keys=False, allow_unicode=True, width=120), module or CODE
    text = patched(defs_yaml.replace("\r\n", "\n"), doc)
    return text.replace("\n", "\r\n") if "\r\n" in defs_yaml else text, module or CODE


async def draft(project: Any, location: str, assets: list[str], rule: LateRule | None, off: list[str] | None = None) -> Any:
    """Keeps it as a draft, together with the other rules that wait for the same project: they are all in one file."""
    from . import agent_change, drafts_service, plus_change, plus_receipts
    home, ref = await plus_receipts._repository(project, location)
    paths = [f"{home.defs_subdir}/defs.yaml", f"{home.defs_subdir}/{MODULE}.py"]
    async with plus_change.GitHub(home.owner_repo) as gh:
        there = [await gh.read(p, ref) for p in paths]
    waiting = next((d for d in drafts_service.list_drafts(project.id) if d.status == "draft" and d.edit and (d.location_name, d.deployment_name, d.component_type) == (location, project.dagster_plus_deployment, KIND)), None)
    kept = {f["path"]: f["after"] for f in (waiting.edit.get("files") or [] if waiting else [])}
    after = in_repository(*(kept.get(p, t) for p, t in zip(paths, there)), assets, rule, off)
    files = [{"path": p, "before": b or "", "after": a} for p, b, a in zip(paths, there, after) if a != (b or "")]
    if not files:
        if waiting:
            drafts_service.delete_draft(project.id, waiting.id)
        raise plus_change.ChangeError("That is how it is already.")
    edit = {**files[0], "files": files, "why": "- When data counts as late"}
    shown = "\n".join(f"# {f['path']}\n{agent_change.difference(f['before'], f['after'])}" for f in files)
    title = "Late-data rules" if waiting or len(assets) != 1 else f"Late-data rule on {assets[0]}"
    if waiting:
        return drafts_service.update_draft(project.id, waiting.id, attributes=shown, title=title, edit=edit)
    return drafts_service.create_draft(project_id=project.id, location_name=location, deployment_name=project.dagster_plus_deployment, component_type=KIND, component_id="late_rules", attributes=shown, title=title, edit=edit)
