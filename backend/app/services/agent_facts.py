"""What the planner should know before it draws an agent: the AI this project already uses, and how a person's yes is built.

Asked for "write a careful reply for me to approve", the planner made one step per row with nothing that waits for a
person, and then asked which AI to use although the project had one with its key saved."""
import os
import re
from pathlib import Path
from typing import Any, Iterator

import yaml

# A saved key, and the model to start with when no step in the project names one yet.
FIRST_MODELS = {
    "ANTHROPIC_API_KEY": "claude-opus-5-6", "OPENAI_API_KEY": "gpt-5.4-mini", "GEMINI_API_KEY": "gemini/gemini-3.8-flash",
    "MISTRAL_API_KEY": "mistral/mistral-large-latest", "XAI_API_KEY": "xai/grok-4.7",
}
# Gemini names Google has shut down or sends on to another model; the same list as RETIRED_GEMINI in frontend/src/lib/aiModels.ts.
_RETIRED_GEMINI = re.compile(
    r"(gemini/|google/|models/)?gemini-(1\.\d.*|2\.0-.*|pro|pro-vision|2\.5-(pro|flash)|2\.5-flash-preview-09-2025|3-pro-preview|3\.1-flash-lite-preview|4-argon)")
# The choices when a plan has to ask.
AI_CHOICES = ["Claude (Anthropic)", "GPT-5.4 mini (OpenAI)", "Mistral", "Gemini (Google)", "Grok (xAI)", "Something else"]
_APPROVAL = re.compile(
    r"\b(approv\w*|sign[- ]?off|human in the loop|(check|review|confirm|ok(ay)?) (it|them|each|every\w*|this) (first|before)"
    r"|(ask|wait for) (me|us|a person|someone|somebody)|before (it|they|anything) (is|are|goes?|gets?) (sent|out|posted|published))\b", re.I)
_LATER = ("partition_type", "partition_start", "partition_timezone", "partition_end_offset", "partition_values", "dynamic_partition_name")


_TIMED = re.compile(
    r"\b((every|each) (single )?(\w+ )?(day|night|morning|afternoon|evening|hour|week|weekday|month|quarter|(mon|tues|wednes|thurs|fri|satur|sun)day)s?"
    r"|hourly|daily|nightly|weekly|monthly|on (mon|tues|wednes|thurs|fri|satur|sun)days)\b", re.I)


def wants_approval(task: str) -> bool:
    return bool(_APPROVAL.search(task or ""))


def names_a_time(task: str) -> bool:
    return bool(_TIMED.search(task or ""))


def asked_for(task: str) -> set[str]:
    """Components a request can't do without, whatever its other words."""
    return {c for c, asked in (("cron_schedule", names_a_time(task)), ("agentic_pipeline", wants_approval(task))) if asked}


def _definitions(project_dir: Path | None) -> Iterator[dict[str, Any]]:
    for path in sorted(project_dir.glob("src/*/defs/**/defs.yaml")) if project_dir else []:
        try:
            for doc in yaml.safe_load_all(path.read_text(encoding="utf-8")):
                if isinstance(doc, dict) and isinstance(doc.get("attributes"), dict):
                    yield doc
        except (OSError, ValueError, yaml.YAMLError):
            continue


def _pairs(node: Any) -> Iterator[tuple[str, str]]:
    if isinstance(node, dict):
        model, key = node.get("model"), node.get("api_key_env_var")
        if isinstance(model, str) and isinstance(key, str) and model and key and "TODO" not in (model + key).upper():
            yield model, key
        for v in node.values():
            yield from _pairs(v)
    elif isinstance(node, list):
        for v in node:
            yield from _pairs(v)


def saved_keys(project_dir: Path | None) -> set[str]:
    """Names (never values) of the keys in the project's .env that have something in them."""
    try:
        lines = (project_dir / ".env").read_text(encoding="utf-8-sig").splitlines() if project_dir else []
    except (OSError, ValueError):
        return set()
    found = (re.match(r"\s*(?:export\s+)?(\w+)\s*=\s*(.*)$", line) for line in lines)
    return {m.group(1) for m in found if m and m.group(2).strip().strip("'\"")}


def current_model(model: str) -> str:
    """The same model, or the one to use now when Google has retired it. For new steps only: the ones there keep theirs."""
    retired = _RETIRED_GEMINI.fullmatch(model.strip())
    return (retired.group(1) or "") + FIRST_MODELS["GEMINI_API_KEY"].removeprefix("gemini/") if retired else model


