"""Post-plan corrections found by stress-testing the AI bar."""
import asyncio
from types import SimpleNamespace

import pytest

from app.services import genie_plan_fixes as fixes

CATALOG = {"components": [
    {"id": "dataframe_from_csv", "component_type": "dagster_community_components.DataframeFromCsvComponent"},
    {"id": "polars_pipeline", "component_type": "dagster_community_components.PolarsPipelineComponent"},
]}
# As the frontend sends it when the graph node has no component info: component_id is the asset name.
EXISTING = [{"name": "sales_2024", "component_type": None, "component_id": "sales_2024"}]


def _pick(**kw):
    base = dict(component_type="polars_pipeline", asset_name="x", upstream_asset_names=[], config={}, reason="", action="add", display_name="")
    base.update(kw)
    return SimpleNamespace(**base)


def _run(picks, monkeypatch, components=()):
    async def manifest():
        return CATALOG
    monkeypatch.setattr(fixes, "fetch_manifest", manifest)
    comps = [SimpleNamespace(id="comp-1", component_type="dagster_community_components.DataframeFromCsvComponent",
                             attributes={"asset_name": "sales_2024"})]
    comps += [SimpleNamespace(id=c, component_type="cron_schedule", attributes={}) for c in components]
    monkeypatch.setattr(fixes, "_components", lambda pid: comps)
    plan = SimpleNamespace(picks=picks)
    asyncio.run(fixes.fix_picks(plan, EXISTING, "p"))
    return plan.picks


def test_pipeline_add_gets_asset_name(monkeypatch):
    (p,) = _run([_pick(asset_name="sales_clean", config={"upstream_asset_key": "sales_2024"})], monkeypatch)
    assert p.config["asset_name"] == "sales_clean"


def test_rename_edit_targets_the_existing_step(monkeypatch):
    (p,) = _run([_pick(action="edit", component_type="dataframe_from_csv", asset_name="orders", config={"asset_name": "orders"})], monkeypatch)
    assert p.asset_name == "sales_2024" and p.config["asset_name"] == "orders" and p.action == "edit"


def test_edit_of_unapplied_step_becomes_add(monkeypatch):
    (p,) = _run([_pick(action="edit", asset_name="units_by_product", config={"upstream_asset_key": "sales_2024"})], monkeypatch)
    assert p.action == "add" and p.config["asset_name"] == "units_by_product"


def test_edit_of_a_schedule_is_left_alone(monkeypatch):
    (p,) = _run([_pick(action="edit", component_type="cron_schedule", asset_name="daily_refresh", config={"cron": "0 7 * * *"})],
                monkeypatch, components={"daily_refresh"})
    assert p.action == "edit" and p.asset_name == "daily_refresh"


def test_remove_with_class_name_resolves(monkeypatch):
    (p,) = _run([_pick(action="remove", component_type="dagster_community_components.DataframeFromCsvComponent", asset_name="sales_2024")], monkeypatch)
    assert p.component_type == "dataframe_from_csv"


def test_peek_columns_reads_csv_header(tmp_path):
    f = tmp_path / "s.csv"
    f.write_text("order_id,units,unit_price\n1,2,3.5\n", encoding="utf-8")
    cols, dtypes = fixes._peek_columns(f)
    assert cols == ["order_id", "units", "unit_price"] and dtypes["unit_price"] == "float64"
    assert fixes._local_source_file({"file_path": str(f)}) == f


