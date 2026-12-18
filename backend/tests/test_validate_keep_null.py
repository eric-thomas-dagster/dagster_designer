"""configure's save step drops None (so defaults apply) except for fields the caller marks as a deliberate null."""
import json

from app.api.templates_registry import validate_component_config

SCHEMA = {"properties": {
    "expected_band": {"type": ["object", "null"], "properties": {"sigmas": {"type": "number", "default": 3.0}}},
    "title": {"type": "string", "default": "Monitor"},
    "accent": {"anyOf": [{"type": "string"}, {"type": "null"}]},
}}


def _run(tmp_path, attrs, keep_null=()):
    (tmp_path / "schema.json").write_text(json.dumps(SCHEMA))
    return validate_component_config(tmp_path, attrs, keep_null=keep_null)


def test_none_is_still_dropped_by_default(tmp_path):
    assert _run(tmp_path, {"expected_band": None, "title": None}) == ({}, [])


def test_marked_nullable_field_keeps_its_null(tmp_path):
    cleaned, errors = _run(tmp_path, {"expected_band": None, "accent": None}, keep_null=["expected_band", "accent"])
    assert errors == [] and cleaned == {"expected_band": None, "accent": None}


def test_marked_field_that_cannot_be_null_is_dropped(tmp_path):
    assert _run(tmp_path, {"title": None}, keep_null=["title"]) == ({}, [])


def test_a_real_value_on_a_marked_field_is_unaffected(tmp_path):
    assert _run(tmp_path, {"expected_band": {"sigmas": 2}}, keep_null=["expected_band"]) == ({"expected_band": {"sigmas": 2}}, [])
