"""A file step added by the AI bar or a wizard fails on a missing file, unless it was asked to carry on without one."""
from app.api.templates_registry import merge_plan_attributes

PROPS = {"file_path": {"type": "string"}, "on_missing_file": {"type": "string", "enum": ["empty", "fail"], "default": "empty"}}


def _merge(attrs, props=PROPS):
    return merge_plan_attributes("dataframe_from_csv", attrs, set(props) or None, props)[0]


def test_file_steps_fail_on_a_missing_file():
    assert _merge({"file_path": "x.csv"}) == {"file_path": "x.csv", "on_missing_file": "fail"}


def test_an_explicit_choice_is_kept():
    assert _merge({"file_path": "x.csv", "on_missing_file": "empty"})["on_missing_file"] == "empty"


def test_steps_without_the_setting_are_untouched():
    assert _merge({"file_path": "x.csv"}, {"file_path": {"type": "string"}}) == {"file_path": "x.csv"}
    assert _merge({"file_path": "x.csv"}, {}) == {"file_path": "x.csv"}


def test_a_new_step_keeps_a_few_rows_unless_told_not_to():
    props = {"query": {"type": "string"}, "include_preview_metadata": {"type": "boolean", "default": False}}
    assert _merge({"query": "x"}, props) == {"query": "x", "include_preview_metadata": True}
    assert _merge({"query": "x", "include_preview_metadata": False}, props)["include_preview_metadata"] is False


def test_a_copy_that_doesnt_open_its_files_keeps_no_rows():
    props = {"source_url": {"type": "string"}, "dest_format": {"type": "string"}, "include_preview_metadata": {"type": "boolean"}}
    merge = lambda a: merge_plan_attributes("object_store_copy_asset", a, set(props), props)[0]  # noqa: E731
    assert merge({"source_url": "a", "include_preview_metadata": True}) == {"source_url": "a"}
    assert merge({"source_url": "a", "dest_format": "csv"})["include_preview_metadata"] is True
