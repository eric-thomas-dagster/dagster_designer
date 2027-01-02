#!/usr/bin/env python3
"""The run settings each asset takes, as plain fields: `python -m scripts.show_config <project_module> <asset_key>...`

Prints one line of JSON: {"steps": [{"asset_key", "op_name", "fields": [{"name", "kind", "description", "required",
"default", "choices"}]}]}. Assets without run settings are left out. `kind` is text, whole, number, yes_no, choice, list or other.
"""
import importlib
import json
import sys

SCALARS = {"String": "text", "Int": "whole", "Float": "number", "Bool": "yes_no"}


def kind_of(config_type) -> tuple[str, list | None]:
    """What to ask for, and the choices when it is one of a few."""
    kind = getattr(config_type.kind, "name", "")
    if kind == "NONEABLE":
        return kind_of(config_type.inner_type)
    if kind == "SCALAR_UNION":  # text that may also be read from an environment variable
        return kind_of(config_type.scalar_type)
    if kind == "ENUM":
        return "choice", list(config_type.config_values)
    if kind == "ARRAY":
        return ("list" if kind_of(config_type.inner_type)[0] == "text" else "other"), None
    return SCALARS.get(getattr(config_type, "given_name", None) or "", "other"), None


def plain(value):
    if isinstance(value, dict):
        return {k: plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    return value if isinstance(value, (str, int, float, bool, type(None))) else str(value)


def fields_of(config_type) -> list[dict]:
    asked = []
    for name, field in (getattr(config_type, "fields", None) or {}).items():
        kind, choices = kind_of(field.config_type)
        asked.append({"name": name, "kind": kind, "description": field.description, "required": field.is_required,
                      "default": plain(field.default_value) if field.default_provided else None, "choices": choices})
    return asked


def settings_of(defs, asset_keys: list[str]) -> list[dict]:
    from dagster import AssetKey, OpDefinition
    wanted = {AssetKey(k.split("/")): k for k in asset_keys}
    steps, seen = [], set()
    for asset in defs.assets or []:
        op = getattr(asset, "node_def", None)
        found = [wanted[k] for k in getattr(asset, "keys", []) if k in wanted]
        if not found or not isinstance(op, OpDefinition) or op.name in seen or op.config_schema is None:
            continue
        seen.add(op.name)  # one op can make several assets, and is set once
        fields = fields_of(op.config_schema.config_type)
        if fields:
            steps.append({"asset_key": sorted(found)[0], "op_name": op.name, "fields": fields})
    return steps


def main():
    defs = importlib.import_module(f"{sys.argv[1]}.definitions").defs
    if callable(defs):  # the @definitions decorator gives a function that makes them
        defs = defs()
    print(json.dumps({"steps": settings_of(defs, sys.argv[2:])}))


if __name__ == "__main__":
    main()
