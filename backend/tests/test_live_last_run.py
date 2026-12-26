"""What a deployed agent's steps did the last time it ran, read from what they reported to Dagster+."""
from app.services.agent_steps import AGENT_TAG, deployed_agents, last_run


def _step(name, run="new", at=2000, **says):
    entries = [{"label": f"{name}__op", "text": "x"}] + [
        {"label": f"{name}__{k}", ("boolValue" if isinstance(v, bool) else "text" if isinstance(v, str) else "floatValue"): v} for k, v in says.items()]
    return {"assetMaterializations": [{"timestamp": str(at), "runId": run, "metadataEntries": entries}]}


def test_each_step_of_the_last_run():
    last = last_run([_step("sort", text="refund", label="refund", cost_usd=0.001, latency_ms=938), _step("answer", skipped=True, text="_(empty)_"),
                     _step("look_up", at=3000, text="Found it", tool_calls='[{"tool": "docs__search"}]'), _step("old", run="before", at=1000, text="stale"),
                     {"assetMaterializations": []}])
    assert last["at"] == 3.0 and last["run_id"] == "new" and set(last["steps"]) == {"sort", "answer", "look_up"}
    assert last["steps"]["sort"] == {"state": "done", "text": "refund", "cut": False, "cost": 0.001, "seconds": 0.9, "tools": [], "picked": "refund"}
    assert last["steps"]["answer"] == {"state": "skipped"}
    assert last["steps"]["look_up"]["tools"] == ["docs__search"]


def test_one_that_never_ran():
    assert last_run([{"assetMaterializations": []}]) is None


def test_one_agent_that_decides_for_itself():
    node = {"assetKey": {"path": ["bot", "answer"]}, "assetMaterializations": [{"timestamp": "1000", "runId": "r", "metadataEntries": [
        {"label": "final_answer", "mdStr": "Yes"}, {"label": "tool_calls", "jsonString": '[{"tool": "search"}]'}]}]}
    assert last_run([node])["steps"] == {"answer": {"state": "done", "text": "Yes", "cut": False, "cost": None, "seconds": None, "tools": ["search"], "picked": None}}


def test_a_live_agent_says_what_it_uses():
    where = {"repository": {"location": {"name": "bot"}}}
    single = {**where, "assetKey": {"path": ["answer"]}, "kinds": ["agent"], "requiredResources": [{"resourceKey": "docs_mcp"}, {"resourceKey": "login"}]}
    step = {**where, "assetKey": {"path": ["care_sort"]}, "tags": [{"key": AGENT_TAG, "value": "care"}], "requiredResources": [{"resourceKey": "login"}],
            "metadataEntries": [{"label": "step", "text": "sort"}, {"label": "op", "text": "classify"}]}
    resources = {"repositoriesOrError": {"nodes": [{"allTopLevelResourceDetails": [
        {"name": "docs_mcp", "resourceType": "x._McpServerShapeResource"}, {"name": "login", "resourceType": "x.LiteLLMResource"}]}]}}
    answer, care = deployed_agents([single, step], resources)
    assert answer["steps"][0]["mcp_servers"] == [{"name": "docs_mcp"}] and answer["uses"] == ["login"] and answer["complete"]
    assert care["name"] == "care" and care["uses"] == ["login"]


def test_dagster_plus_is_asked_for_everything_that_tells_an_agent():
    """An agent that decides for itself has no tag, only the kind. Asked without it, it was missing from the Agents page."""
    from app.services import plus_live
    from app.services.dagster_plus_client import AGENT_TAGS_QUERY, AGENTS_QUERY
    for asked in (AGENT_TAGS_QUERY, AGENTS_QUERY, plus_live._LOOK):
        assert "kinds" in asked.split() and "tags" in asked
