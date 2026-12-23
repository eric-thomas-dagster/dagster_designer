"""Post-plan corrections found by stress-testing the AI bar."""
import asyncio
from types import SimpleNamespace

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


def test_a_pipeline_feeding_a_dashboard_hands_on_pandas(monkeypatch):
    picks = _run([_pick(asset_name="by_region"), _pick(asset_name="other"),
                  _pick(asset_name="dash", component_type="html_dashboard", upstream_asset_names=["by_region"])], monkeypatch)
    assert [p.config.get("output_type") for p in picks] == ["pandas", None, None]
