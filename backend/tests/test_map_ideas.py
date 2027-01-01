import pytest
import yaml

from app.services.map_ideas import ideas, slowest, text_without_step, unused_steps

LOAD = """type: dagster_community_components.PandasPipelineComponent
attributes:
  asset_name: load
  # what it does
  steps:
    - {name: fetch, op: call_python, function: a.b:c, asset_key: raw}

    # reads everybody
    - id: people
      depends_on: [fetch]
      source: {kind: sql, resource_key: shop, query: "SELECT * FROM dbo.people"}
      operations: []

    # saves the products
    - name: save
      op: copy
      depends_on: [people]  # after the people
      source: {kind: sql, resource_key: shop, query: "SELECT * FROM dbo.products"}
      sink: {kind: table, resource_key: shop, table: product}
      asset_key: product
"""


def attrs(text=LOAD):
    return yaml.safe_load(text)["attributes"]


def test_rows_nobody_takes():
    assert unused_steps(attrs(), False) == [1]
    assert unused_steps(attrs(), True) == []  # they may be what the pipeline gives


@pytest.mark.parametrize("change", [
    ("table: product}", "table: product}\n      input: people"),           # named by a later step
    ("depends_on: [people]", "depends_on: {people: Failed}"),             # something waits for it to fail
    ("source: {kind: sql, resource_key: shop, query: \"SELECT * FROM dbo.people\"}", "asset_key: everybody\n      source: {kind: sql, resource_key: shop, table: p}"),
    ("operations: []", "operations: [{op: check, name: full}]"),
    ("asset_name: load", "asset_name: load\n  step_execution: asset_per_step"),
])
def test_used_or_unsure_is_left_alone(change):
    assert change[0] in LOAD
    assert unused_steps(attrs(LOAD.replace(*change)), False) == []


def test_the_rows_a_pipeline_ends_with_are_its_result():
    a = {"asset_name": "x", "steps": [{"id": "a", "source": {"kind": "file", "path": "a.csv"}}, {"name": "tell", "op": "call_resource", "resource_key": "slack"}]}
    assert unused_steps(a, False) == []


def test_removing_keeps_the_rest_as_written():
    text = text_without_step(LOAD, "people")
    assert "people\n" not in text.replace("# after the people", "") and "reads everybody" not in text
    assert "depends_on: [fetch]  # after the people" in text and "# saves the products" in text and "# what it does" in text
    assert [s["name"] for s in attrs(text)["steps"]] == ["fetch", "save"]
    with pytest.raises(ValueError):
        text_without_step(LOAD, "save")


def test_conditions_of_others_are_kept():
    text = text_without_step(LOAD.replace("depends_on: [people]", "depends_on: {people: Succeeded, fetch: Completed}"), "people")
    assert list(attrs(text)["steps"][1]["depends_on"]) == ["fetch"]


def test_the_same_table_read_twice():
    other = {"asset_name": "b", "source": {"kind": "sql", "resource_key": "shop", "query": "SELECT *  FROM dbo.products"}, "operations": []}
    found = [i for i in ideas({"load": attrs(), "b": other}, set()) if i["kind"] == "twice"]
    assert [(i["what"], [p["component"] for p in i["places"]]) for i in found] == [("dbo.products", ["load", "b"])]
    other["source"]["resource_key"] = "elsewhere"
    assert not [i for i in ideas({"load": attrs(), "b": other}, set()) if i["kind"] == "twice"]


def test_the_step_that_takes_most_of_a_run():
    run = lambda *took: {"runsOrError": {"results": [{"runId": "r", "stepStats": [{"stepKey": f"s{i}", "startTime": 10, "endTime": 10 + t} for i, t in enumerate(took)]}]}}
    assert slowest(run(10, 90)) == {"kind": "slow", "step": "s1", "run_id": "r", "seconds": 90, "total": 100}
    assert slowest(run(1, 9)) is None and slowest(run(40, 45, 40)) is None and slowest(run(100)) is None and slowest(None) is None
