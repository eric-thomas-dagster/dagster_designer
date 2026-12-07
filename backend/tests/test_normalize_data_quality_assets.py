from app.api.templates_registry import normalize_data_quality_assets as n


def test_flat_uniqueness_entry_gets_the_columns_list_the_component_requires():
    out = n({"a": {"uniqueness_check": [{"name": "u", "column": "id", "max_duplicates": 0, "blocking": True}]}})
    assert out["a"]["uniqueness_check"] == [{"name": "u", "blocking": True, "columns": [{"column": "id", "max_duplicates": 0}]}]


def test_null_and_range_flat_entries():
    out = n({"a": {"null_check": [{"name": "n", "column": "id"}], "range_check": [{"name": "r", "column": "p", "min_value": 0}]}})
    assert out["a"]["null_check"] == [{"name": "n", "columns": ["id"]}]
    assert out["a"]["range_check"] == [{"name": "r", "columns": [{"column": "p", "min_value": 0}]}]


def test_correct_shapes_and_other_checks_are_untouched():
    ok = {"a": {"uniqueness_check": [{"name": "u", "columns": [{"column": "id"}]}], "row_count_check": [{"name": "r", "min_rows": 1}]}}
    assert n(ok) == ok
    assert n("not a dict") == "not a dict"


def test_string_columns_in_uniqueness_become_specs():
    assert n({"a": {"uniqueness_check": [{"name": "u", "columns": ["id", "email"]}]}})["a"]["uniqueness_check"][0]["columns"] == [{"column": "id"}, {"column": "email"}]
