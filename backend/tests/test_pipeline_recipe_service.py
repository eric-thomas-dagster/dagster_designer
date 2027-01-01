"""Recipes are pipeline operations: reading and writing the ops of a pandas_pipeline / polars_pipeline defs.yaml."""
import pytest
import yaml

from app.services.pipeline_recipe_service import (
    describe_steps,
    engine_for_type,
    new_polars_pipeline_attributes,
    read_recipe,
    steps_needed,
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


PANDAS = "dagster_community_components.PandasPipelineComponent"
POLARS = "dagster_community_components.PolarsPipelineComponent"

# The "Clean up a spreadsheet" starter's first asset: reads a CSV from a URL itself, no upstream asset.
CONTACTS_RAW = {"type": PANDAS, "attributes": {
    "asset_name": "contacts_raw", "source": {"kind": "url", "url": "https://e/messy_contacts.csv", "format": "csv"},
    "operations": [], "include_preview_metadata": True}}

MULTI = {"type": POLARS, "attributes": {"asset_name": "enriched", "steps": [
    {"id": "orders", "source": {"kind": "upstream", "upstream_asset_key": "raw_orders"},
     "operations": [{"op": "filter", "predicate": "amount > 0"}]},
    {"id": "customers", "source": {"kind": "file", "path": "data/customers.csv"}, "operations": []},
    {"id": "joined", "source": {"kind": "ref", "ref": "orders"},
     "operations": [{"op": "join", "right": {"ref": "customers"}, "on": ["customer_id"]}]},
    {"id": "secret", "source": {"kind": "sql", "query": "select 1"}, "operations": []},
    {"id": "after_secret", "source": {"kind": "ref", "ref": "secret"}, "operations": [{"op": "limit", "n": 3}]},
]}}


def test_file_and_url_sources_are_editable():
    info = read_recipe(CONTACTS_RAW)
    assert info["editable"] and info["shape"] == "flat" and info["step_index"] == 0
    assert info["source_kind"] == "url" and info["upstream_asset_key"] is None
    assert info["source_label"] == "URL messy_contacts.csv"
    new = write_recipe(CONTACTS_RAW, [{"op": "drop_nulls"}])
    assert new["attributes"]["operations"] == [{"op": "drop_nulls"}]
    assert new["attributes"]["source"] == CONTACTS_RAW["attributes"]["source"]


def test_multi_step_lists_steps_and_defaults_to_last_editable():
    info = read_recipe(MULTI)
    assert [s["id"] for s in info["steps"]] == ["orders", "customers", "joined", "secret", "after_secret"]
    assert [s["editable"] for s in info["steps"]] == [True, True, True, False, False]
    assert "no connection" in info["steps"][3]["reason"]
    assert info["steps"][4]["reason"] == info["steps"][3]["reason"]  # blocked by the step it reads
    assert info["editable"] and info["step_index"] == 2 and info["step_id"] == "joined"
    assert info["operations"][0]["op"] == "join"


def test_multi_step_pick_and_write_one_step():
    info = read_recipe(MULTI, step=1)
    assert info["step_id"] == "customers" and info["source_kind"] == "file" and info["operations"] == []
    new = write_recipe(MULTI, [{"op": "unique"}], step=1)
    assert new["attributes"]["steps"][1]["operations"] == [{"op": "unique"}]
    assert new["attributes"]["steps"][0] == MULTI["attributes"]["steps"][0]
    assert MULTI["attributes"]["steps"][1]["operations"] == []
    with pytest.raises(ValueError):
        write_recipe(MULTI, [], step=3)
    with pytest.raises(ValueError):
        read_recipe(MULTI, step=9)


def test_steps_needed_follows_refs_and_joins():
    steps = MULTI["attributes"]["steps"]
    assert steps_needed(steps, 2) == [0, 1]
    assert steps_needed(steps, 1) == []
    sql_step = {"id": "q", "source": {"kind": "ref", "ref": "orders"}, "operations": [{"op": "sql", "sql": "select * from self join Customers using (id)"}]}
    assert steps_needed(steps[:3] + [sql_step], 3) == [0, 1]  # only the steps its text names


@pytest.mark.parametrize("attrs", [
    {"asset_name": "x", "source": {"kind": "sql", "query": "select 1"}, "operations": []},
    {"asset_name": "x", "source": {"kind": "encrypted_file", "path": "a.csv.enc"}, "operations": []},
    {"asset_name": "x", "steps": [{"id": "a", "source": {"kind": "jdbc"}},
                                  {"id": "b", "source": {"kind": "ref", "ref": "a"}}]},
])
def test_not_editable_shapes_say_why(attrs):
    info = read_recipe({"type": PANDAS, "attributes": attrs})
    assert not info["editable"] and info["reason"]
    with pytest.raises(ValueError):
        write_recipe({"type": PANDAS, "attributes": attrs}, [])


def test_rows_typed_into_a_pipeline_can_be_opened():
    attrs = {"asset_name": "x", "source": {"kind": "inline", "rows": [{"a": 1}]}, "operations": []}
    for engine in (POLARS, PANDAS):
        info = read_recipe({"type": engine, "attributes": attrs})
        assert info["editable"] and info["source_label"] == "rows typed in here"


def _from(source):
    steps = [{"id": "orders", "source": source, "operations": []}, {"id": "paid", "source": {"kind": "ref", "ref": "orders"}, "operations": []}]
    return [(d["editable"], d["reason"], d["source_label"]) for d in describe_steps("pandas", steps)]


@pytest.mark.parametrize("source", [
    {"table": "orders", "resource_key": "db"},
    {"query": "SELECT * FROM orders", "url_env_var": "DB"},
    {"query": "-- new ones\n/* of today */ with t as (select 1) select * from t", "resource_key": "db"},
])
def test_steps_that_start_from_a_database_can_be_edited(source):
    assert [e for e, _, _ in _from({"kind": "sql", **source})] == [True, True]


@pytest.mark.parametrize("query, why", [
    ("EXEC dbo.usp_LoadOrders", "does more than read"),
    ("DELETE FROM orders", "does more than read"),
    ("SELECT * FROM orders WHERE d > '@{activity('last').output.firstRow.d}'", "a result of an earlier step"),
    (None, "no table or query"),
])
def test_a_preview_never_runs_sql_that_changes_something(query, why):
    rows = _from({"kind": "sql", "query": query, "resource_key": "db"})
    assert [e for e, _, _ in rows] == [False, False] and all(why in r for _, r, _ in rows)


def test_steps_without_operations_are_named_and_say_why():
    """A migrated workflow: rows typed in, Python for one tool, a file written."""
    steps = [
        {"id": "items", "source": {"kind": "inline", "rows": [{"a": 1}]}, "operations": []},
        {"name": "ranked", "op": "call_python", "function": "shop.code:rank"},
        {"name": "saved", "op": "write", "input": "ranked", "kind": "csv", "path": "x.csv"},
        {"id": "top", "source": {"kind": "ref", "ref": "ranked"}, "operations": [{"op": "sql", "sql": "select * from self"}]},
        {"name": "walk", "op": "until", "condition": "@true", "steps": []},
        {"id": "after", "source": {"kind": "ref", "ref": "walk"}, "operations": []},
    ]
    info = read_recipe({"type": PANDAS, "attributes": {"asset_name": "x", "steps": steps}})
    assert [(s["id"], s["editable"]) for s in info["steps"]] == [
        ("items", True), ("ranked", False), ("saved", False), ("top", True), ("walk", False), ("after", False)]
    assert info["step_id"] == "top" and steps_needed(steps, 3) == [1]
    why = {s["id"]: s["reason"] for s in info["steps"]}
    assert "shop.code:rank" in why["ranked"] and "file or table" in why["saved"] and "until" in why["walk"]
    with pytest.raises(ValueError, match="saves rows"):
        write_recipe({"type": PANDAS, "attributes": {"asset_name": "x", "steps": steps}}, [], step=2)


def test_new_polars_attributes():
    attrs = new_polars_pipeline_attributes("clean", "raw", [{"op": "unique"}], group_name="g")
    assert attrs["upstream_asset_key"] == "raw" and attrs["operations"] == [{"op": "unique"}] and attrs["group_name"] == "g"


def test_new_pipeline_assets_get_a_plain_description():
    from app.services.pipeline_recipe_service import describe_recipe, new_polars_pipeline_attributes
    ops = [
        {"op": "unique"},
        {"op": "with_columns", "python_expressions": {"region": 'pl.col("region").str.to_titlecase()'}},
        {"op": "text_case", "columns": ["customer"], "case": "title"},
        {"op": "fill_null", "columns": ["amount"], "value": 0},
        {"op": "sort", "by": ["order_date"]},
    ]
    assert describe_recipe("sales_raw", ops) == (
        "From sales_raw: removes duplicate rows; changes region; fixes the capitalization of customer; "
        "fills blanks in amount; sorts by order_date."
    )
    assert describe_recipe("sales_raw", []) == "Built from sales_raw."
    assert "LazyFrame" not in new_polars_pipeline_attributes("clean", "sales_raw", ops)["description"]
    long = describe_recipe("t", [{"op": "with_columns", "python_expressions": {f"c{i}": "x"}} for i in range(5)] + [{"op": f"op_{i}"} for i in range(40)])
    assert len(long) <= 240 and long.endswith("...")


IMPORTED = """# How each tool was moved: ../job_code/__init__.py
type: dagster_community_components.PandasPipelineComponent
attributes:
  asset_name: totals
  steps:
    - id: stores  # 73 Text Input
      source:
        kind: inline
        text: |
          Store,City
          A,Houston
      operations:
        - {op: with_columns, expressions: {Store: "TRIM(Store)"}, label: "73 Text Input"}
    - id: nearest  # 67 Find Nearest
      source: {kind: ref, ref: stores}
      operations:
        # Ties go to the first one.
        - op: sql
          sql: |
            SELECT * FROM self
            ORDER BY Store

        - {op: drop, columns: [City]}
    # the last one
    - id: totals
      source: {kind: ref, ref: nearest}
  primary_step: totals
"""


def test_saving_one_step_leaves_the_rest_of_the_file_as_it_was_written():
    import yaml
    from app.services.pipeline_recipe_service import recipe_text, write_recipe
    parsed = yaml.safe_load(IMPORTED)
    ops = parsed["attributes"]["steps"][1]["operations"]
    added = {"op": "with_columns", "expressions": {"N": "1"}}
    text = recipe_text(IMPORTED, [*ops, added], 1)
    assert yaml.safe_load(text) == write_recipe(parsed, [*ops, added], 1)
    assert text == IMPORTED.replace("        - {op: drop, columns: [City]}\n", "        - {op: drop, columns: [City]}\n        - op: with_columns\n          expressions:\n            N: '1'\n")
    assert recipe_text(IMPORTED, ops, 1) == IMPORTED
    # other order, one less, none at all, and a step that had none
    swapped = recipe_text(IMPORTED, ops[::-1], 1)
    assert yaml.safe_load(swapped) == write_recipe(parsed, ops[::-1], 1) and "# Ties go to the first one." in swapped
    for new, step in ((ops[:1], 1), ([], 1), ([added], 0), ([added], 2)):
        assert yaml.safe_load(recipe_text(IMPORTED, new, step)) == write_recipe(parsed, new, step)
    assert "# the last one" in recipe_text(IMPORTED, [], 1) and "73 Text Input" in recipe_text(IMPORTED, [], 1)


def test_another_connection_changes_only_that_name():
    from app.services.pipeline_recipe_service import connection_text, read_recipe
    text = """type: dagster_community_components.PandasPipelineComponent
attributes:
  asset_name: load  # kept
  steps:
    - id: prep
      source: {kind: sql, resource_key: shop, query: "SELECT * FROM a"}  # customers
      operations: []
    - id: other
      source:
        kind: sql
        url_env_var: SHOP_DB
        table: b
      operations: []
"""
    assert [s["connection"] for s in read_recipe(yaml.safe_load(text))["steps"]] == ["shop", None]
    assert connection_text(text, "copy", 0) == text.replace("resource_key: shop", "resource_key: copy")
    assert connection_text(text, "copy", 1) == text.replace("url_env_var: SHOP_DB", "resource_key: copy")
    with pytest.raises(ValueError):
        connection_text(text, "copy", 5)