def project_ai(project_dir: Path | None) -> tuple[str, str] | None:
    """(model, key name) this project's steps use most, else the one AI whose key is saved. A project with no key of its own gets
    the one saved in Designer, which its runs get too. None: it has to be asked."""
    used = [pair for doc in _definitions(project_dir) for pair in _pairs(doc["attributes"])]
    if used:
        model, key = max(dict.fromkeys(used), key=used.count)
        return current_model(model), key
    keys = [k for k in FIRST_MODELS if k in saved_keys(project_dir)]
    if not keys:
        keys = [k for k in FIRST_MODELS if (os.getenv(k) or "").strip()][:1]
    return (FIRST_MODELS[keys[0]], keys[0]) if len(keys) == 1 else None


def kept_apart(project_dir: Path | None) -> dict[str, dict[str, Any]]:
    """The assets kept per day (or per other part), with those settings."""
    out = {}
    for doc in _definitions(project_dir):
        a = doc["attributes"]
        name = a.get("asset_name") or a.get("asset_name_prefix")
        if name and a.get("partition_type") not in (None, "none"):
            out[str(name)] = {k: a[k] for k in _LATER if a.get(k) is not None}
    return out


def same_days(plan: Any, project_dir: Path | None) -> None:
    """An agent that reads something kept per day is kept per day too: its run would otherwise get every day at once."""
    apart = kept_apart(project_dir)
    for p in plan.picks:
        if (p.action or "add") != "add" or p.component_type != "agentic_pipeline" or not isinstance(p.config, dict):
            continue
        source = p.config.get("source")
        reads = source.get("upstream_asset_key") if isinstance(source, dict) else None
        if reads in apart and p.config.get("partition_type") in (None, "none") and not p.config.get("partition_dimensions"):
            p.config = {**p.config, **apart[reads]}


_LOOKUPS = {
    "KnowledgeSearchServer": "searches the documents in {knowledge_base}", "HybridKnowledgeSearchServer": "searches the documents in {knowledge_base}",
    "KnowledgeGraphSearchServer": "looks up how things in {graph_name} are connected", "ContextSqlToolServer": "answers questions from database tables: {tables}",
}
AGENTS_SCOPE = "agents_pipelines"


def lookups(project_dir: Path | None) -> list[tuple[str, str]]:
    """(key, what it does) of what this project's agents can already look things up in."""
    out = []
    for doc in _definitions(project_dir):
        a, kind = doc["attributes"], str(doc.get("type", "")).rsplit(".", 1)[-1].removesuffix("Component")
        key = a.get("mcp_server_resource_key") or (a.get("resource_key") if kind == "MCPServerResource" else None)
        if not key:
            continue
        tables = ", ".join(str(t.get("table")) for t in a.get("tables") or [] if isinstance(t, dict))
        words = _LOOKUPS.get(kind, "").format(knowledge_base=a.get("knowledge_base") or "it", graph_name=a.get("graph_name") or "it", tables=tables or "all of them")
        out.append((str(key), " ".join(str(words or a.get("description") or kind).split())[:200]))
    return out


