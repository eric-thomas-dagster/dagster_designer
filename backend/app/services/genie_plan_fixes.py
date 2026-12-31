"""Corrections applied to every AI plan before Designer shows it, plus real column names for the planner.

Found by stress-testing the AI bar with ~20 varied requests:
- A pipeline step (polars/pandas/warehouse/pyspark/snowpark) without `asset_name` failed to install ("Field required").
- A rename came back as an edit whose asset_name was the NEW name, so apply couldn't find the step to change.
- Refining a plan that wasn't applied yet ("actually make it by product") came back as an edit of a step that
  doesn't exist; it is a revised add.
- With no known columns the planner guessed them ("Date", "Revenue") for a file whose columns are order_date, units,
  unit_price. A local file source is cheap to peek at, so the planner gets its real header.
"""
import re
from pathlib import Path
from typing import Any

from . import agent_facts, plan_check
from .claude_code_planner import resolve_component_id
from .genie_service import fetch_manifest

# Pipeline components whose output name is the required `asset_name` (agentic_pipeline / ml_pipeline use a prefix).
NAMED_PIPELINES = {"polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "pyspark_pipeline", "snowpark_pipeline"}

_FILE_SUFFIXES = {".csv", ".tsv", ".txt", ".parquet", ".xlsx", ".xls", ".json", ".jsonl"}


async def fix_picks(plan: Any, existing_assets: list[dict[str, Any]], project_id: str | None = None) -> Any:
    """Fix the plan's picks in place (see the module docstring) and return the plan. Never raises."""
    try:
        await _fix_picks(plan, existing_assets, project_id)
        _pandas_out(plan)
        agent_facts.fill_ai(plan, _folder(project_id))
        agent_facts.same_days(plan, _folder(project_id))
        agent_facts.known_lookups(plan, _folder(project_id))
        _runnable_agents(plan, _components(project_id))
        from .project_service import project_service

        if project_id and (project := project_service.get_project(project_id)):
            _fresh_data(plan, project.graph.nodes, project.components)
        by_id = {c["id"]: c for c in (await fetch_manifest()).get("components", []) if c.get("id")}
        await plan_check.check(plan, project_id, by_id)
        _pandas_out(plan)  # a corrected step may be one now
        if project_id and project:
            from .planner_prompt_facts import load_schemas

            fields = await load_schemas(list(dict.fromkeys(p.component_type for p in plan.picks)), by_id, _folder(project_id))
            _beside_what_they_read(plan, project.graph.nodes, fields)
            _say_what_it_does(plan, fields)
        await _hold_back_incomplete(plan, project_id)
    except Exception as e:
        print(f"[genie] plan fix-ups skipped: {e}")
    return plan


async def _fix_picks(plan: Any, existing_assets: list[dict[str, Any]], project_id: str | None) -> None:
    try:
        manifest = await fetch_manifest()
        by_id = {c["id"]: c for c in manifest.get("components", []) if c.get("id")}
    except Exception:
        by_id = {}
    comps = _components(project_id)
    existing_names = {a.get("name") for a in existing_assets if a.get("name")} | _component_names(comps)

    def kind(component_type: Any) -> str:
        return resolve_component_id(str(component_type or ""), by_id) if by_id else str(component_type or "")

    for pick in plan.picks:
        action = pick.action or "add"
        pick.component_type = kind(pick.component_type)
        if action == "edit" and pick.asset_name not in existing_names:
            same_kind = [a["name"] for a in existing_assets
                         if a.get("name") and kind(a.get("component_type") or _type_of(a, comps)) == pick.component_type]
            if len(same_kind) == 1:
                # A rename: the new name is in config.asset_name; point the edit at the step that exists.
                pick.config = {**(pick.config or {}), "asset_name": (pick.config or {}).get("asset_name") or pick.asset_name}
                pick.asset_name = same_kind[0]
            else:
                pick.action = action = "add"
        if pick.component_type in NAMED_PIPELINES:
            pick.config = _flat_ops(pick.config or {})
        if pick.component_type == "enhanced_data_quality_checks":
            pick.config = _checks_under_asset(pick.config or {}, list(pick.upstream_asset_names or []))
        if action == "add" and pick.component_type in NAMED_PIPELINES and not (pick.config or {}).get("asset_name"):
            pick.config = {**(pick.config or {}), "asset_name": pick.asset_name}


_NAME_FIELDS = ("asset_name", "schedule_name", "sensor_name", "job_name", "name")


def _components(project_id: str | None) -> list[Any]:
    if not project_id:
        return []
    try:
        from .project_service import project_service

        project = project_service.get_project(project_id)
    except Exception:
        return []
    return list(getattr(project, "components", None) or [])


def _folder(project_id: str | None) -> Path | None:
    from ..core.config import settings
    from .project_service import project_service

    project = project_service.get_project(project_id) if project_id else None
    return settings.projects_dir / (project.directory_name or project.id) if project else None


def _pandas_out(plan: Any) -> None:
    """polars_pipeline hands on a polars table, and not every step can read one: table_to_note lost its columns' names."""
    for p in plan.picks:
        if (p.action or "add") == "add" and p.component_type == "polars_pipeline":
            p.config = {**(p.config or {}), "output_type": "pandas"}


def _say_what_it_does(plan: Any, schemas: dict[str, dict[str, Any]]) -> None:
    """The plan's own sentence about a step stays with it. Without one the step showed its component's description, such as
    "Multi-step polars LazyFrame pipeline in a single Dagster asset (query-plan fusion across all steps)"."""
    for p in plan.picks:
        reason = str(getattr(p, "reason", "") or "").strip()
        if (p.action or "add") == "add" and reason and isinstance(p.config, dict) and not p.config.get("description") and "description" in (schemas.get(p.component_type) or {}):
            p.config = {**p.config, "description": reason}


def _beside_what_they_read(plan: Any, nodes: list[Any], schemas: dict[str, dict[str, Any]]) -> None:
    """A new step joins the group of the step it reads, unless the plan names one. Left to the components' own defaults, one
    sentence spread its steps over boxes called DEFAULT and WAREHOUSE_TRANSFORMS."""
    groups = {(n.data or {}).get("asset_key") or n.id: (n.data or {}).get("group_name") for n in nodes}
    left = [p for p in plan.picks if (p.action or "add") == "add" and isinstance(p.config, dict)]
    for _ in range(len(left)):  # a step may read one that comes later in the list
        for p in left:
            if groups.get(p.asset_name) or not (group := p.config.get("group_name") or next((g for u in p.upstream_asset_names or [] if (g := groups.get(u))), None)):
                continue
            groups[p.asset_name] = group
            if "group_name" in (schemas.get(p.component_type) or {}):
                p.config = {**p.config, "group_name": group}


def _as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else [v.strip() for v in value.split(",")] if isinstance(value, str) else []


def _fresh_data(plan: Any, nodes: list[Any], comps: list[Any] = ()) -> None:
    """A new schedule also runs what its steps read. A plan ran `cleaned_orders` every morning and not the `raw_orders` it reads,
    so each day's email was about the same old orders. What another schedule already runs is left to that one."""
    # Dagster's own list doesn't tell which steps a schedule runs; the schedules' settings do.
    scheduled = {str(k) for c in comps if "schedule" in str(c.component_type).lower() for k in _as_list((c.attributes or {}).get("asset_keys"))}
    data = {(n.data or {}).get("asset_key") or n.id: n.data or {} for n in nodes}
    reads = {k: [str(u) for u in d.get("deps") or []] for k, d in data.items()}
    reads |= {p.asset_name: list(p.upstream_asset_names or []) for p in plan.picks if (p.action or "add") == "add"}
    for p in plan.picks:
        keys = (p.config or {}).get("asset_keys")
        if p.component_type != "cron_schedule" or (p.action or "add") != "add" or not isinstance(keys, list) or not keys:
            continue
        added, look = [], [str(k) for k in keys]
        for key in look:  # grows while it is read
            for up in reads.get(key, []):
                d = data.get(up)
                if up in look or d is None or up in scheduled or d.get("schedules") or d.get("is_executable") is False:
                    continue
                look.append(up)
                added.append(up)
        if added:
            p.config = {**p.config, "asset_keys": [*reversed(added), *keys]}
            plan.notes.append(f"ℹ The schedule also refreshes {', '.join(reversed(added))}, so each run works with new data.")


# Which models a saved AI connection can run, by the start of the model's name; "" runs anything.
_AI_CONNECTIONS = {
    "LiteLLMResource": ("",), "OpenAIResource": ("openai/", "gpt-", "o1", "o3", "o4"),
    "AnthropicResource": ("anthropic/", "claude"), "GeminiResource": ("gemini",),
}


def _runnable_agents(plan: Any, comps: list[Any]) -> None:
    """An agentic_pipeline plan came back with its text under `value` (it reads `text`), an `{input}` nothing fills in, a
    `{partition_key}` in a file name without partitions, and an API key although the project has an AI connection."""
    from .genie_service import GenieClarifyingQuestion

    for p in plan.picks:
        if p.component_type != "agentic_pipeline" or not isinstance(p.config, dict):
            continue
        cfg = p.config = dict(p.config)
        source = cfg.get("source")
        if isinstance(source, dict) and source.get("kind") == "upstream_asset" and not source.get("upstream_asset_key") and source.get("asset_key"):
            source = cfg["source"] = {**{k: v for k, v in source.items() if k != "asset_key"}, "upstream_asset_key": source["asset_key"]}
        if isinstance(source, dict) and source.get("kind", "literal") == "literal":
            text = source.get("text") or source.get("value") or source.get("content") or ""
            text = text if isinstance(text, str) else str(text)
            if text.strip() != "{input}":  # the app asks for the text only when there is nothing else, so it would stay as it is
                text = text.replace("{input}", "").strip()
            if not cfg.get("partition_type") and not cfg.get("partition_dimensions"):
                text = re.sub(r"[^.?!\n]*\{partition_key\}[^.?!\n]*[.?!]?", "", text).strip() or text
            source = {"kind": "literal", "text": text}
            cfg["source"] = source
            # A bare {input} is fine: the app asks for the text each time it runs.
            if not source["text"].strip() and not plan.clarifying_question:
                plan.clarifying_question = GenieClarifyingQuestion(
                    question="What text should it work on first? Paste an example; you can change it later.", options=None)
        outputs = cfg.get("outputs")
        if isinstance(outputs, dict) and not cfg.get("partition_type") and not cfg.get("partition_dimensions"):
            cfg["outputs"] = {k: [_without_partition(s) for s in v] if k in ("text_sinks", "json_sinks") and isinstance(v, list) else v
                              for k, v in outputs.items()}
        if isinstance(cfg.get("steps"), list):
            cfg["steps"] = [_no_files_without_a_folder(s) for s in cfg["steps"]]
        models = _values(cfg.get("steps"), "model") | _values(cfg.get("personas"), "model")
        if not cfg.get("llm_resource_key") and models:
            fits = [key for kind, key in _ai_connections(comps) if all(m.startswith(_AI_CONNECTIONS[kind]) for m in models)]
            if len(fits) == 1:
                cfg.update({k: _without_keys(cfg[k]) for k in ("steps", "personas") if cfg.get(k)})
                cfg["llm_resource_key"] = fits[0]


def _no_files_without_a_folder(step: Any) -> Any:
    """Claude Code that may read files, with no folder to read them in: there is nothing to read, and the form asks for a folder."""
    looks = {"Read", "Glob", "Grep"}
    if not isinstance(step, dict) or step.get("op") != "claude_code" or step.get("working_directory") or step.get("repository"):
        return step
    allowed = step.get("allowed_tools")
    if not isinstance(allowed, list) or not looks & {str(t) for t in allowed} or any(str(t).startswith(("Write", "Edit", "Bash")) for t in allowed):
        return step
    return {**{k: v for k, v in step.items() if k != "use_project_settings"}, "allowed_tools": [t for t in allowed if str(t) not in looks]}


def _without_partition(sink: Any) -> Any:
    if not isinstance(sink, dict) or not isinstance(sink.get("path"), str):
        return sink
    return {**sink, "path": re.sub(r"[_\-./]?\{partition_key\}(?=[./]|$)", "", sink["path"]).replace("{partition_key}", "latest")}


def _ai_connections(comps: list[Any]) -> list[tuple[str, str]]:
    found = []
    for c in comps:
        kind = str(getattr(c, "component_type", "")).rsplit(".", 1)[-1].removesuffix("Component")
        key = (getattr(c, "attributes", None) or {}).get("resource_key")
        if kind in _AI_CONNECTIONS and key:
            found.append((kind, key))
    return found


def _values(node: Any, key: str) -> set[str]:
    """Every text under `key`, at any depth."""
    if isinstance(node, list):
        return set().union(*(_values(n, key) for n in node))
    if not isinstance(node, dict):
        return set()
    own = {node[key]} if isinstance(node.get(key), str) and node[key] else set()
    return own.union(*(_values(v, key) for k, v in node.items() if k != "output_schema"))


def _without_keys(node: Any) -> Any:
    """Without the API key settings, which would be used instead of the connection."""
    if isinstance(node, list):
        return [_without_keys(n) for n in node]
    if not isinstance(node, dict):
        return node
    return {k: v if k in ("output_schema", "attributes") else _without_keys(v) for k, v in node.items() if k not in ("api_key_env_var", "api_base_env_var")}


# Filled in by the app when the plan is applied, so never "missing".
_APP_FILLED = {"asset_name", "upstream_asset_key", "upstream_asset_keys"}


async def _hold_back_incomplete(plan: Any, project_id: str | None) -> None:
    """Take out new steps that lack a required setting, and ask for it. One incomplete step (a Google Sheet without its
    spreadsheet id) made the whole plan fail to load, and every other step was undone with it."""
    from .genie_service import GenieClarifyingQuestion
    from .planner_prompt_facts import load_schemas

    adds = [p for p in plan.picks if (p.action or "add") == "add"]
    if not adds:
        return
    by_id = {c["id"]: c for c in (await fetch_manifest()).get("components", []) if c.get("id")}
    schemas = await load_schemas(list(dict.fromkeys(p.component_type for p in adds)), by_id, _project_dir(project_id))
    missing: dict[str, list[tuple[str, str]]] = {}
    for p in adds:
        for name, spec in (schemas.get(p.component_type) or {}).items():
            if (isinstance(spec, dict) and spec.get("required") is True and spec.get("default") is None
                    and name not in _APP_FILLED and (p.config or {}).get(name) in (None, "")):
                missing.setdefault(p.asset_name, []).append((name, str(spec.get("label") or name.replace("_", " "))))
    if not missing:
        return
    held = set(missing)
    while True:  # a step fed by a held-back one can't be added either
        more = {p.asset_name for p in adds if p.asset_name not in held and held & set(p.upstream_asset_names or [])}
        if not more:
            break
        held |= more
    names = {p.asset_name: (p.display_name or p.component_type) for p in adds}
    plan.picks = [p for p in plan.picks if not ((p.action or "add") == "add" and p.asset_name in held)]
    wants = "; ".join(f"{names[a]} needs {', '.join(label for _, label in fields)}" for a, fields in missing.items())
    plan.notes.append(f"Note: Left out for now: {', '.join(names[a] for a in names if a in held)}. {wants}.")
    if not plan.clarifying_question:
        plan.clarifying_question = GenieClarifyingQuestion(question=f"To add the rest: {wants}. What should I use?", options=None)


def _project_dir(project_id: str | None) -> Path | None:
    if not project_id:
        return None
    try:
        from .project_service import project_service

        project = project_service.get_project(project_id)
        return project_service._get_project_dir(project).resolve() if project else None
    except Exception:
        return None


def _flat_ops(config: dict[str, Any]) -> dict[str, Any]:
    """[{sort: {by: [x]}}] -> [{op: sort, by: [x]}]: the library rejects a step without an `op` key."""
    def flat(steps: Any) -> Any:
        if not isinstance(steps, list):
            return steps
        out = []
        for s in steps:
            if isinstance(s, dict) and "op" not in s and len(s) == 1:
                (name, fields), = s.items()
                if isinstance(fields, dict):
                    s = {"op": name, **fields}
            out.append(s)
        return out

    new = dict(config)
    if "operations" in new:
        new["operations"] = flat(new["operations"])
    if not new.get("steps") and isinstance(new.get("sinks"), list):
        # The flat form's only step is called "_default"; plans name the asset, which loads and then fails when it runs.
        new["sinks"] = [{**k, "from": "_default"} if isinstance(k, dict) else k for k in new["sinks"]]
    if isinstance(new.get("steps"), list):
        new["steps"] = [{**s, "operations": flat(s["operations"])} if isinstance(s, dict) and "operations" in s else s for s in new["steps"]]
    return new


def _checks_under_asset(config: dict[str, Any], targets: list[str]) -> dict[str, Any]:
    """Move top-level `null_check: [...]` and friends under the asset they are for. Left at the top with no asset they
    installed without error and checked nothing."""
    loose = {k: v for k, v in config.items() if k.endswith("_check") and isinstance(v, list) and v}
    named = [k for k in (config.get("assets") or {})] if isinstance(config.get("assets"), dict) else []
    target = named[0] if len(named) == 1 else targets[0] if len(targets) == 1 and not named else None
    if not loose or not target or config.get("asset_key") or config.get("asset_selection"):
        return config
    rest = {k: v for k, v in config.items() if k not in loose}
    rest["assets"] = {target: {**((config.get("assets") or {}).get(target) or {}), **loose}}
    return rest


def _component_for(asset: dict[str, Any], comps: list[Any]) -> Any:
    """The component behind an asset. Graph nodes often carry neither component_id nor component_type (the
    frontend then sends the asset name as component_id), so also match on the asset_name attribute."""
    ids = {asset.get("component_id"), asset.get("name")}
    for c in comps:
        if getattr(c, "id", None) in ids:
            return c
    for c in comps:
        if (getattr(c, "attributes", None) or {}).get("asset_name") == asset.get("name"):
            return c
    return None


def _type_of(asset: dict[str, Any], comps: list[Any]) -> str:
    return str(getattr(_component_for(asset, comps), "component_type", "") or "")


def _component_names(comps: list[Any]) -> set[str]:
    """Instance ids and name attributes of every component: an edit may target a schedule or sensor, not an asset."""
    names: set[str] = set()
    for c in comps:
        if getattr(c, "id", None):
            names.add(c.id)
        attrs = getattr(c, "attributes", None) or {}
        names.update(v for k, v in attrs.items() if k in _NAME_FIELDS and isinstance(v, str))
    return names


def fill_columns_from_files(project_id: str | None, existing_assets: list[dict[str, Any]]) -> None:
    """Give assets with no known columns the header of their local source file (a few rows, read in-process)."""
    if not project_id:
        return
    missing = [a for a in existing_assets if not a.get("columns") and a.get("name")]
    if not missing:
        return
    comps = _components(project_id)
    for asset in missing:
        comp = _component_for(asset, comps)
        path = _local_source_file(getattr(comp, "attributes", None) if comp else None)
        if not path:
            continue
        cols = _peek_columns(path)
        if cols:
            asset["columns"], asset["dtypes"] = cols
            try:
                from ..api.assets import remember_schema

                remember_schema(project_id, asset["name"], cols[0], cols[1])
            except Exception:
                pass


def _local_source_file(attrs: dict[str, Any] | None) -> Path | None:
    for key, value in (attrs or {}).items():
        if not isinstance(value, str) or not (key.endswith("path") or key.endswith("file") or key == "source"):
            continue
        p = Path(value)
        if p.suffix.lower() in _FILE_SUFFIXES and p.is_file():
            return p
    return None


def _peek_columns(path: Path) -> tuple[list[str], dict[str, str]] | None:
    try:
        import pandas as pd

        suffix = path.suffix.lower()
        if suffix in (".csv", ".txt"):
            df = pd.read_csv(path, nrows=50, encoding="utf-8", encoding_errors="replace")
        elif suffix == ".tsv":
            df = pd.read_csv(path, nrows=50, sep="\t", encoding="utf-8", encoding_errors="replace")
        elif suffix == ".parquet":
            df = pd.read_parquet(path).head(50)
        elif suffix in (".xlsx", ".xls"):
            df = pd.read_excel(path, nrows=50)
        elif suffix == ".jsonl":
            df = pd.read_json(path, lines=True, nrows=50)
        else:
            df = pd.read_json(path).head(50)
        return [str(c) for c in df.columns], {str(c): str(t) for c, t in df.dtypes.items()}
    except Exception:
        return None
