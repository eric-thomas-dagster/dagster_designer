"""Plain-language summary of an AI plan, for people who have never used Dagster.

The planner is asked for a one or two sentence `summary` ("Every day at 7:00: read sales.csv, total revenue by region,
save summary.csv"). Older planners, local models that ignore the field, and plans whose summary is empty still need
something readable at the top of the plan card, so `fallback_summary` builds one from the picks: their order, the
components' display names and any schedule found in their config. The frontend has the same fallback
(frontend/src/lib/planSummary.ts) for a backend that predates this field.
"""

from __future__ import annotations

import re
from typing import Any, Iterable

MAX_SUMMARY_CHARS = 300
MAX_ANSWER_CHARS = 3000

# Config fields that hold a schedule on the components in Eric's component library.
_SCHEDULE_KEYS = ("cron_schedule", "cron", "cron_expression", "schedule", "schedule_cron")

_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]


def clean_summary(raw: Any) -> str:
    """The planner's summary as one tidy line, or "" when it gave none."""
    if not isinstance(raw, str):
        return ""
    text = " ".join(raw.split())
    if len(text) > MAX_SUMMARY_CHARS:
        # Whole sentences when at least half of it fits that way; "if you rejec…" reads as broken.
        end = max(text.rfind(p, 0, MAX_SUMMARY_CHARS) for p in (". ", "! ", "? "))
        text = text[: end + 1] if end >= MAX_SUMMARY_CHARS // 2 else text[: MAX_SUMMARY_CHARS - 1].rstrip() + "…"
    return text


def display_name(component_type: str, components_by_id: dict[str, dict[str, Any]] | None = None) -> str:
    """The catalog's human name for a component ("CSV File Reader"), else its id in words ("Csv file reader")."""
    if component_type == "agentic_pipeline":
        return "Agent"  # what the app calls it
    comp = (components_by_id or {}).get(component_type) or {}
    name = comp.get("name")
    if isinstance(name, str) and name.strip() and name.strip() != component_type:
        return name.strip()
    return humanize(component_type)


def humanize(identifier: str) -> str:
    """`sales_summary` -> "Sales summary"."""
    words = re.sub(r"[_\-.]+", " ", identifier or "").strip()
    words = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", words)
    return (words[:1].upper() + words[1:].lower()) if words else ""


def _time(minute: str, hour: str) -> str | None:
    if not (minute.isdigit() and hour.isdigit()):
        return None
    m, h = int(minute), int(hour)
    if not (0 <= m < 60 and 0 <= h < 24):
        return None
    return f"{h}:{m:02d}"


def cron_to_words(cron: str) -> str | None:
    """Common five-field crons in plain words ("Every day at 7:00"); None for anything less common."""
    presets = {"@hourly": "Every hour", "@daily": "Every day at 0:00", "@midnight": "Every day at 0:00",
               "@weekly": "Every Sunday at 0:00", "@monthly": "On the 1st of every month at 0:00"}
    cron = " ".join(str(cron).split())
    if cron in presets:
        return presets[cron]
    parts = cron.split(" ")
    if len(parts) != 5:
        return None
    minute, hour, dom, month, dow = parts
    if month != "*":
        return None
    if hour == "*" and dom == "*" and dow == "*":
        if minute == "*":
            return "Every minute"
        if minute.startswith("*/") and minute[2:].isdigit():
            return f"Every {int(minute[2:])} minutes"
        if minute.isdigit():
            return "Every hour"
        return None
    if hour.startswith("*/") and hour[2:].isdigit() and dom == "*" and dow == "*" and minute.isdigit():
        return f"Every {int(hour[2:])} hours"
    at = _time(minute, hour)
    if at is None:
        return None
    if dom == "*" and dow == "*":
        return f"Every day at {at}"
    if dom == "*" and dow in ("1-5", "MON-FRI", "mon-fri"):
        return f"Every weekday at {at}"
    if dom == "*" and dow.isdigit() and 0 <= int(dow) <= 7:
        return f"Every {_DAYS[int(dow) % 7]} at {at}"
    if dow == "*" and dom.isdigit():
        n = int(dom)
        suffix = "th" if 10 <= n % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
        return f"On the {n}{suffix} of every month at {at}"
    return None


def _schedule_in(config: Any) -> str | None:
    if not isinstance(config, dict):
        return None
    for key in _SCHEDULE_KEYS:
        value = config.get(key)
        if isinstance(value, dict):
            value = value.get("cron_schedule") or value.get("cron")
        if isinstance(value, str) and value.strip():
            return cron_to_words(value) or f"On schedule {value.strip()}"
    return None


def schedule_phrase(picks: Iterable[Any]) -> str | None:
    """The first schedule any pick sets, in plain words."""
    for p in picks:
        if _get(p, "action", "add") == "remove":
            continue
        found = _schedule_in(_get(p, "config", {}))
        if found:
            return found
    return None


def _get(pick: Any, key: str, default: Any = None) -> Any:
    if isinstance(pick, dict):
        return pick.get(key, default) if pick.get(key) is not None else default
    value = getattr(pick, key, default)
    return default if value is None else value


def _join(items: list[str]) -> str:
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


def step_phrase(pick: Any, components_by_id: dict[str, dict[str, Any]] | None = None) -> str:
    """One pick in a few words: "CSV File Reader (sales)", "change orders_clean", "remove old_report"."""
    action = _get(pick, "action", "add")
    asset = str(_get(pick, "asset_name", "") or "")
    if action == "remove":
        return f"remove {asset}" if asset else "remove an asset"
    if action == "edit":
        return f"change {asset}" if asset else "change an asset"
    name = str(_get(pick, "display_name", "") or "") or display_name(str(_get(pick, "component_type", "")), components_by_id)
    return f"{name} ({asset})" if asset else name


def fallback_summary(picks: list[Any], components_by_id: dict[str, dict[str, Any]] | None = None) -> str:
    """A deterministic summary from the picks alone, used when the planner gave none."""
    if not picks:
        return ""
    steps = [step_phrase(p, components_by_id) for p in picks]
    shown = steps if len(steps) <= 5 else [*steps[:4], f"{len(steps) - 4} more steps"]
    body = _join(shown)
    when = schedule_phrase(picks)
    if when:
        text = f"{when}: {body}."
    else:
        text = f"{len(steps)} step{'' if len(steps) == 1 else 's'}: {body}."
    return clean_summary(text[:1].upper() + text[1:])


def summary_for(raw: Any, picks: list[Any], components_by_id: dict[str, dict[str, Any]] | None = None) -> str:
    """The planner's summary when it gave one, otherwise the fallback. Without picks it is the answer to a question
    about the project, kept whole; "" when the planner wrote none, as when it only asks something back."""
    if not picks:
        answer = raw.strip() if isinstance(raw, str) else ""
        return answer if len(answer) <= MAX_ANSWER_CHARS else answer[: MAX_ANSWER_CHARS - 1].rstrip() + "…"
    return clean_summary(raw) or fallback_summary(picks, components_by_id)