def test_step_missing_a_required_setting_is_held_back_and_asked_for(monkeypatch):
    async def manifest():
        return CATALOG

    async def schemas(ids, by_id, project_dir):
        return {"sheet": {"spreadsheet_id": {"type": "string", "required": True, "label": "Spreadsheet ID"},
                          "asset_name": {"type": "string", "required": True}, "mode": {"required": True, "default": "append"}}}

    from app.services import planner_prompt_facts
    monkeypatch.setattr(fixes, "fetch_manifest", manifest)
    monkeypatch.setattr(planner_prompt_facts, "load_schemas", schemas)
    monkeypatch.setattr(fixes, "_components", lambda pid: [])
    plan = SimpleNamespace(notes=[], clarifying_question=None, picks=[
        _pick(asset_name="monthly", config={"asset_name": "monthly"}),
        _pick(asset_name="to_sheet", component_type="sheet", display_name="Google Sheet", upstream_asset_names=["monthly"]),
        _pick(asset_name="after_sheet", component_type="other", upstream_asset_names=["to_sheet"]),
        _pick(asset_name="sheet_ok", component_type="sheet", config={"spreadsheet_id": "abc"}),
    ])
    asyncio.run(fixes.fix_picks(plan, EXISTING, None))
    assert [p.asset_name for p in plan.picks] == ["monthly", "sheet_ok"]
    assert "Google Sheet needs Spreadsheet ID" in plan.clarifying_question.question


def test_sinks_of_a_flat_pipeline_point_at_its_only_step():
    fixed = fixes._flat_ops({"operations": [], "sinks": [{"from": "monthly", "kind": "parquet", "path": "x.parquet"}]})
    assert fixed["sinks"][0]["from"] == "_default"
    stepped = {"steps": [{"id": "a", "operations": []}], "sinks": [{"from": "a"}]}
    assert fixes._flat_ops(stepped)["sinks"] == [{"from": "a"}]


def test_a_pipeline_hands_on_a_table_every_step_can_read(monkeypatch):
    picks = _run([_pick(asset_name="by_region"), _pick(asset_name="other"),
                  _pick(asset_name="dash", component_type="html_dashboard", upstream_asset_names=["by_region"])], monkeypatch)
    assert [p.config.get("output_type") for p in picks] == ["pandas", "pandas", None]


def _agent_plan(config, connections=()):
    plan = SimpleNamespace(picks=[_pick(component_type="agentic_pipeline", config=config)], notes=[], clarifying_question=None)
    fixes._runnable_agents(plan, [SimpleNamespace(component_type=f"dagster_community_components.{t}Component", attributes={"resource_key": k}) for t, k in connections])
    return plan


def _steps(model="gpt-4o-mini"):
    return [{"id": "a", "op": "route", "router": {"model": model, "api_key_env_var": "K"}, "specialists": [{"name": "x", "model": model, "api_key_env_var": "K"}]}]


def test_agent_text_is_under_the_name_the_step_reads():
    plan = _agent_plan({"source": {"kind": "literal", "value": "Where is my order?"}, "steps": _steps()})
    assert plan.picks[0].config["source"] == {"kind": "literal", "text": "Where is my order?"}
    assert plan.clarifying_question is None


def test_agent_with_nothing_to_read_asks_for_it():
    assert "work on first" in _agent_plan({"source": {"kind": "literal", "value": ""}, "steps": _steps()}).clarifying_question.question
    assert _agent_plan({"source": {"kind": "file", "path": "a.md"}, "steps": _steps()}).clarifying_question is None


def test_a_question_typed_at_each_run_is_asked_for_then_not_now():
    plan = _agent_plan({"source": {"kind": "literal", "text": "{input}"}, "steps": _steps()})
    assert plan.clarifying_question is None and plan.picks[0].config["source"]["text"] == "{input}"


@pytest.mark.parametrize("text, kept", [("Who should we call first? {input}", "Who should we call first?"),
                                        ("Why did sales drop? Today is {partition_key}.", "Why did sales drop?")])
def test_nothing_is_left_that_no_run_fills_in(text, kept):
    assert _agent_plan({"source": {"kind": "literal", "text": text}, "steps": _steps()}).picks[0].config["source"]["text"] == kept


def test_an_agent_reads_the_asset_under_the_name_the_library_knows():
    plan = _agent_plan({"source": {"kind": "upstream_asset", "asset_key": "orders"}, "steps": _steps()})
    assert plan.picks[0].config["source"] == {"kind": "upstream_asset", "upstream_asset_key": "orders"}


