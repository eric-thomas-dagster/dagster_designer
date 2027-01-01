"""What an agent's past runs add up to."""
from app.services import agent_history
from app.services.agent_history import histories


def _made(run, at, step, **said):
    entries = [{"label": f"{step}__{k}" if not k.startswith("agentic_") else k, "floatValue" if isinstance(v, (int, float)) else "text": v} for k, v in {"op": "extract", **said}.items()]
    return {"__typename": "MaterializationEvent", "timestamp": str(at * 1000), "runId": run, "metadataEntries": entries}


def _node(key, *events):
    return {"key": {"path": key.split("/")}, "assetEventHistory": {"results": list(events)}}


def test_a_run_is_the_whole_agent():
    nodes = [_node("a_x", _made("r2", 200, "x", cost_usd=0.2, latency_ms=2000, tokens_total=20, agentic_cost_usd=0.9, agentic_latency_ms=9000), _made("r1", 100, "x", cost_usd=0.1, latency_ms=1000)),
             _node("a_y", _made("r2", 201, "y", cost_usd=0.3, latency_ms=3000, model="m", tool_calls='[{"tool": "search"}, {"name": "search"}]'), _made("r1", 101, "y", cost_usd=0.4))]
    newest, before = histories({"a": ["a_x", "a_y"]}, nodes)["a"]["runs"]
    assert (newest["run_id"], newest["cost"], newest["seconds"], newest["ok"]) == ("r2", 0.9, 9.0, True)  # a step that saves nothing is in there too
    assert newest["steps"]["y"] == {"cost": 0.3, "seconds": 3.0, "tokens": None, "model": "m", "tools": ["search", "search"], "calls": None, "wrote": None}
    assert before["cost"] == 0.5 and before["seconds"] == 1.0  # an older library: only the steps


def test_failures():
    failed = {"__typename": "FailedToMaterializeEvent", "timestamp": "300000", "runId": "r3"}
    nodes = [_node("a_x", {**failed, "materializationFailureType": "FAILED"}), _node("b_x", {**failed, "materializationFailureType": "UPSTREAM_FAILED_TO_MATERIALIZE"})]
    found = histories({"a": ["a_x"], "b": ["b_x"]}, nodes)
    assert [r["ok"] for r in found["a"]["runs"]] == [False] and found["b"]["runs"] == []
    local = histories({"a": ["a_x"], "b": ["b_x"]}, [], [{"runId": "r9", "endTime": 5, "assetSelection": [{"path": ["a_x"]}]}, {"runId": "r8", "endTime": 6, "assetSelection": None}])
    assert [(r["run_id"], r["ok"], r["cost"]) for r in local["a"]["runs"]] == [("r9", False, None)] and local["b"]["runs"] == []


def test_says_when_a_price_is_missing_and_when_there_is_more(monkeypatch):
    monkeypatch.setattr(agent_history, "RUNS_EACH", 2)
    nodes = [_node("a_x", _made("r3", 30, "x", cost_usd=1, agentic_unknown_cost_calls=2), _made("r2", 20, "x")), _node("a_y", _made("r1", 10, "y"))]
    found = histories({"a": ["a_x", "a_y"]}, nodes)["a"]
    assert found["more"] and [r["run_id"] for r in found["runs"]] == ["r3", "r2"] and not found["runs"][0]["cost_known"]


def test_a_skipped_step_isnt_counted():
    assert histories({"a": ["a_x"]}, [_node("a_x", _made("r1", 1, "x", skipped="true"))])["a"]["runs"][0]["steps"] == {}


def test_how_often_it_asked_and_how_much_it_wrote():
    steps = lambda **said: histories({"a": ["a_x"]}, [_node("a_x", _made("r1", 1, "x", **said))])["a"]["runs"][0]["steps"]["x"]
    assert (steps(n_llm_calls=3, text="word " * 20)["calls"], steps(text="word " * 20)["wrote"]) == (3, 25)
    assert steps(agentic_step_llm_calls=2, text="a" * 2000) | {"calls": 2, "wrote": None} == steps(agentic_step_llm_calls=2, text="a" * 2000)  # cut off: how long it was isn't known