_AGENT_NOTE = """BUILDING AN AGENT (this overrides the general rules). The person is on the page that makes NEW agents and wants something that runs, and can run again.
- Always return an agent, as ONE `agentic_pipeline` pick, plus a data source only when the data isn't in the graph yet, plus a `cron_schedule` when they name a time. Not a per-row LLM component: those don't show up as an agent.
- A question ("why did sales drop?", "who should we call?") is what the agent has to find out: don't answer it in `summary`, build the agent that does. When the data can only answer it partly, build what it can and say what is missing in one assumption with needs_confirmation=true.
- When an agent in the project already does much of it, still make a new one under another name and say so in a note. Edit one only when the person names it or this conversation is about it.
- "Every morning", "weekly", "on Mondays": add a `cron_schedule` pick with cron_expression, execution_timezone and asset_keys = every asset the agent makes, each named <asset_name_prefix>_<step id>, and default_status STOPPED. Say in `summary` that it stays off until they turn it on. Never say that a schedule isn't possible.
- Ask one short clarifying_question only when two readings would give a different agent and the project doesn't settle it, never about names, models or wording.
- Pick the kind of step by the work, and keep it as small as does the job well (usually 1 to 4 steps):
  * needs facts from documents or a database -> tool_use_loop with the lookups below. Never an llm_call or map that is told to "use the help docs": it can't see them.
  * different sorts of work, or "experts" -> route, each specialist with its own instructions, and mcp_servers when it needs facts.
  * a label, or a yes or no with a reason, for each row -> map with an output_schema and output_join: records.
  * must be right -> after the text, a tool_use_loop that checks it against the lookups, corrects it and says what it changed.
  * must read well -> critique_loop: one writes, another one criticizes.
  * one decision with a reason, to act on -> decide. Two sides to weigh -> debate.
  * several earlier steps into one text -> synthesize.
- Instructions (system_prompt) say in 2 to 5 plain sentences what to do, what a good answer has in it, and what never to do or make up.
- Exact settings (add model and api_key_env_var to each AI part; nothing else is allowed unless the schema has it):
  source: {kind: upstream_asset, upstream_asset_key: <asset>}; for a question a person types at each run: {kind: literal, text: "{input}"}
  {id, op: tool_use_loop, source, system_prompt, mcp_servers: [{server_resource_key: <key>}]}
  {id, op: route, source, per_item: true, output_join: records, router: {}, specialists: [{name, description, system_prompt, mcp_servers: [{server_resource_key: <key>}]}]}  (per_item only when the source is a table)
  {id, op: map, source, system_prompt, prompt_template: "{item}", output_join: records, output_schema: {type: object, properties: {...}, required: [...]}}
  {id, op: critique_loop, source, drafter: {system_prompt}, critic: {system_prompt}, iterations: 1}
  {id, op: decide, source, system_prompt, outcomes: {<name>: <when to choose it>, ...}}
  {id, op: debate, source, proposers: [{system_prompt}, {system_prompt}], arbitrator: {system_prompt}}
  {id, op: synthesize, sources: [<step id>, ...], system_prompt}
  {id, op: llm_call, source, system_prompt}
  outputs: {assets: [<every step id>]}
  No {partition_key} unless the agent has a partition_type, and there is no placeholder for today's date: write "the last 7 days" and let the lookup work it out.
  `source` in a step is the word "source" (what the agent reads) or the id of an earlier step."""


def planner_note(task: str, project_dir: Path | None, scope: str | None = None) -> str:
    parts = []
    if scope == AGENTS_SCOPE:
        found = lookups(project_dir)
        parts.append(_AGENT_NOTE + ("\nLOOKUPS THIS PROJECT HAS (server_resource_key: what it does). Use the ones that fit, and only these:\n" + "\n".join(f"- {k}: {w}" for k, w in found)
                                    if found else "\nThis project has no lookups yet, so give no step mcp_servers. When the work needs documents or a database, say in a note that they can be added on the Connections page."))
    if ai := project_ai(project_dir):
        parts.append(f"THE AI THIS PROJECT USES: model `{ai[0]}` with api_key_env_var `{ai[1]}`. Its key is set up. Use exactly these in every step that "
                     "needs an AI, unless the person names another one. Do NOT ask which AI or provider to use.")
    if wants_approval(task):
        parts.append(
            "A PERSON HAS TO APPROVE (this overrides the per-row rules): only `agentic_pipeline` can wait for a person, so build ONE `agentic_pipeline` pick, "
            "also when it works on many rows (reviews, tickets, emails): its `llm_call` step reads all of them at once and writes one text with a part for each. "
            "Never a per-row component, a 'needs approval' column, or a separate asset per step. Read the data with "
            "`source: {kind: upstream_asset, upstream_asset_key: <the asset already in the graph>}`; don't add another file reader for data that is there. "
            "Put this step right after the text the person has to read: `{id: ask_me_first, op: approve, source: <id of that step>, mode: park, "
            "approval_dir: data/approvals/<asset_name_prefix>, on_reject: stop}`. Anything that sends or publishes comes after it. "
            "List every step in `outputs.assets`, the approve step too. What each step wrote is kept by itself: add a step that saves, sends or "
            "publishes only when the person says where it has to go, and never one that starts a program such as npx.")
        if scope != AGENTS_SCOPE and names_a_time(task):
            parts.append(
                "IT RUNS BY ITSELF AT A TIME: besides the agent, add a `cron_schedule` pick with cron_expression, execution_timezone, default_status STOPPED, "
                "and asset_keys = the file or table this plan reads plus every asset the agent makes, each named <asset_name_prefix>_<step id>. "
                "Say in `summary` that it stays off until they turn it on. Never leave the schedule for later or only mention it.")
    return "\n\n".join(parts)


