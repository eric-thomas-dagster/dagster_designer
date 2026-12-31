import pytest
import yaml

from app.services import agent_change
from app.services.plus_change import ChangeError

FILE = """# the brief
type: shop.components.AgenticPipelineComponent
attributes:
  asset_name_prefix: intel
  source: {kind: upstream_asset, upstream_asset_key: pages}
  steps:
    - id: document
      op: extract
      model: big   # the good one
      system_prompt: >
        Read it all.
    - id: alert
      op: extract
      model: big
      strict: false   # must stay
  outputs: {assets: [document, alert]}
---
type: shop.components.CronScheduleComponent
attributes: {schedule_name: daily}
"""
PAGES = "type: shop.components.ReaderComponent\nattributes: {asset_name: pages, connection: web}\n"
WEB = "type: dagster_community_components.WebResourceComponent\nattributes: {resource_key: web}\n"
CATALOG = {"AgenticPipelineComponent": "agentic_pipeline", "ReaderComponent": "reader", "WebResourceComponent": "web_resource"}


def test_only_the_lines_that_change():
    after, before, new = agent_change.in_file(FILE, "intel", [{"step": "alert", "reads": "document"}, {"step": "document", "model": "small"}])
    said = [line for line in agent_change.difference(FILE, after).splitlines() if line[0] in "+-"]
    assert said == ["-      model: big   # the good one", "+      model: small   # the good one", "+      source: document"]
    assert new["steps"][1]["source"] == "document" and "source" not in before["steps"][1]
    assert [d["type"].split(".")[-1] for d in yaml.safe_load_all(after)] == ["AgenticPipelineComponent", "CronScheduleComponent"]
    assert agent_change.in_file(FILE, "other", []) is None


def test_the_later_step_reads_the_earlier_one():
    assert agent_change.in_file(FILE, "intel", [{"step": "document", "reads": "alert"}])[2]['steps'][1]["source"] == "document"


def test_what_cannot_be_changed():
    for change in ({"step": "document", "reads": "nope"}, {"step": "nope", "model": "small"}):
        with pytest.raises(ChangeError):
            agent_change.in_file(FILE, "intel", [change])


def test_the_sandbox_gets_what_comes_before_and_its_connections():
    after = agent_change.in_file(FILE, "intel", [])[2]
    files = {"a": FILE, "b": PAGES, "c": WEB}
    got = agent_change.for_sandbox(files, ["src/shop/components/reader/.dg-community.json"], CATALOG, "intel", after)
    assert [(p["component_id"], p["name"]) for p in got["pieces"]] == [("web_resource", "web"), ("reader", "pages"), ("agentic_pipeline", "intel")]
    assert "code of your own" in agent_change.for_sandbox(files, [], CATALOG, "intel", after)["problem"]
    assert "pages" in agent_change.for_sandbox({"a": FILE}, [], CATALOG, "intel", after)["problem"]


def test_an_agent_edited_as_a_whole_changes_only_its_lines():
    from app.services.connection_change import only_changed

    def edited(before):
        steps = [{**before["steps"][0], "model": "small"}, before["steps"][1], {"id": "note", "op": "llm_call", "source": "alert"}]
        return only_changed(before, {**before, "steps": steps, "group_name": "", "max_retries": 0}, {"max_retries": {"default": 0}})

    after, before, new = agent_change.in_file(FILE, "intel", [], edited)
    said = [line for line in agent_change.difference(FILE, after).splitlines() if line[0] in "+-"]
    assert said[:2] == ["-      model: big   # the good one", "+      model: small   # the good one"]
    assert said[2:] == ["+    - id: note", "+      op: llm_call", "+      source: alert"]
    assert agent_change.in_file(FILE, "intel", [], lambda b: b)[0] == FILE
