"""Scout: find the right components out of the whole catalog before Genie plans.

Genie's keyword prefilter keeps ~200 of ~1,500 components, ranked by words in common with the ask. That works when the
ask names a vendor and misses when it describes a capability ("mask PII columns", "pull text out of scanned invoices").
The DCC Agent avoids this by showing its model the entire catalog. This does the same in one cheap call: the model sees
every component Genie is allowed to plan (id and name only, ~15k tokens, identical on every request so it caches) and
returns the ones that fit. Those are added to the planner's catalog with their real schemas. Any failure falls back to
the keyword prefilter alone.
"""

from __future__ import annotations

import os
from typing import Any, Awaitable, Callable

from . import genie_service

MAX_PICKS = 12
SCOUT_MODELS = {"anthropic": "claude-haiku-5-5", "openai": "gpt-4o-mini"}

SYSTEM_PROMPT = """You find components for a data-engineering request. Below is the full list of components, one per line \
as `id | name`. Read the request and call select_components with the ids of the components that could be part of \
the answer. First break the request into its stages (source, each transformation, quality check, enrichment, destination), \
then pick candidates for EACH stage, so no stage is left without a candidate. A component that already covers several \
stages (for example an ingestion with a built-in destination) is better than several small ones.

- Choose only ids that appear in the list. Never invent one.
- Prefer a vendor-specific component when the request names a vendor.
- Include a component when a close alternative might be better, up to the limit; a downstream planner makes the final choice.
- Return the best {n} at most, most relevant first. Return an empty list only if nothing fits."""

SELECT_TOOL = {
    "name": "select_components",
    "description": "Return the ids of the components relevant to the request.",
    "input_schema": {
        "type": "object",
        "properties": {"component_ids": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_PICKS}},
        "required": ["component_ids"],
    },
}


def plannable(components: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """What Genie may plan: not hidden, and an asset-producing category (resources, sensors, checks, jobs... are other flows)."""
    return [
        c for c in components
        if c.get("id") and c["id"] not in genie_service._HIDDEN_COMPONENT_IDS and c.get("category") not in genie_service._NON_ASSET_CATEGORIES
    ]


def catalog_text(components: list[dict[str, Any]]) -> str:
    return "\n".join(f"{c['id']} | {c.get('name') or c['id']}" for c in sorted(plannable(components), key=lambda x: x["id"]))


def valid_ids(raw: Any, components: list[dict[str, Any]]) -> list[str]:
    """The model's ids, in order, de-duplicated, limited to real plannable components."""
    known = {c["id"] for c in plannable(components)}
    seen: list[str] = []
    for i in raw if isinstance(raw, list) else []:
        if isinstance(i, str) and i in known and i not in seen:
            seen.append(i)
    return seen[:MAX_PICKS]


async def scout(
    task: str,
    components: list[dict[str, Any]],
    provider: str,
    *,
    post: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
) -> list[str]:
    """Component ids worth showing the planner. Never raises: returns [] if anything goes wrong."""
    try:
        from .ingestion_assistant import _model_post  # lazy: it imports genie_service, which imports this module

        send = post or (lambda body: _model_post(body, provider))
        data = await send({
            "model": os.getenv("DESIGNER_SCOUT_MODEL") or SCOUT_MODELS[provider],
            "max_tokens": 600,
            "system": [
                {"type": "text", "text": SYSTEM_PROMPT.format(n=MAX_PICKS)},
                {"type": "text", "text": "COMPONENTS (id | name):\n" + catalog_text(components), "cache_control": {"type": "ephemeral"}},
            ],
            "tools": [SELECT_TOOL],
            "tool_choice": {"type": "auto"},
            "messages": [{"role": "user", "content": f"Request:\n{task}"}],
        })
        for block in data.get("content") or []:
            if block.get("type") == "tool_use" and block.get("name") == "select_components":
                return valid_ids((block.get("input") or {}).get("component_ids"), components)
    except Exception as e:  # noqa: BLE001 -- retrieval is an enhancement; the keyword prefilter still works without it
        print(f"[genie-scout] skipped: {type(e).__name__}: {str(e)[:120]}", flush=True)
    return []
