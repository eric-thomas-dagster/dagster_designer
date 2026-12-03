import json

import pytest

from app.services import claude_code_planner as cc
from app.services.genie_service import GenieError

CATALOG = {"pandas_pipeline": {"id": "pandas_pipeline"}, "unique_dedup": {"id": "unique_dedup"}}


def test_is_claude_code_model():
    assert cc.is_claude_code_model("claude-code")
    assert cc.is_claude_code_model("claude-code:claude-sonnet-5-5")
    assert not cc.is_claude_code_model("claude-sonnet-5-5")
    assert not cc.is_claude_code_model(None)


def test_parse_output_skips_log_line():
    out = '[claude-code:note] {"x": 1}\n' + json.dumps({"structured_output": {"picks": []}, "usage": {}})
    assert cc._parse_output(out)["structured_output"] == {"picks": []}
    with pytest.raises(GenieError):
        cc._parse_output("nothing json here")


def test_to_plan_maps_picks_drops_unknown_and_keeps_assumptions_and_question():
    data = {
        "structured_output": {
            "picks": [
                {"component_id": "pandas_pipeline", "asset_name": "m", "upstream_asset_names": ["a"], "config": {"x": 1}, "reason": "r"},
                {"component_id": "made_up", "asset_name": "z", "reason": "r"},
            ],
            "assumptions": ["no segment column"],
            "clarifying_question": {"question": "Which database?", "options": ["A", "B"]},
        },
        "usage": {"input_tokens": 2, "cache_read_input_tokens": 10, "output_tokens": 5},
    }
    plan = cc.to_plan(data, "task", CATALOG, "Claude Code")
    assert [p.component_type for p in plan.picks] == ["pandas_pipeline"]
    assert plan.picks[0].upstream_asset_names == ["a"] and plan.picks[0].action == "add"
    assert any("made_up" in n for n in plan.notes) and "Assumption: no segment column" in plan.notes
    assert plan.clarifying_question.options == ["A", "B"]
    assert (plan.tokens_prompt, plan.tokens_completion) == (12, 5)


def test_to_plan_errors_are_readable():
    with pytest.raises(GenieError, match="Claude Code failed"):
        cc.to_plan({"is_error": True, "result": "boom"}, "t", CATALOG, "x")
    with pytest.raises(GenieError):
        cc.to_plan({"result": "not json"}, "t", CATALOG, "x")


def test_build_prompt_includes_assets_and_prior_turns():
    p = cc.build_prompt("now add a filter", [{"name": "orders", "columns": ["id", "amount"]}],
                        [{"role": "user", "content": "first ask"}, {"role": "assistant", "content": "plan"}, {"role": "user", "content": "now add a filter"}])
    assert "orders" in p and "id, amount" in p and "first ask" in p


def _tool(name, **inp):
    return {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": name, "input": inp}]}}


def test_describe_event_reads_like_progress():
    d = cc.describe_event
    assert d(_tool("Read", file_path="/a/b/customers.sql")) == ["Reading customers.sql"]
    assert d(_tool("Bash", command='dagster-component search "customer value" | head')) == ["Searching components for “customer value”"]
    assert d(_tool("Bash", command="dagster-component schema rank --format json")) == ["Checking the fields of rank"]
    assert d(_tool("Grep", pattern="orders")) == ["Searching the project for “orders”"]
    assert d(_tool("StructuredOutput", picks=[])) == ["Writing up the plan"]
    assert d(_tool("Bash", command="ls", description="List the project files")) == ["List the project files"]
    assert d({"type": "user"}) == []


def test_describe_event_passes_short_narration_but_not_the_long_writeup():
    short = {"type": "assistant", "message": {"content": [{"type": "text", "text": "I'll look at the project. Then search."}]}}
    assert cc.describe_event(short) == ["I'll look at the project."]
    long = {"type": "assistant", "message": {"content": [{"type": "text", "text": "## Finding\n\nThe project already has it."}]}}
    assert cc.describe_event(long) == []


def test_describe_event_cleans_component_names():
    assert cc.describe_event(_tool("Bash", command="dagster-component info polars_pipeline; echo x")) == ["Checking the details of polars_pipeline"]
    assert cc.describe_event(_tool("Bash", command="dagster-component schema --help")) == ["Looking through the project"]
