"""What the planner should know before it draws an agent: the AI this project already uses, and how a person's yes is built.

Asked for "write a careful reply for me to approve", the planner made one step per row with nothing that waits for a
person, and then asked which AI to use although the project had one with its key saved."""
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


def wants_approval(task: str) -> bool:
    return bool(_APPROVAL.search(task or ""))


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
    """(model, key name) this project's steps use most, else the one AI whose key is saved. None: it has to be asked."""
    used = [pair for doc in _definitions(project_dir) for pair in _pairs(doc["attributes"])]
    if used:
        model, key = max(dict.fromkeys(used), key=used.count)
        return current_model(model), key
    keys = [k for k in FIRST_MODELS if k in saved_keys(project_dir)]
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


def planner_note(task: str, project_dir: Path | None) -> str:
    parts = []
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
            "List every step in `outputs.assets`, the approve step too.")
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
