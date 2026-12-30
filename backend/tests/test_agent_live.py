"""Which step an agent is at in the run that is going on now, read from the lines the library writes."""
import asyncio

from app.services.agent_live import follow, going


def _line(at, message, kind="LogMessageEvent", key="inbox_pipeline"):
    return {"__typename": kind, "message": message, "timestamp": str(at * 1000), "stepKey": key}


START = _line(10, 'Started execution of step "inbox_pipeline".', "ExecutionStepStartEvent")
LINES = [
    _line(1, "Loaded 6 rows, 2 columns", key="messages"), START,
    _line(11, "[step 'replies'] op='route'"), _line(11, "[route:replies] per_item: 6 item(s) × max_concurrent=1"),
    _line(40, "[step 'checked'] op='tool_use_loop'"),
    _line(41, "[tool_use_loop] discovering tools on 'help_docs_kb_lookup' (stdio)"),
    _line(47, "[tool_use_loop iter=1] shop__run_query({'sql': 'SELECT order FROM main.orders WHER) → 903ms 370 chars"),
    _line(55, "[tool_use_loop iter=1] help__search_knowledge({'query': 'late'}) → 7670ms 804 chars"),
]


def test_the_step_at_work_and_what_it_looked_up():
    agent = follow(LINES)["inbox"]
    assert agent["since"] == 10 and agent["now"] == "checked"
    assert agent["steps"]["replies"] == {"state": "done", "tools": [], "seconds": 29.0}
    assert agent["steps"]["checked"] == {"state": "running", "since": 40, "tools": ["shop__run_query", "help__search_knowledge"]}


def test_a_step_that_is_not_needed_and_a_claude_step():
    agent = follow([START, _line(11, "[step 'refund'] op='llm_call' SKIPPED (label is 'other')"), _line(12, "[step 'brief'] op='claude_code'"), _line(13, "[claude_code:brief] Read")])["inbox"]
    assert agent["steps"]["refund"] == {"state": "skipped"}
    assert agent["now"] == "brief" and agent["steps"]["brief"]["tools"] == ["Read"]


def test_nothing_is_said_once_it_is_over():
    assert follow([*LINES, _line(90, "Finished", "ExecutionStepSuccessEvent")]) == {}
    assert follow([*LINES, _line(90, "Failed", "ExecutionStepFailureEvent")]) == {}


def test_only_runs_with_an_agent_are_read_and_long_logs_in_pages():
    asked = []

    async def ask(query, values):
        asked.append(values)
        if "runsOrError" in query:
            return {"runsOrError": {"results": [{"runId": "table", "stepKeysToExecute": ["orders"]}, {"runId": "agent", "stepKeysToExecute": ["messages", "inbox_pipeline"]}]}}
        first = values["after"] is None
        return {"logsForRun": {"events": LINES[:4] if first else LINES[4:], "cursor": "4" if first else "8", "hasMore": first}}

    found = asyncio.run(going(ask))
    assert [(a["agent"], a["run_id"], a["now"]) for a in found] == [("inbox", "agent", "checked")]
    assert asked == [{}, {"run": "agent", "after": None}, {"run": "agent", "after": "4"}]


def test_dagster_not_there():
    async def ask(query, values):
        return None
    assert asyncio.run(going(ask)) == []
