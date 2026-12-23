"""Recipes are pipeline operations: reading and writing the ops of a pandas_pipeline / polars_pipeline defs.yaml."""
import pytest

from app.services.pipeline_recipe_service import (
    engine_for_type,
    new_polars_pipeline_attributes,
    read_recipe,
    write_recipe,
)

CONTACTS_CLEAN = {
    "type": "dagster_community_components.PandasPipelineComponent",
    "attributes": {
        "asset_name": "contacts_clean",
        "group_name": "contacts",
        "steps": [{
            "id": "clean",
            "source": {"kind": "upstream", "upstream_asset_key": "contacts_raw"},
            "operations": [
                {"op": "rename", "mapping": {"Full Name": "name"}},
                {"op": "some_future_op", "anything": [1, 2]},
                {"op": "sort", "by": ["name"]},
            ],
        }],
        "include_preview_metadata": True,
    },
}


def test_engine_for_type_package_and_vendored():
    assert engine_for_type("dagster_community_components.PolarsPipelineComponent") == "polars"
    assert engine_for_type("proj.components.pandas_pipeline.PandasPipelineComponent") == "pandas"
    assert engine_for_type("dagster_community_components.DataFrameTransformerComponent") is None


def test_read_single_step_shape():
    info = read_recipe(CONTACTS_CLEAN)
    assert info["editable"] and info["shape"] == "steps" and info["engine"] == "pandas"
    assert info["upstream_asset_key"] == "contacts_raw"
    assert [o["op"] for o in info["operations"]] == ["rename", "some_future_op", "sort"]


def test_write_keeps_everything_else_and_unknown_ops():
    ops = read_recipe(CONTACTS_CLEAN)["operations"]
    ops = [o for o in ops if o["op"] != "sort"] + [{"op": "sort", "by": ["name"], "descending": True}]
    new = write_recipe(CONTACTS_CLEAN, ops)
    step = new["attributes"]["steps"][0]
    assert step["id"] == "clean" and step["source"] == {"kind": "upstream", "upstream_asset_key": "contacts_raw"}
    assert step["operations"][1] == {"op": "some_future_op", "anything": [1, 2]}
    assert step["operations"][-1]["descending"] is True
    assert new["attributes"]["group_name"] == "contacts"
    # the input isn't mutated
    assert CONTACTS_CLEAN["attributes"]["steps"][0]["operations"][-1] == {"op": "sort", "by": ["name"]}


def test_flat_shapes():
    flat = {"type": "dagster_community_components.PolarsPipelineComponent",
            "attributes": {"asset_name": "x", "upstream_asset_key": "raw", "operations": [{"op": "limit", "n": 5}]}}
    assert read_recipe(flat)["upstream_asset_key"] == "raw"
    assert write_recipe(flat, [])["attributes"]["operations"] == []
    via_source = {"type": "dagster_community_components.PolarsPipelineComponent",
                  "attributes": {"asset_name": "x", "source": {"kind": "upstream", "upstream_asset_key": "raw"}}}
    assert read_recipe(via_source)["editable"]


@pytest.mark.parametrize("attrs", [
    {"asset_name": "x", "source": {"kind": "url", "url": "https://e/x.csv"}, "operations": []},
    {"asset_name": "x", "steps": [{"id": "a", "source": {"kind": "upstream", "upstream_asset_key": "r"}},
                                  {"id": "b", "source": {"kind": "ref", "ref": "a"}}]},
])
def test_not_editable_shapes_say_why(attrs):
    info = read_recipe({"type": "dagster_community_components.PandasPipelineComponent", "attributes": attrs})
    assert not info["editable"] and info["reason"]
    with pytest.raises(ValueError):
        write_recipe({"type": "dagster_community_components.PandasPipelineComponent", "attributes": attrs}, [])


def test_new_polars_attributes():
    attrs = new_polars_pipeline_attributes("clean", "raw", [{"op": "unique"}], group_name="g")
    assert attrs["upstream_asset_key"] == "raw" and attrs["operations"] == [{"op": "unique"}] and attrs["group_name"] == "g"
