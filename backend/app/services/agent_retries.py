"""Letting Dagster try an agent again by itself: the retry settings of the library's agent."""
from pathlib import Path
from typing import Any

SETTING = "retry_policy_max_retries"
# Half a minute, then a minute: long enough for a busy AI provider.
BY_DEFAULT = {SETTING: 2, "retry_policy_delay_seconds": 30, "retry_policy_backoff": "exponential"}
# Doing one of these again only asks an AI again. A step with tools goes on after the last thing it finished.
_HARMLESS = {"llm_call", "route", "conditional_route", "debate", "critique_loop", "synthesize", "tool_use_loop", "extract", "classify", "reduce",
             "self_reflect", "filter", "group", "verify", "eval", "best_of_n", "cascade", "plan", "decide", "approve", "map", "sub_pipeline"}


def can(folder: Path) -> bool:
    """This project's component library has the setting."""
    from ..api.templates_registry import installed_component_schema_props
    return SETTING in (installed_component_schema_props(folder, "agentic_pipeline", None) or {})


def _ops(value: Any) -> list[str]:
    if isinstance(value, dict):
        return ([value["op"]] if isinstance(value.get("op"), str) else []) + [o for v in value.values() for o in _ops(v)]
    return [o for v in value for o in _ops(v)] if isinstance(value, list) else []


def done_twice(attributes: dict[str, Any]) -> list[str]:
    """Its steps that would do all of their work again, and may send or change something."""
    steps = attributes.get("steps")
    return [str(s.get("id") or s.get("op")) for s in (steps if isinstance(steps, list) else []) if isinstance(s, dict) and set(_ops(s)) - _HARMLESS]


def for_a_new_one(folder: Path, attributes: dict[str, Any]) -> dict[str, Any]:
    """A new agent's settings, with retries when they can do no harm and nobody chose."""
    if SETTING in attributes or not attributes.get("steps") or done_twice(attributes) or not can(folder):
        return attributes
    return {**attributes, **BY_DEFAULT}
