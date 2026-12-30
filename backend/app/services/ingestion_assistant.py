"""Describe-to-fill for the ingestion wizard.

Given a sentence ("pull Stripe invoices into Snowflake, daily"), pick the right ingestion component from the community
catalog and pre-fill the non-secret fields from that component's real schema.

Adapted from the DCC Agent on the community-components site: the model sees the whole (compact) catalog, must read a
component's real schema before it answers, and returns its answer through a tool call. Everything it returns is checked
against the schema here, so a guessed field name or a pasted credential never reaches the form.
"""

from __future__ import annotations

import json
import os
import re
from typing import Any, Awaitable, Callable

import httpx

from . import genie_service
from .genie_service import GenieError

DEFAULT_MODEL = "claude-sonnet-5-5"
MAX_TURNS = 8
DATA_CATEGORIES = {"ingestion", "source"}

_SECRET_NAME = re.compile(r"(password|secret|token|api_?key|private_key|credential|passphrase)", re.IGNORECASE)
_ENV_TEMPLATE = re.compile(r"^\s*\{\{\s*env\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}\s*$")

SYSTEM_PROMPT = """You help someone start a data ingestion in Dagster Designer. They describe, in a sentence or two, what \
they want to load and where. You pick the ONE best ingestion component from the catalog and pre-fill the form.

How to work:
1. Read the catalog below and pick the component that names the source system they mention. Prefer the vendor-specific \
`*_ingestion` component over a generic reader. Never invent a component id: only ids from the catalog are valid.
2. Call fetch_component_schema(component_id) BEFORE you answer. Field names in your answer must be ones that schema \
lists; guessed names are discarded.
3. Fill only what the person actually told you or what follows directly from it: asset_name, a destination if they named \
one (use the schema's enum value), a dataset/schema name, tables or resources to load, folder or path, schedule-like \
choices. Leave everything else out; the form has defaults and will ask for the rest. Never invent a value the person did not \
state (no placeholder paths, hosts or names): an empty field is better than a guessed one.
4. NEVER fill passwords, tokens, API keys or any credential, even if the person typed one. The form collects those as \
environment variables. Mention in needs_from_user that they will be asked for it.
5. asset_name: lowercase letters, digits and underscores, short and descriptive.
6. If nothing in the catalog fits, call answer with component_id set to "" and explain in summary.

Every turn you MUST call exactly one tool. When you are done, call answer."""

FETCH_SCHEMA_TOOL = {
    "name": "fetch_component_schema",
    "description": "Fetch a component's real field list (names, types, required flags, allowed values, defaults).",
    "input_schema": {
        "type": "object",
        "properties": {"component_id": {"type": "string", "description": "An id from the catalog."}},
        "required": ["component_id"],
    },
}

ANSWER_TOOL = {
    "name": "answer",
    "description": "Return the chosen component and the pre-filled, non-secret attributes.",
    "input_schema": {
        "type": "object",
        "properties": {
            "component_id": {"type": "string", "description": "Catalog id, or empty if nothing fits."},
            "asset_name": {"type": "string"},
            "attributes": {"type": "object", "description": "Field name -> value. Only fields from the fetched schema."},
            "summary": {"type": "string", "description": "One sentence: what was picked and why."},
            "assumptions": {"type": "array", "items": {"type": "string"}},
            "needs_from_user": {"type": "array", "items": {"type": "string"}, "description": "Things you could not fill, e.g. credentials."},
        },
        "required": ["component_id", "summary"],
    },
}


