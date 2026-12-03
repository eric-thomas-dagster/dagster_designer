"""Scout: find the right components out of the whole catalog before Genie plans.

Genie's keyword prefilter keeps ~200 of ~1,500 components, ranked by words in common with the ask. That works when the
ask names a vendor and misses when it describes a capability ("mask PII columns", "pull text out of scanned invoices").
The DCC Agent avoids this by showing its model the entire catalog. This does the same in one cheap call: the model sees
every component Genie is allowed to plan (id and name only, ~15k tokens, identical on every request so it caches) and
returns the ones that fit. Those are added to the planner's catalog with their real schemas. Any failure falls back to
the keyword prefilter alone.
"""

from __future__ import annotations

import math
import os
import re
from typing import Any, Awaitable, Callable

from . import genie_service

MAX_PICKS = 12
SCOUT_MODELS = {"anthropic": "claude-haiku-5-5", "openai": "gpt-5.4-mini"}

SYSTEM_PROMPT = """You find components for a data-engineering request. Below is the full list of components, one per line \
as `id | name`. Names alone can mislead, so use search_components (short keyword queries, one per stage) to read descriptions and validation tiers before choosing; prefer `live`-validated components when two fit equally. Then call select_components with the ids of the components that could be part of \
the answer. First break the request into its stages (source, each transformation, quality check, enrichment, destination), \
then pick candidates for EACH stage, so no stage is left without a candidate. A component that already covers several \
stages (for example an ingestion with a built-in destination) is better than several small ones.

- For multi-step work include the whole-pipeline components (polars_pipeline, pandas_pipeline, pyspark_pipeline, warehouse_pipeline, snowpark_pipeline, ml_pipeline, agentic_pipeline, context_engineering_pipeline, rag_pipeline) when the request chains three or more steps, trains or predicts, builds a knowledge base, or involves agent-style reasoning.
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


_WEIGHTS = (("id", 8), ("keywords", 6), ("name", 5), ("tags", 4), ("hints", 3), ("description", 1))


def _fields(c: dict[str, Any]) -> dict[str, str]:
    hints = c.get("agent_hints") or {}
    hint_text = " ".join(str(v) for v in hints.values()) if isinstance(hints, dict) else ""
    return {
        "id": (c.get("id") or "").replace("_", " ").lower(),
        "keywords": " ".join(map(str, c.get("keywords") or [])).lower(),
        "name": (c.get("name") or "").lower(),
        "tags": " ".join(map(str, c.get("tags") or [])).lower(),
        "hints": hint_text.lower(),
        "description": (c.get("description") or "").lower(),
    }


def _stem(w: str) -> str:
    for suffix in ("ing", "es", "ed", "s"):  # "customers" and "customer" meet
        if len(w) > len(suffix) + 3 and w.endswith(suffix):
            return w[: -len(suffix)]
    return w


def search_components(components: list[dict[str, Any]], query: str, limit: int = 8) -> list[dict[str, Any]]:
    """Field-weighted search (id > keywords > name > tags > agent_hints > description), like the `dagster-component search` CLI.

    Each query word counts by how rare it is across the catalog (so "customer" matters less than "dedup"), by the best
    field it hits, and live-validated components win ties.
    """
    words = list(dict.fromkeys(_stem(w) for w in re.findall(r"[a-z0-9]+", query.lower()) if len(w) >= 2))
    if not words:
        return []
    pool = [(c, _fields(c)) for c in plannable(components)]
    blobs = [" ".join(f.values()) for _, f in pool]
    idf = {w: math.log((len(pool) + 1) / (1 + sum(1 for b in blobs if w in b))) for w in words}
    scored: list[tuple[float, dict[str, Any]]] = []
    for c, f in pool:
        total = 0.0
        for w in words:
            best = max((weight for name, weight in _WEIGHTS if w in f[name]), default=0)
            total += idf[w] * best
        if total:
            total += 0.5 if (c.get("validation") or {}).get("level") == "live" else 0
            scored.append((total, c))
    scored.sort(key=lambda t: (-t[0], t[1]["id"]))
    return [c for _, c in scored[:limit]]


def result_line(c: dict[str, Any]) -> str:
    tier = (c.get("validation") or {}).get("level")
    desc = " ".join((c.get("description") or "").split())[:160]
    return f"{c['id']} | {c.get('name') or c['id']} | {c.get('category')}{' | ' + tier if tier else ''} | {desc}"


def valid_ids(raw: Any, components: list[dict[str, Any]]) -> list[str]:
    """The model's ids, in order, de-duplicated, limited to real plannable components."""
    known = {c["id"] for c in plannable(components)}
    seen: list[str] = []
    for i in raw if isinstance(raw, list) else []:
        if isinstance(i, str) and i in known and i not in seen:
            seen.append(i)
    return seen[:MAX_PICKS]


MAX_TURNS = 5

SEARCH_TOOL = {
    "name": "search_components",
    "description": "Search the catalog by capability, vendor or format. Returns id | name | category | validation | description. "
    "Search once per stage of the request, with short keyword queries (\"pdf text\", \"snowflake load\").",
    "input_schema": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
}


async def scout(
    task: str,
    components: list[dict[str, Any]],
    provider: str,
    *,
    post: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
) -> list[str]:
    """Component ids worth showing the planner. Never raises: returns [] if anything goes wrong.

    A short loop: the model may call search_components (several times, once per stage) and ends with select_components.
    """
    try:
        from .ingestion_assistant import _model_post  # lazy: it imports genie_service, which imports this module

        send = post or (lambda body: _model_post(body, provider))
        system = [
            {"type": "text", "text": SYSTEM_PROMPT.format(n=MAX_PICKS)},
            {"type": "text", "text": "COMPONENTS (id | name):\n" + catalog_text(components), "cache_control": {"type": "ephemeral"}},
        ]
        messages: list[dict[str, Any]] = [{"role": "user", "content": f"Request:\n{task}"}]
        for turn in range(MAX_TURNS):
            last = turn == MAX_TURNS - 1
            data = await send({
                "model": os.getenv("DESIGNER_SCOUT_MODEL") or SCOUT_MODELS[provider],
                "max_tokens": 700,
                "system": system,
                "tools": [SELECT_TOOL] if last else [SEARCH_TOOL, SELECT_TOOL],
                "tool_choice": {"type": "auto"},
                "messages": messages,
            })
            blocks = data.get("content") or []
            for block in blocks:
                if block.get("type") == "tool_use" and block.get("name") == "select_components":
                    return valid_ids((block.get("input") or {}).get("component_ids"), components)
            calls = [b for b in blocks if b.get("type") == "tool_use" and b.get("name") == "search_components"]
            if not calls:
                break
            messages.append({"role": "assistant", "content": blocks})
            results = []
            for call in calls:
                found = search_components(components, str((call.get("input") or {}).get("query") or ""))
                results.append({"type": "tool_result", "tool_use_id": call["id"], "content": "\n".join(result_line(c) for c in found) or "No matches."})
            messages.append({"role": "user", "content": results})
    except Exception as e:  # noqa: BLE001 -- retrieval is an enhancement; the keyword prefilter still works without it
        print(f"[genie-scout] skipped: {type(e).__name__}: {str(e)[:120]}", flush=True)
    return []
