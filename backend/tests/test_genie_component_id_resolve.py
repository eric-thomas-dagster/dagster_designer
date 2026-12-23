"""The planner sometimes names a component by its class or import path; map that to the catalog id instead of dropping it."""
from app.services.claude_code_planner import resolve_component_id

CATALOG = {
    "polars_pipeline": {"component_type": "dagster_community_components.PolarsPipelineComponent"},
    "dataframe_from_csv": {"component_type": "dagster_community_components.DataframeFromCsvComponent"},
}


def test_catalog_id_unchanged():
    assert resolve_component_id("polars_pipeline", CATALOG) == "polars_pipeline"


def test_import_path_and_class_names_resolve():
    for name in ("dagster_community_components.PolarsPipelineComponent", "PolarsPipelineComponent", "PolarsPipeline"):
        assert resolve_component_id(name, CATALOG) == "polars_pipeline"
    assert resolve_component_id("DataframeFromCsv", CATALOG) == "dataframe_from_csv"


def test_unknown_stays_unknown():
    assert resolve_component_id("fax_sender", CATALOG) == "fax_sender"
