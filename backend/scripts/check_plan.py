"""Checks a plan's new steps in the project's own Python before anybody sees the plan: `python -m scripts.check_plan < plan.json`.

In: {steps: [{name, type, config, upstreams}], saved: {asset: file its last run saved}, env: [names that are set]}
Out (stdout, last line): {problems: [{step, problem, fields}], tried: [names]}

Each step's settings are read by its own component. The steps in _HARMLESS also run, in memory and in an empty folder, on what
the last run saved: that finds the columns that don't exist and the SQL that doesn't work. Nothing of the project is written."""

import json
import os
import pickle
import sys
import tempfile
import time

PREFIX = "dagster_community_components."
# They read the tables they are given and nothing else. With one of these settings they reach further, so they aren't run.
_HARMLESS = {"PolarsPipelineComponent", "PandasPipelineComponent", "TableToNoteComponent", "StaticSiteComponent"}
_REACHES_OUT = {"sinks", "sources", "source", "steps", "outputs", "pages", "chat", "template_url", "content_asset_key", "partition_type", "partition_dimensions", "resource_key"}
MAX_ROWS = 20_000
ENOUGH_SECONDS = 20.0


def _allowed(schema: dict, at: tuple) -> dict:
    """The settings that exist where a wrong one was written: {name: what it takes}."""
    defs = schema.get("$defs") or {}

    def open_(node: dict) -> list[dict]:
        if "$ref" in node:
            return open_(defs.get(node["$ref"].rsplit("/", 1)[-1], {}))
        return [n for sub in node.get("anyOf") or node.get("oneOf") or [] for n in open_(sub)] or [node]

    nodes = [schema]
    for part in at:
        nxt = []
        for n in nodes:
            if isinstance(part, int):
                nxt += open_(n.get("items") or {})
            elif part in (n.get("properties") or {}):
                nxt += open_(n["properties"][part])
            elif isinstance(n.get("additionalProperties"), dict):
                nxt += open_(n["additionalProperties"])
        nodes = nxt or nodes  # a part that names a type, not a setting
    out = {}
    for n in nodes:
        for name, p in (n.get("properties") or {}).items():
            takes = [f"one of {x['enum']}" if x.get("enum") else str(x.get("const") or x.get("type") or x.get("title") or "object") for x in open_(p)]
            out[name] = f"{' or '.join(dict.fromkeys(t for t in takes if t != 'null'))}{', required' if name in (n.get('required') or []) else ''}: {(p.get('description') or '')[:140]}"
    return out


def _why(error: BaseException) -> str:
    seen = error
    while (inner := getattr(seen, "__cause__", None) or getattr(seen, "original_exception", None)) and inner is not seen:
        seen = inner
    said = (getattr(seen, "description", None) or str(seen)).strip()
    return said[:600] if said.strip("'\"") else type(seen).__name__


def check(plan: dict) -> dict:
    import dagster as dg
    import dagster_community_components as library
    from dagster.components.core.component_tree import ComponentTree
    from pydantic import ValidationError

    started, problems, tried, tables = time.time(), [], [], {}
    context = ComponentTree.for_test().load_context
    for name, path in (plan.get("saved") or {}).items():
        try:
            with open(path, "rb") as f:
                value = pickle.load(f)
            tables[name] = value.head(MAX_ROWS) if hasattr(value, "columns") and hasattr(value, "head") else value
        except Exception:  # noqa: BLE001 -- the steps that read it are only not tried
            pass

    class Kept(dg.IOManager):
        def load_input(self, context):
            return tables[context.asset_key.to_user_string()]

        def handle_output(self, context, obj):
            tables[context.asset_key.to_user_string()] = obj

    env = set(plan.get("env") or []) | set(os.environ)
    for step in plan["steps"]:
        name, config, cls = step["name"], step.get("config") or {}, str(step["type"]).removeprefix(PREFIX)
        component = getattr(library, cls, None)
        if component is None:  # newer than the library this project has
            continue
        model = component.get_model_cls()
        # The app writes these when the step is added.
        ups = step.get("upstreams") or []
        config = {**({"asset_name": name} if "asset_name" in model.model_fields else {}), **({"upstream_asset_key": ups[0]} if ups and "upstream_asset_key" in model.model_fields else {}),
                  **{k: v for k, v in config.items() if v is not None or k not in ("asset_name", "upstream_asset_key")}}
        try:
            model.model_validate(config)
        except ValidationError as e:
            schema = None
            for err in e.errors()[:6]:
                where = [p for p in err["loc"]]
                if err["type"] == "missing" and len(where) == 1:
                    continue  # nobody has said it yet: the person is asked, and nothing is made up
                if where and where[-1] in ("str", "int", "float", "bool") and len(e.errors()) > 1:
                    continue  # "or a text": the other form this setting could have had
                schema = schema or model.model_json_schema()
                problems.append({"step": name, "problem": f"{'.'.join(map(str, where))}: {err['msg']} (it has {str(err.get('input'))[:120]!r})", "fields": _allowed(schema, tuple(where[:-1]))})
            continue
        except Exception:  # noqa: BLE001 -- not ours to judge
            continue
        fields = model.model_fields
        if "connection_url_env_var" in fields and not config.get("resource_key"):
            key = config.get("connection_url_env_var") or fields["connection_url_env_var"].default
            if isinstance(key, str) and key not in env and any(hasattr(tables.get(u), "columns") for u in step.get("upstreams") or []):
                problems.append({"step": name, "problem": "database", "fields": {}})
                continue
        if cls not in _HARMLESS or _REACHES_OUT & {k for k, v in config.items() if v} or time.time() - started > ENOUGH_SECONDS:
            continue
        reads: set = set()
        try:
            assets = [a for a in component.from_attributes_dict(attributes=config).build_defs(context).assets or [] if isinstance(a, dg.AssetsDefinition)]
            own = {k for a in assets for k in a.keys}
            reads = {k for a in assets for k in a.dependency_keys} - own
            if any(k.to_user_string() not in tables for k in reads):
                continue
            done = dg.materialize([*assets, *(dg.SourceAsset(k, io_manager_key="io_manager") for k in reads)], resources={"io_manager": Kept()},
                                  instance=dg.DagsterInstance.ephemeral())
            if done.success:
                tried.append(name)
        except Exception as e:  # noqa: BLE001 -- what a run would have failed with
            has = {k.to_user_string(): [str(c) for c in tables[k.to_user_string()].columns] for k in reads if hasattr(tables.get(k.to_user_string()), "columns")}
            problems.append({"step": name, "problem": f"it stops with: {_why(e)}", "fields": {}, "columns": has})
    return {"problems": problems, "tried": tried}


if __name__ == "__main__":
    asked = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    here = os.getcwd()
    with tempfile.TemporaryDirectory(prefix="designer_plan_", ignore_cleanup_errors=True) as empty:
        for s in asked["steps"]:  # a folder the plan names in full would be written to
            if (s.get("config") or {}).get("output_dir"):
                s["config"] = {**s["config"], "output_dir": os.path.join(empty, "out")}
        os.chdir(empty)
        out = check(asked)
        os.chdir(here)
    print(json.dumps(out, default=str))
