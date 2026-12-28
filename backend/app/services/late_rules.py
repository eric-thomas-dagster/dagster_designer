"""When a table or file counts as late, for the steps someone picked.

A rule is kept with the step's other changes and written to the project's own defs.yaml, so Dagster applies it, also once the
project is on Dagster+."""
from typing import Any

from ..models.project import LateRule, Project

MODULE = "late_rules"
DAY = 24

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
