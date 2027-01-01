"""What could be simpler in a project, for the map: steps whose rows nobody uses, the same rows read more than once, and the
step that takes most of a run. Only what the project's files and its runs show; nothing is changed from here."""
from __future__ import annotations

import copy
import json
import re
from typing import Any

import yaml

from .pipeline_recipe_service import _child, _dump, _is_data_step, _last_line, pipeline_steps, step_id

# Ops inside a step that do something besides shaping its rows.
_DOES_MORE = {"write", "check", "call_python", "call_resource", "assert", "expect"}


def _deps(value: Any) -> list[tuple[str, list[str]]]:
    """`depends_on` in any of the ways the library reads it: [(step, conditions)]."""
    if not value:
        return []
    items = list(value.items()) if isinstance(value, dict) else value if isinstance(value, list) else [value]
    out = []
    for it in items:
        if isinstance(it, dict):
            it = (it.get("step") or it.get("name") or it.get("activity"), it.get("conditions") or it.get("condition"))
        name, when = it if isinstance(it, tuple) else (it, None)
        out.append((str(name), [str(w).lower() for w in (when if isinstance(when, list) else [when or "succeeded"])]))
    return out


def _texts(value: Any) -> list[str]:
    if isinstance(value, dict):
        return [t for k, v in value.items() for t in [str(k), *_texts(v)]]
    return [t for v in value for t in _texts(v)] if isinstance(value, list) else [value] if isinstance(value, str) else []


def unused_steps(attrs: dict, result_is_read: bool) -> list[int]:
    """Steps that only read or reshape rows nothing takes. `result_is_read`: something in the project reads the pipeline's
    own table. Unsure counts as used: a step is used as soon as its name is written anywhere after it."""
    shape, steps = pipeline_steps(attrs)
    if shape != "steps" or len(steps) < 2 or attrs.get("step_execution") == "asset_per_step":
        return []
    rest = _texts({k: v for k, v in attrs.items() if k not in ("steps", "asset_name", "description", "group_name", "pipeline_name")})
    out = []
    for i, step in enumerate(steps):
        sid = step_id(step, i)
        if not _is_data_step(step) or step.get("asset_key") or step.get("sink"):
            continue
        if any(str(op.get("op", "")).lower() in _DOES_MORE for op in step.get("operations") or [] if isinstance(op, dict)):
            continue
        later = steps[i + 1:]
        if any(name.lower() == sid.lower() and when != ["succeeded"] for s in later for name, when in _deps(s.get("depends_on"))):
            continue  # a step that runs when this one fails
        texts = rest + [t for s in later for k, v in s.items() if k not in ("name", "id", "label", "description", "depends_on") for t in _texts(v)]
        names = {sid, str(step.get("as") or sid)}
        if any(re.search(rf"(?<!\w){re.escape(n)}(?!\w)", t, re.IGNORECASE) for n in names for t in texts):
            continue
        # The last rows made are what the pipeline itself gives, unless its steps make tables of their own.
        if not any(_is_data_step(s) and not s.get("depends_on") for s in later) and (result_is_read or not any(s.get("asset_key") for s in later)):
            continue
        out.append(i)
    return out


def _reads(step: dict) -> tuple[str, str] | None:
    """(what makes two reads the same, its name for people) of a step that reads something outside the project."""
    src = step.get("source")
    if not isinstance(src, dict):
        return None
    kind = src.get("kind")
    if kind in ("sql", "jdbc") and (src.get("query") or src.get("table")):
        what = " ".join(str(src.get("query") or src.get("table")).split())
        table = re.fullmatch(r"select \* from ([\w.\[\]\"`]+);?", what, re.IGNORECASE)
        name = str(src["table"]) if src.get("table") and not src.get("query") else table.group(1) if table else "the same database query"
    elif kind in ("file", "url") and src.get("path" if kind == "file" else "url"):
        what = str(src["path" if kind == "file" else "url"])
        name = what.rstrip("/").rsplit("/", 1)[-1]
    else:
        return None
    return json.dumps({**src, "query": what, "table": None}, sort_keys=True, default=str), name


def ideas(pipelines: dict[str, dict], read_assets: set[str]) -> list[dict]:
    """`pipelines`: each pipeline component's settings. `read_assets`: tables something in the project reads."""
    out, same = [], {}
    for cid, attrs in pipelines.items():
        idle = unused_steps(attrs, str(attrs.get("asset_name")) in read_assets)
        shape, steps = pipeline_steps(attrs)
        for i in idle:
            out.append({"kind": "unused", "component": cid, "step": step_id(steps[i], i), "index": i})
        for i, step in enumerate(steps):
            found = None if i in idle else _reads(step)
            if found:
                same.setdefault(found[0], []).append({"component": cid, "step": cid if shape == "flat" else step_id(step, i), "index": i, "what": found[1]})
    for places in same.values():
        if len(places) > 1:
            out.append({"kind": "twice", **places[0], "places": [{k: p[k] for k in ("component", "step", "index")} for p in places]})
    return out


