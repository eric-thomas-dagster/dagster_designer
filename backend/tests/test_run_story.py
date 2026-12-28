"""Explaining a run: what the assistant is given, and what it is never given."""
import asyncio
from types import SimpleNamespace

import pytest

from app.api import projects, runs
from app.services import run_story


def _event(**k): return runs.LogEvent(**{"type_name": "LogMessageEvent", "level": "INFO", **k})
def _detail(**k): return runs.RunDetailResponse(**{"run_id": "r", "status": "FAILURE", "job_name": "shop", "source": "local", "start_time": 10.0, "end_time": 25.0, **k})


@pytest.mark.parametrize("text, secret", [
    ("could not reach postgres://shop:hunter22@db/x", "hunter22"), ("Authorization: Bearer abcdef123456", "abcdef123456"),
    ("api_key=abc12345", "abc12345"), ('{"password": "pa55word"}', "pa55word"), ("used sk-" + "a1" * 12, "a1a1a1")])
def test_a_secret_in_the_log_is_not_passed_on(text, secret):
    assert secret not in run_story.without_secrets(text) and "(hidden)" in run_story.without_secrets(text)


def test_ordinary_text_is_left_alone():
    for text in ("read 20 rows from orders.csv in 3 seconds", "ModuleNotFoundError: No module named 'openpyxl'", "https://example.com/a?b=1"):
        assert run_story.without_secrets(text) == text


def test_the_reason_comes_first_and_a_check_that_did_not_pass_is_not_called_a_failure():
    events = [_event(message="x" * 900) for _ in range(300)] + [_event(type_name="ExecutionStepFailureEvent", level="ERROR", step_key="clean", message="No module named 'openpyxl'")]
    checks = [runs.NotPassed(asset="orders", check="rows", result="fail"), runs.NotPassed(asset="orders", check="late", result="error")]
    story = run_story.tell(_detail(steps=[runs.RunStep(step_key="load", status="SUCCESS"), runs.RunStep(step_key="clean", status="FAILURE")]), events, checks, [])
    assert story.index("openpyxl") < story.index("STEPS (2)") and story.index("- clean") < story.index("- load") and len(story) <= run_story.CHARS
    assert "orders, rows: ran, and the data did not pass" in story and "orders, late: could not run" in story


@pytest.fixture
def one_run(monkeypatch, tmp_path):
    asked = []

    async def detail(*a): return _detail(tags={"dagster/schedule_name": "daily"})
    async def logs(*a, cursor=None, limit=0): return runs.RunLogsResponse(events=[_event(message=f"page {cursor}")], cursor="2", has_more=cursor is None, source="local")
    async def checks(*a): raise RuntimeError("no")
    async def earlier(*a): return SimpleNamespace(runs=[runs.Run(run_id="r0", status="SUCCESS", start_time=1.0, end_time=2.0, source="local")])
    async def answer(system, prompt, project, history=None, only_look=False):
        asked.append((prompt, history, only_look))
        return "It stopped.", []
    for name, fake in {"get_run_detail": detail, "get_run_logs": logs, "checks_not_passed": checks, "query_runs": earlier}.items():
        monkeypatch.setattr(runs, name, fake)
    monkeypatch.setattr(projects, "_call_llm_with_mcp", answer)
    monkeypatch.setattr(runs.project_service, "get_project", lambda pid: SimpleNamespace(is_dagster_plus=False, components=[]))
    monkeypatch.setattr(runs.project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(runs, "_explained", {})
    return asked


def test_it_reads_the_whole_log_and_explains_a_finished_run_once(one_run):
    ask = lambda **k: asyncio.run(runs.explain_run("p", "r", runs.ExplainRequest(**k)))
    assert ask().answer == ask().answer == "It stopped."
    (prompt, _, only_look), = one_run
    assert "page None" in prompt and "page 2" in prompt and "the schedule daily" in prompt and "success (1.0 seconds)" in prompt and only_look and "may have been removed" in prompt
    ask(question="How do I fix it?", history=[{"role": "assistant", "content": "It stopped."}])
    assert one_run[1][0].endswith("QUESTION: How do I fix it?") and one_run[1][1]


def test_a_live_run_says_why_it_failed():
    said = runs._with_reason('Execution of step "a" failed.', {"message": "DagsterExecutionStepExecutionError", "causes": [{"message": "KeyError: 'x'"}]})
    assert said.endswith("KeyError: 'x'") and runs._with_reason("fine", None) == "fine"


def test_only_tools_that_look_are_offered(monkeypatch):
    seen = []

    class Mcp:
        def __init__(self, *a): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): pass
        async def list_tools(self): return [{"name": n} for n in ("get_run", "list_runs", "terminate_run", "launch_job_run", "delete_dynamic_partitions")]

    async def loop(system, prompt, turns, mcp, tools, most):
        seen.append([t["name"] for t in tools])
        return "", []
    from app.services import dagster_plus_mcp
    monkeypatch.setattr(dagster_plus_mcp, "DagsterPlusMcpSession", Mcp)
    monkeypatch.setattr(projects, "_run_mcp_tool_loop", loop)
    monkeypatch.setattr(projects, "project_dagster_plus_token", lambda p: "t")
    live = SimpleNamespace(is_dagster_plus=True, dagster_plus_org="o", dagster_plus_region=None, dagster_plus_deployment="d")
    asyncio.run(projects._call_llm_with_mcp("s", "u", live, only_look=True))
    assert seen == [["get_run", "list_runs"]]


def test_only_checks_that_ran_and_passed_are_counted():
    event = lambda kind: runs.LogEvent(type_name=kind, message="x")  # noqa: E731
    events = [event("AssetCheckEvaluationPlannedEvent")] * 3 + [event("AssetCheckEvaluationEvent")] * 2
    failed, broken = runs.NotPassed(asset="orders", check="rows", result="fail"), runs.NotPassed(asset="orders", check="late", result="error")
    assert "\n1 check passed." in run_story.tell(_detail(), events, [failed, broken], [])
    assert "passed." not in run_story.tell(_detail(), events[:3], [broken], []) and "passed." not in run_story.tell(_detail(), events, None, [])