# ── catalog ────────────────────────────────────────────────────────────────────────────────────
def data_components(components: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The ingestion/source components, hiding `X_to_database_asset` when a newer `X_ingestion` exists."""
    pool = [c for c in components if (c.get("category") or "").lower() in DATA_CATEGORIES and c.get("id")]
    ids = {c["id"] for c in pool}
    return [
        c for c in pool
        if not (c["id"].endswith("_to_database_asset") and f"{c['id'][: -len('_to_database_asset')]}_ingestion" in ids)
    ]


def catalog_lines(components: list[dict[str, Any]]) -> str:
    out = []
    for c in sorted(components, key=lambda x: x["id"]):
        desc = " ".join(str(c.get("description") or "").split())[:110]
        out.append(f"{c['id']} | {c.get('name') or c['id']} | {desc}")
    return "\n".join(out)


# ── schema ─────────────────────────────────────────────────────────────────────────────────────
def schema_fields(schema: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    """Field specs from either the JSON-Schema (`properties`) or the registry (`attributes`) layout."""
    if not isinstance(schema, dict):
        return {}
    raw = schema.get("properties") or schema.get("attributes") or {}
    return {k: v for k, v in raw.items() if isinstance(v, dict)}


def is_secret_field(name: str, spec: dict[str, Any]) -> bool:
    if name.endswith("_env_var") or name.endswith("_env"):
        return False  # holds the NAME of a variable, not a secret
    return bool(_SECRET_NAME.search(name)) or spec.get("ui:widget") == "password" or spec.get("format") == "password"


def render_schema(component_id: str, schema: dict[str, Any] | None) -> str:
    fields = schema_fields(schema)
    if not fields:
        return f"[no schema available for {component_id}]"
    required_list = set((schema or {}).get("required") or []) if isinstance((schema or {}).get("required"), list) else set()
    lines = [f"Fields of {component_id}:"]
    for name, spec in fields.items():
        bits = [spec.get("type") or "string"]
        if spec.get("required") is True or name in required_list:
            bits.append("required")
        if isinstance(spec.get("enum"), list) and spec["enum"]:
            bits.append("one of: " + ", ".join(map(str, spec["enum"][:14])))
        if spec.get("default") is not None:
            bits.append(f"default {spec['default']!r}")
        if is_secret_field(name, spec):
            bits.append("SECRET - do not fill")
        desc = " ".join(str(spec.get("description") or "").split())[:100]
        lines.append(f"- {name} ({'; '.join(bits)}){': ' + desc if desc else ''}")
    return "\n".join(lines)


def clean_answer(answer: dict[str, Any], schema: dict[str, Any] | None) -> tuple[dict[str, Any], list[str]]:
    """Keep only attributes the schema knows, drop credentials, check enums. Returns (attributes, dropped notes)."""
    fields = schema_fields(schema)
    kept: dict[str, Any] = {}
    dropped: list[str] = []
    for name, value in (answer.get("attributes") or {}).items():
        spec = fields.get(name)
        if name == "asset_name":
            continue  # carried separately
        if spec is None:
            dropped.append(f"{name}: not a field of this component")
        elif is_secret_field(name, spec) and not (isinstance(value, str) and _ENV_TEMPLATE.match(value)):
            dropped.append(f"{name}: credentials are collected as environment variables")
        elif isinstance(spec.get("enum"), list) and spec["enum"] and value not in spec["enum"]:
            dropped.append(f"{name}: {value!r} is not one of the allowed values")
        elif value in (None, "", [], {}):
            continue
        else:
            kept[name] = value
    return kept, dropped


def sanitize_asset_name(raw: str) -> str:
    name = re.sub(r"[^a-z0-9_]+", "_", str(raw or "").lower()).strip("_")
    return re.sub(r"_+", "_", name)[:60]


# ── model call ─────────────────────────────────────────────────────────────────────────────────
PostFn = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


def _to_openai_messages(system: list[dict[str, Any]], messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Anthropic-shaped system/messages -> OpenAI chat messages (tool_use -> tool_calls, tool_result -> tool role)."""
    out: list[dict[str, Any]] = [{"role": "system", "content": "\n\n".join(b["text"] for b in system)}]
    for m in messages:
        content = m["content"]
        if isinstance(content, str):
            out.append({"role": m["role"], "content": content})
        elif m["role"] == "assistant":
            text = "".join(b.get("text", "") for b in content if b.get("type") == "text")
            calls = [
                {"id": b["id"], "type": "function", "function": {"name": b["name"], "arguments": json.dumps(b.get("input") or {})}}
                for b in content if b.get("type") == "tool_use"
            ]
            msg: dict[str, Any] = {"role": "assistant", "content": text or None}
            if calls:
                msg["tool_calls"] = calls
            out.append(msg)
        else:
            for b in content:
                if b.get("type") == "tool_result":
                    out.append({"role": "tool", "tool_call_id": b["tool_use_id"], "content": str(b.get("content") or "")})
                elif b.get("type") == "text":
                    out.append({"role": "user", "content": b["text"]})
    return out


def _from_openai_response(data: dict[str, Any]) -> dict[str, Any]:
    msg = ((data.get("choices") or [{}])[0]).get("message") or {}
    blocks: list[dict[str, Any]] = []
    if msg.get("content"):
        blocks.append({"type": "text", "text": msg["content"]})
    for call in msg.get("tool_calls") or []:
        fn = call.get("function") or {}
        try:
            args = json.loads(fn.get("arguments") or "{}")
        except json.JSONDecodeError:
            args = {}
        blocks.append({"type": "tool_use", "id": call.get("id") or fn.get("name", "call"), "name": fn.get("name"), "input": args})
    return {"content": blocks}


def pick_provider() -> tuple[str, str]:
    """(provider, default model): the person's own Claude sign-in when it's on, then Claude with a key, then OpenAI."""
    from . import claude_code_llm

    if claude_code_llm.preferred():
        return "claude-code", "claude-code"
    if os.getenv("ANTHROPIC_API_KEY"):
        return "anthropic", os.getenv("DESIGNER_ASSISTANT_MODEL") or DEFAULT_MODEL
    if os.getenv("OPENAI_API_KEY"):
        return "openai", os.getenv("DESIGNER_ASSISTANT_MODEL") or genie_service.DEFAULT_MODEL
    if claude_code_llm.available():
        return "claude-code", "claude-code"
    raise GenieError("Describe-to-fill needs an AI key. Add an Anthropic or OpenAI key (or turn on Claude Code, Codex or Mistral Vibe) under AI settings, or pick a source from the list.")


async def _model_post(body: dict[str, Any], provider: str | None = None) -> dict[str, Any]:
    """Send one turn to a provider (default: whichever key is configured); always return Anthropic-shaped content blocks."""
    provider = provider or pick_provider()[0]
    if provider == "claude-code":
        from . import claude_code_llm

        # The assistant always answers through a tool (fetch_schema or answer), so make Claude Code do the same.
        return await claude_code_llm.messages_response({**body, "tool_choice": {"type": "any"}})
    async with httpx.AsyncClient(timeout=90.0) as client:
        if provider == "anthropic":
            headers = {"x-api-key": os.environ["ANTHROPIC_API_KEY"], "anthropic-version": "2023-06-01", "content-type": "application/json"}
            if os.getenv("ANTHROPIC_WORKSPACE_ID"):
                headers["anthropic-workspace-id"] = os.environ["ANTHROPIC_WORKSPACE_ID"]
            r = await genie_service._post_with_retry(client, "https://api.anthropic.com/v1/messages", headers=headers, json_body=body)
            name = "Anthropic"
        else:
            oa_body = {
                "model": body["model"],
                "messages": _to_openai_messages(body["system"], body["messages"]),
                "tools": [{"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["input_schema"]}} for t in body["tools"]],
                "tool_choice": "required",
            }
            headers = {"Authorization": f"Bearer {os.environ['OPENAI_API_KEY']}", "content-type": "application/json"}
            r = await genie_service._post_with_retry(client, "https://api.openai.com/v1/chat/completions", headers=headers, json_body=oa_body)
            name = "OpenAI"
    if r.status_code == 429:
        raise GenieError(f"{name} is rate-limiting this API key right now. Wait a few seconds and try again.")
    if r.status_code != 200:
        raise GenieError(genie_service._friendly_provider_error(name, r.status_code, r.text))
    return _from_openai_response(r.json()) if name == "OpenAI" else r.json()


async def fill(
    description: str,
    *,
    model: str | None = None,
    post: PostFn | None = None,
    components: list[dict[str, Any]] | None = None,
    fetch_schema: Callable[[str], Awaitable[dict[str, Any] | None]] | None = None,
) -> dict[str, Any]:
    """Pick a component and pre-fill it. `post`, `components` and `fetch_schema` are injectable for tests."""
    description = (description or "").strip()
    if not description:
        raise GenieError("Describe what you want to load.")
    post = post or _model_post
    if post is _model_post and model and model.split(":", 1)[0] == "claude-code":
        post = lambda body: _model_post(body, "claude-code")  # noqa: E731 -- the person picked Claude Code explicitly
    if components is None:
        components = (await genie_service.fetch_manifest()).get("components", [])
    pool = data_components(components)
    by_id = {c["id"]: c for c in pool}

    async def default_fetch(cid: str) -> dict[str, Any] | None:
        url = (by_id.get(cid) or {}).get("schema_url")
        return await genie_service._fetch_schema(url) if url else None

    fetch_schema = fetch_schema or default_fetch
    schemas: dict[str, dict[str, Any] | None] = {}

    messages: list[dict[str, Any]] = [{"role": "user", "content": f"What I want to do:\n{description}"}]
    system = [
        {"type": "text", "text": SYSTEM_PROMPT},
        {"type": "text", "text": "CATALOG (id | name | description):\n" + catalog_lines(pool), "cache_control": {"type": "ephemeral"}},
    ]

    for _ in range(MAX_TURNS):
        data = await post({
            "model": model or (pick_provider()[1] if post is _model_post else DEFAULT_MODEL),
            "max_tokens": 16000,
            "system": system,
            "tools": [FETCH_SCHEMA_TOOL, ANSWER_TOOL],
            "tool_choice": {"type": "auto"},
            "messages": messages,
        })
        blocks = data.get("content") or []
        calls = [b for b in blocks if b.get("type") == "tool_use"]
        if not calls:
            raise GenieError("The assistant didn't return an answer. Try rephrasing, or pick a source from the list.")
        messages.append({"role": "assistant", "content": blocks})

        results = []
        for call in calls:
            name, args = call.get("name"), call.get("input") or {}
            if name == "answer":
                return await _finish(args, by_id, schemas, fetch_schema)
            if name == "fetch_component_schema":
                cid = str(args.get("component_id") or "")
                if cid not in by_id:
                    text = f"[error: '{cid}' is not in the catalog. Pick an id from the catalog.]"
                else:
                    if cid not in schemas:
                        schemas[cid] = await fetch_schema(cid)
                    text = render_schema(cid, schemas[cid])
            else:
                text = f"[error: unknown tool {name}]"
            results.append({"type": "tool_result", "tool_use_id": call["id"], "content": text})
        messages.append({"role": "user", "content": results})

    raise GenieError("The assistant took too many steps. Try rephrasing, or pick a source from the list.")


async def _finish(args: dict[str, Any], by_id, schemas, fetch_schema) -> dict[str, Any]:
    cid = str(args.get("component_id") or "")
    base = {
        "summary": str(args.get("summary") or ""),
        "assumptions": [str(a) for a in args.get("assumptions") or []],
        "needs_from_user": [str(a) for a in args.get("needs_from_user") or []],
    }
    if not cid:
        return {**base, "component_id": "", "asset_name": "", "attributes": {}, "dropped": []}
    if cid not in by_id:
        raise GenieError(f"The assistant suggested '{cid}', which isn't an ingestion component here. Pick a source from the list.")
    if cid not in schemas:
        schemas[cid] = await fetch_schema(cid)
    attributes, dropped = clean_answer(args, schemas[cid])
    return {
        **base,
        "component_id": cid,
        "asset_name": sanitize_asset_name(args.get("asset_name") or ""),
        "attributes": attributes,
        "dropped": dropped,
    }