SLOW_QUERY = """query SlowestStep { runsOrError(filter: {statuses: [SUCCESS]}, limit: 10) { __typename ... on Runs { results {
  runId stepStats { stepKey startTime endTime } } } } }"""
LONG, MOST = 60, 0.5  # seconds a run must take before it is worth saying, and the share one step has of it


def slowest(data: dict | None) -> dict | None:
    """The step that took at least half of the newest run with several steps, if that run was long enough to matter."""
    for run in ((data or {}).get("runsOrError") or {}).get("results") or []:
        took = {s["stepKey"]: s["endTime"] - s["startTime"] for s in run.get("stepStats") or [] if s.get("startTime") and s.get("endTime")}
        if len(took) < 2:
            continue
        total, (step, most) = sum(took.values()), max(took.items(), key=lambda kv: kv[1])
        return {"kind": "slow", "step": step, "run_id": run["runId"], "seconds": most, "total": total} if total >= LONG and most / total >= MOST else None
    return None


def without_step(parsed: dict, step: str) -> dict:
    """A copy of `parsed` without that step. The steps that waited for it wait for what it waited for."""
    new = copy.deepcopy(parsed)
    steps = pipeline_steps(new.get("attributes") or {})[1]
    i = next((i for i, s in enumerate(steps) if step_id(s, i) == step), None)
    if i is None or i not in unused_steps(new["attributes"], False):
        raise ValueError("Something uses this step now, so it stays.")
    before = steps[i].get("depends_on")
    for s in steps[i + 1:]:
        waits = s.get("depends_on")
        if not any(n.lower() == step.lower() for n, _ in _deps(waits)):
            continue
        if isinstance(waits, dict) or isinstance(before, dict):
            merged: dict = {}
            for value in (before, {n: w for n, w in waits.items() if n.lower() != step.lower()} if isinstance(waits, dict) else
                          [w for w in (waits if isinstance(waits, list) else [waits]) if _deps([w])[0][0].lower() != step.lower()]):
                merged.update({n: [c.capitalize() for c in w] for n, w in _deps(value)})
            s["depends_on"] = merged
            continue
        kept: list = []
        for w in waits if isinstance(waits, list) else [waits]:
            kept += (before if isinstance(before, list) else [before] if before else []) if _deps([w])[0][0].lower() == step.lower() else [w]
        s["depends_on"] = [w for n, w in enumerate(kept) if w not in kept[:n]]
    del new["attributes"]["steps"][i]
    return new


def text_without_step(original: str, step: str) -> str:
    """The component's defs.yaml without that step and the comment right above it, and the rest as it was written."""
    old = yaml.safe_load(original) or {}
    updated = without_step(old, step)
    try:
        seq = _child(_child(yaml.compose(original, Loader=yaml.SafeLoader), "attributes")[1], "steps")[1]
        was = old["attributes"]["steps"]
        i = next(i for i, s in enumerate(was) if step_id(s, i) == step)
        now = updated["attributes"]["steps"]
        text = original
        for n in range(len(was) - 1, i, -1):  # from the end, so earlier places stay right
            if was[n].get("depends_on") != now[n - 1].get("depends_on"):
                value = _child(seq.value[n], "depends_on")[1]
                end = value.end_mark.index
                flow = json.dumps(now[n - 1]["depends_on"]) if isinstance(now[n - 1]["depends_on"], dict) else yaml.safe_dump(now[n - 1]["depends_on"], default_flow_style=True, width=10_000).strip()
                text = text[:value.start_mark.index] + flow + ("\n" if original[end - 1] == "\n" else "") + text[end:]
        lines = text.splitlines(keepends=True)
        first, last = seq.value[i].start_mark.line, _last_line(seq.value[i])
        while first and lines[first - 1].lstrip().startswith("#"):
            first -= 1
        while last + 1 < len(lines) and not lines[last + 1].strip():
            last += 1
        text = "".join(lines[:first] + lines[last + 1:])
        if yaml.safe_load(text) == updated:
            return text
    except (yaml.YAMLError, IndexError, AttributeError, TypeError, StopIteration, KeyError):
        pass
    return _dump(updated)
