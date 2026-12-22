"""Regenerate Lineage only writes upstream keys into a field the component's own schema declares."""
from __future__ import annotations

import json
from types import SimpleNamespace

from app.api.projects import _upstream_field_for


def _project(tmp_path, component_id, fields):
    d = tmp_path / ".venv" / "Lib" / "site-packages" / "dagster_community_components" / "assets" / "transforms" / component_id
    d.mkdir(parents=True)
    (d / "schema.json").write_text(json.dumps({"attributes": {f: {"type": "string"} for f in fields}}), encoding="utf-8")
    return tmp_path


def _comp(cls, **attrs):
    return SimpleNamespace(component_type=f"dagster_community_components.{cls}", attributes=attrs)


def test_skips_component_whose_schema_lacks_the_field(tmp_path):
    p = _project(tmp_path, "csv_writer", ["asset_name", "file_path"])
    assert _upstream_field_for(p, _comp("CsvWriterComponent", asset_name="x"), 1) is None


def test_uses_plural_when_declared(tmp_path):
    p = _project(tmp_path, "data_joiner", ["asset_name", "upstream_asset_keys"])
    assert _upstream_field_for(p, _comp("DataJoinerComponent"), 2) == "upstream_asset_keys"


def test_uses_singular_for_one_upstream(tmp_path):
    p = _project(tmp_path, "data_filter", ["asset_name", "upstream_asset_key"])
    assert _upstream_field_for(p, _comp("DataFilterComponent"), 1) == "upstream_asset_key"
    assert _upstream_field_for(p, _comp("DataFilterComponent"), 2) is None


def test_component_with_its_own_input_is_left_alone(tmp_path):
    p = _project(tmp_path, "polars_pipeline", ["asset_name", "steps", "upstream_asset_keys"])
    assert _upstream_field_for(p, _comp("PolarsPipelineComponent", steps=[{"op": "filter"}]), 1) is None


def test_unknown_schema_keeps_old_behaviour(tmp_path):
    assert _upstream_field_for(tmp_path, _comp("MyCustomComponent"), 1) == "upstream_asset_keys"
