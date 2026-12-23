"""Facts put in the planner's prompt, and the config shapes repaired after planning."""
from types import SimpleNamespace

from app.api.templates_registry import _prerequisites_message
from app.services import claude_code_planner as planner
from app.services import planner_prompt_facts as facts
from app.services.genie_plan_fixes import _checks_under_asset, _flat_ops
from app.services.project_context import find_duckdb_files


def test_asset_names_dont_steer_the_component_search():
    assert "sales" not in facts.search_text("Total units from sales_2024", [{"name": "sales_2024"}])
    assert facts.search_text("sales_2024", [{"name": "sales_2024"}]) == "sales_2024"


def test_nested_fields_are_listed():
    text = facts.render_schemas({"alert": {"email": {"type": "object", "properties": {
        "to": {"type": "array", "required": True}, "provider": {"type": "string", "enum": ["smtp", "resend"]}}}}})
    assert "to: array required" in text and "provider: smtp|resend" in text


def test_current_config_hides_literal_secrets_only():
    c = SimpleNamespace(id="c1", component_type="t", attributes={"password": "hunter2", "password_env_var": "PW", "file_path": "a.csv"})
    text = facts.current_config([c])
    assert "hunter2" not in text and "PW" in text and "a.csv" in text


def test_prompt_goes_to_stdin():
    argv, prompt = planner._prompt_to_stdin(["claude", "--model", "opus", "-p", "x" * 40000, "--output-format", "json"])
    assert argv == ["claude", "--model", "opus", "-p", "--output-format", "json"] and len(prompt) == 40000


def test_duckdb_search_skips_the_venv(tmp_path):
    for d in ("data", ".venv/lib"):
        (tmp_path / d).mkdir(parents=True)
        (tmp_path / d / "x.duckdb").write_bytes(b"")
    assert find_duckdb_files(tmp_path) == [tmp_path / "data" / "x.duckdb"]


def test_steps_nested_under_the_op_name_are_flattened():
    fixed = _flat_ops({"operations": [{"sort": {"by": ["a"]}}, {"op": "head", "n": 5}]})
    assert fixed["operations"] == [{"op": "sort", "by": ["a"]}, {"op": "head", "n": 5}]


def test_loose_checks_move_under_their_asset():
    loose = {"data_source_type": "dataframe", "null_check": [{"column": "id"}]}
    assert _checks_under_asset(loose, ["sales"]) == {"data_source_type": "dataframe", "assets": {"sales": {"null_check": [{"column": "id"}]}}}
    assert _checks_under_asset(loose, []) == loose


def test_prerequisites_message_names_packages():
    assert "polars, dlt" in _prerequisites_message(["polars>=2.2", "dlt[duckdb]>=0.4"])