def fill_ai(plan: Any, project_dir: Path | None) -> None:
    """Put the project's own AI where a new step has none, and drop the question about it when nothing else is open."""
    ai = project_ai(project_dir)
    if not ai:
        return
    todo = lambda v: v is None or v == "" or (isinstance(v, str) and v.upper().startswith("TODO"))
    left = False

    def walk(node: Any) -> Any:
        nonlocal left
        if isinstance(node, list):
            return [walk(v) for v in node]
        if not isinstance(node, dict):
            left = left or (isinstance(node, str) and node.upper().startswith("TODO"))
            return node
        node = dict(node)
        if node.get("op") in ("llm_call", "synthesize") or "model" in node:
            if todo(node.get("model")) and todo(node.get("api_key_env_var")):
                node["model"], node["api_key_env_var"] = ai
        return {k: walk(v) for k, v in node.items()}

    for p in plan.picks:
        if (p.action or "add") == "add" and p.component_type == "agentic_pipeline" and isinstance(p.config, dict) and not p.config.get("llm_resource_key"):
            p.config = {**p.config, **{k: walk(p.config[k]) for k in ("steps", "personas") if p.config.get(k)}}
        else:
            walk(p.config)
    q = plan.clarifying_question
    if q and not left and re.search(r"\b(provider|which (ai|llm|model))\b", q.question, re.I) and len(re.findall(r"\?|\band (what|which|where)\b", q.question)) == 1:
        plan.clarifying_question = None


def known_lookups(plan: Any, project_dir: Path | None) -> None:
    """Point every step at lookups the project really has: one it doesn't have keeps the whole project from loading. The planner
    wrote the reader behind a lookup (`shop_tables_reader`) for the lookup itself (`shop_tables`)."""
    have = {k for k, _ in lookups(project_dir)}
    reads = sorted(str(d["attributes"]["mcp_server_resource_key"]) for d in _definitions(project_dir)
                   if d["attributes"].get("mcp_server_resource_key") and str(d.get("type", "")).rsplit(".", 1)[-1].removesuffix("Component") in _LOOKUPS)
    also = {str(a["resource_key"]): str(a["mcp_server_resource_key"]) for a in (d["attributes"] for d in _definitions(project_dir))
            if a.get("resource_key") and a.get("mcp_server_resource_key")}
    # One that this same plan adds is there once it is applied.
    new = {str(c.get("mcp_server_resource_key") or c.get("resource_key")) for c in ((p.config or {}) for p in plan.picks) if c.get("mcp_server_resource_key") or c.get("resource_key")}

    def servers(part: Any) -> Any:
        if not isinstance(part, dict) or not isinstance(part.get("mcp_servers"), list):
            return part
        kept: list[Any] = []
        for s in part["mcp_servers"]:
            if isinstance(s, str):
                s = {"server_resource_key": s}
            if isinstance(s, dict) and s.get("server_resource_key"):
                key = also.get(s["server_resource_key"], s["server_resource_key"])
                if key not in have | new:
                    continue
                s = {**s, "server_resource_key": key}
            if s not in kept:
                kept.append(s)
        rest = {k: v for k, v in part.items() if k != "mcp_servers"}
        return {**rest, "mcp_servers": kept} if kept else rest

    def fixed(step: Any) -> Any:
        step = servers(step)
        if not isinstance(step, dict):
            return step
        if isinstance(step.get("specialists"), list):
            step = {**step, "specialists": [servers(s) for s in step["specialists"]]}
        if step.get("op") == "tool_use_loop" and not step.get("mcp_servers"):
            # It can't run with nothing to look in: what the project has that only reads, else a plain answer.
            step = {**step, "mcp_servers": [{"server_resource_key": k} for k in reads]} if reads else {
                **{k: v for k, v in step.items() if k in ("id", "source", "system_prompt", "prompt_template", "model", "api_key_env_var", "description")}, "op": "llm_call"}
        return step

    for p in plan.picks:
        if p.component_type == "agentic_pipeline" and isinstance(p.config, dict) and isinstance(p.config.get("steps"), list):
            p.config = {**p.config, "steps": [fixed(s) for s in p.config["steps"]]}
