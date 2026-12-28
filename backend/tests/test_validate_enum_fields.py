import json

from app.api.templates_registry import validate_component_config

SCHEMA = {"attributes": {"backfill_policy": {
    "type": "string", "required": False, "default": None,
    "enum": ["single_run", "multi_run"], "ui:widget": "select"}}}


def _run(tmp_path, attrs):
    (tmp_path / "schema.json").write_text(json.dumps(SCHEMA))
    return validate_component_config(tmp_path, attrs)


def test_valid_value_kept(tmp_path):
    assert _run(tmp_path, {"backfill_policy": "single_run"}) == ({"backfill_policy": "single_run"}, [])


def test_blank_selection_is_unset_not_empty_string(tmp_path):
    assert _run(tmp_path, {"backfill_policy": ""}) == ({}, [])


def test_value_outside_enum_rejected(tmp_path):
    cleaned, errors = _run(tmp_path, {"backfill_policy": "bogus"})
    assert cleaned == {} and "single_run" in errors[0]


def test_alias_value_is_reshaped_between_singular_and_plural():
    from app.api.templates_registry import coerce_alias_value as c
    assert c('upstream_asset_key', ['generated_orders']) == ('generated_orders', True)
    assert c('upstream_asset_key', 'x') == ('x', True)
    assert c('upstream_asset_key', ['a', 'b'])[1] is False
    assert c('upstream_asset_keys', 'x') == (['x'], True)
    assert c('file_path', 'p') == ('p', True)


def test_coerce_to_schema_reshapes_or_rejects():
    from app.api.templates_registry import coerce_to_schema as c
    S, A, I, N, B = ({'type': t} for t in ('string', 'array', 'integer', 'number', 'boolean'))
    assert c(S, ['x']) == ('x', True) and c(S, ['x', 'y'])[1] is False and c(S, 5) == ('5', True)
    assert c(A, 'x') == (['x'], True) and c(A, ('a', 'b')) == (['a', 'b'], True)
    assert c(I, '7') == (7, True) and c(I, 7.0) == (7, True) and c(I, 'x')[1] is False and c(I, True)[1] is False
    assert c(N, '1.5') == (1.5, True)
    assert c(B, 'True') == (True, True) and c(B, 'maybe')[1] is False
    assert c({'type': 'string', 'enum': ['a', 'b']}, 'z')[1] is False and c({'type': 'string', 'enum': ['a']}, 'a')[1] is True
    assert c({'type': ['string', 'null']}, ['q']) == ('q', True)
    assert c(None, ['q']) == (['q'], True) and c(S, None) == (None, True)
    assert c({'type': 'object'}, {'a': 1}) == ({'a': 1}, True) and c({'type': 'object'}, 'x')[1] is False


def test_structure_for_a_json_text_field_is_serialized():
    import json
    from app.api.templates_registry import coerce_to_schema as c
    prop = {'type': 'string', 'description': 'JSON list of split ops'}
    v, ok = c(prop, [{"column": "email"}])
    assert ok and json.loads(v) == [{"column": "email"}]
    assert c({'type': 'string', 'description': 'plain'}, [{"a": 1}])[1] is False   # still refused when it isn't JSON text


def test_a_setting_that_also_takes_a_list_of_assets_keeps_the_list():
    from app.api.templates_registry import coerce_to_schema as c
    prop = {'type': 'string', 'description': "Asset selection to monitor: explicit key list, or '*' for everything."}
    assert c(prop, ['a', 'b']) == (['a', 'b'], True) and c(prop, ['a']) == (['a'], True) and c(prop, '*') == ('*', True)
