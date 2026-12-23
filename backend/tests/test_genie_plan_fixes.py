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