def test_agent_files_have_no_partition_in_their_name_unless_it_is_partitioned():
    config = {"source": {"kind": "file", "path": "a"}, "steps": _steps(), "outputs": {"assets": ["a"], "text_sinks": [
        {"from": "a", "path": "out/reply_{partition_key}.md"}, {"from": "a", "path": "out/{partition_key}/reply.md"}]}}
    assert [s["path"] for s in _agent_plan(config).picks[0].config["outputs"]["text_sinks"]] == ["out/reply.md", "out/reply.md"]
    assert _agent_plan({**config, "partition_type": "daily"}).picks[0].config["outputs"] == config["outputs"]


def test_agent_uses_the_connection_that_can_run_its_models():
    source = {"kind": "file", "path": "a"}
    used = _agent_plan({"source": source, "steps": _steps()}, [("AnthropicResource", "claude"), ("OpenAIResource", "gpt")]).picks[0].config
    assert used["llm_resource_key"] == "gpt" and "api_key_env_var" not in str(used) and used["steps"][0]["router"] == {"model": "gpt-4o-mini"}
    for connections in ([("AnthropicResource", "claude")], [], [("OpenAIResource", "gpt"), ("LiteLLMResource", "any")]):
        kept = _agent_plan({"source": source, "steps": _steps()}, connections).picks[0].config
        assert "llm_resource_key" not in kept and "api_key_env_var" in str(kept)


def test_claude_gets_no_file_tools_without_a_folder():
    """An agent that reads its reviews from the project was allowed to read files too, so its form asked for a folder and it couldn't be tried."""
    step = {"id": "draft", "op": "claude_code", "allowed_tools": ["Read", "Glob", "Grep", "WebSearch"], "use_project_settings": True}
    assert fixes._no_files_without_a_folder(step) == {"id": "draft", "op": "claude_code", "allowed_tools": ["WebSearch"]}
    for kept in ({**step, "working_directory": "/shop"}, {**step, "repository": "me/shop"}, {**step, "allowed_tools": ["Read", "Edit"]}, {"id": "a", "op": "approve"}):
        assert fixes._no_files_without_a_folder(kept) == kept


def test_a_schedule_refreshes_what_its_steps_read():
    from types import SimpleNamespace as NS

    nodes = [NS(id=k, data={"asset_key": k, "deps": deps, "schedules": []}) for k, deps in (
        ("raw", ["feed"]), ("clean", ["raw"]), ("feed", ["source"]), ("source", []))]
    hourly = NS(component_type="dagster_community_components.CronScheduleComponent", attributes={"asset_keys": ["feed"]})
    schedule = _pick(asset_name="morning", component_type="cron_schedule", config={"asset_keys": ["clean", "email"]})
    plan = NS(picks=[_pick(asset_name="email", upstream_asset_names=["clean"]), schedule], notes=[])
    fixes._fresh_data(plan, nodes, [hourly])
    assert schedule.config["asset_keys"] == ["raw", "clean", "email"]  # `feed` has its own schedule
    assert "raw" in plan.notes[0]


def test_new_steps_join_the_group_of_what_they_read():
    from types import SimpleNamespace as NS

    nodes = [NS(id="orders", data={"asset_key": "orders", "group_name": "shop"})]
    email = _pick(asset_name="email", component_type="table_to_note", upstream_asset_names=["less"], config={})
    less = _pick(asset_name="less", upstream_asset_names=["orders"], config={})
    own = _pick(asset_name="own", upstream_asset_names=["orders"], config={"group_name": "reports"})
    alone = _pick(asset_name="alone", component_type="no_groups", upstream_asset_names=["orders"], config={})
    has = {"group_name": {}}
    fixes._beside_what_they_read(NS(picks=[email, less, own, alone]), nodes, {"table_to_note": has, "polars_pipeline": has})
    assert [p.config for p in (email, less, own, alone)] == [{"group_name": "shop"}, {"group_name": "shop"}, {"group_name": "reports"}, {}]


def test_the_plans_sentence_about_a_step_becomes_its_description():
    from types import SimpleNamespace as NS

    less, said = _pick(asset_name="less", config={}, reason="Finds what sold less."), _pick(asset_name="said", config={"description": "mine"}, reason="Other.")
    fixes._say_what_it_does(NS(picks=[less, said]), {"polars_pipeline": {"description": {}}})
    assert [p.config["description"] for p in (less, said)] == ["Finds what sold less.", "mine"]
