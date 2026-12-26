"""What a deployed agent's steps did the last time it ran, read from what they reported to Dagster+."""
from app.services.agent_steps import last_run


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
