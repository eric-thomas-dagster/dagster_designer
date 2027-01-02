import pytest
import yaml

from app.services import live_step, plus_change

D = "src/shop/defs"


def step(kind, **attributes):
    return yaml.safe_dump({"type": f"x.{kind}", "attributes": attributes}, sort_keys=False)


TEXTS = {f"{D}/{name}/defs.yaml": text for name, text in {
    "orders": step("FileIngestionComponent", asset_name="orders"),
    "totals": step("DataFrameTransformerComponent", asset_name="totals", upstream_asset_key="orders"),
    "inbox": step("AgenticPipelineComponent", asset_name_prefix="inbox", upstream_asset_keys="orders, totals"),
    "ours": step("OurLoadComponent", tables=[{"name": "customers", "asset_key": "raw/customers"}]),
    "products": step("OurOtherComponent", path="products.csv"),
    "orders_checks": step("EnhancedDataQualityChecksComponent", assets={"orders": {"null_check": ["id"]}}),
    "late": step("FreshnessComponent", asset_key="totals", check_name="totals_late"),
    "site_check": step("WebsiteCheckComponent", asset_name="site_check"),
    "daily": step("CronScheduleComponent", schedule_name="daily", asset_keys=["totals"]),
}.items()}


def found(*what):
    at = live_step.find(TEXTS, *what)
    return at and live_step._folder(at[0])


def test_the_step_that_makes_something():
    assert found("asset", "orders") == "orders"  # not those that read or check it
    assert found("asset", "inbox_answer") == "inbox"
    assert found("asset", "raw/customers") == "ours"
    assert found("asset", "products") == "products"  # only its folder says so
    assert found("asset", "site_check") == "site_check"
    assert found("asset", "elsewhere") is None
    assert found("check", "orders_not_null", "orders") == "orders_checks"
    assert found("check", "column_schema_change", "orders") is None  # comes with the table
    assert found("check", "totals_late", "totals") == "late"
    assert found("schedule", "daily") == found("job", "daily_job") == "daily"


def test_two_that_could_be_it_are_neither():
    twice = {**TEXTS, f"{D}/more/defs.yaml": step("FileIngestionComponent", asset_name="orders")}
    assert live_step.find(twice, "asset", "orders") is None


def test_who_uses_it():
    path = f"{D}/orders/defs.yaml"
    assert live_step.used_by(TEXTS, path, 0, {"orders"}) == ["totals", "inbox", "orders_checks"]


def test_a_step_goes_with_its_folder_and_leaves_its_neighbours():
    two = TEXTS[f"{D}/orders/defs.yaml"] + "---\n" + TEXTS[f"{D}/daily/defs.yaml"]
    assert live_step.without(two, 0) == TEXTS[f"{D}/daily/defs.yaml"]
    assert live_step.without(two, 2) == TEXTS[f"{D}/orders/defs.yaml"]
    assert live_step.without("# ours\n" + TEXTS[f"{D}/orders/defs.yaml"], 0) is None
    path = f"{D}/orders/defs.yaml"
    gone = live_step.files_without(path, TEXTS[path], 0, [path, f"{D}/orders/load.py", f"{D}/orders_checks/defs.yaml"])
    assert [(f["path"], f["after"]) for f in gone] == [(path, None), (f"{D}/orders/load.py", None)]
    with pytest.raises(plus_change.ChangeError, match="Other steps"):
        live_step.files_without(path, TEXTS[path], 0, [path, f"{D}/orders/more/defs.yaml"])
