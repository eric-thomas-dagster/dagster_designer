"""Trying an agent: what it works on, how it's followed, and what a connected AI and the open page get to see."""
import asyncio
from types import SimpleNamespace as C

import pytest

from app.services import agent_try, mcp_tools, project_watcher
from app.services.mcp_protocol import ToolError

P = "dagster_community_components."


def test_what_it_works_on():
    rows = {"orders": {"rows": [{"n": i} for i in range(9)]}}
    source = lambda settings, text="": agent_try.source_for(settings, text, rows.get)  # noqa: E731
    table = {"source": {"kind": "upstream_asset", "upstream_asset_key": "orders"}}
    assert source(table)["text"].count('"n"') == agent_try.ROWS
    assert source(table, "hello") == {"kind": "literal", "text": "hello"}
    assert source({"source": {"kind": "literal", "text": "a question"}})["text"] == "a question"
    for waits in ({}, {"source": {"kind": "literal", "text": "{input}"}}, {"source": {"kind": "event"}}, {"source": {"kind": "slack"}}):
        with pytest.raises(ValueError, match="Type something"):
            source(waits)
    with pytest.raises(ValueError, match="no saved rows"):
        source({"source": {"kind": "upstream_asset", "upstream_asset_key": "other"}})


def test_steps_are_followed_until_it_ends_or_is_stopped():
    job = {"state": "running", "steps": {}, "error": None, "process": None, "talks": {}}
    agent_try.take(job, {"step": "sort", "state": "running"})
    agent_try.take(job, {"step": "sort", "state": "done", "text": "refund"})
    assert job["steps"] == {"sort": {"state": "done", "text": "refund"}}
    agent_try._end(job, None)
    agent_try.take(job, {"finished": True, "ok": True})
    assert job["state"] == "stopped"


@pytest.fixture
def helper(monkeypatch):
    project = C(id="p", components=[C(id="helper", component_type=f"{P}AgenticPipelineComponent", attributes={"steps": [{"id": "answer"}], "api_key": "sk-secret-value"}),
                                    C(id="orders", component_type=f"{P}DataframeFromCsvComponent", attributes={})])
    monkeypatch.setattr(mcp_tools, "_project", lambda ref: project)
    seen = []
    monkeypatch.setitem(project_watcher._subscribers, "p", [seen])
    return seen


def test_a_connected_ai_tries_one_and_the_page_follows(helper, monkeypatch):
    from app.api import agents

    async def start(project, settings, text):
        if not text:
            raise ValueError("Type something for it to work on.")
        return "job"

    monkeypatch.setattr(agents, "start_try", start)
    monkeypatch.setattr(agent_try, "status", lambda job: {"state": "done", "error": None, "steps": {"answer": {"state": "done", "text": "x" * 9000, "cost": 0.002, "note": None}}})
    r = asyncio.run(mcp_tools.try_agent("p", "helper", "hi"))
    assert r["ok"] and len(r["steps"]["answer"]["text"]) == mcp_tools._TRIED_CHARS and r["steps"]["answer"]["shortened"].startswith(f"Only the first {mcp_tools._TRIED_CHARS} of ") and "read" not in r and r["cost_usd"] == 0.002 and "note" not in r["steps"]["answer"]
    assert [(e["kind"], e["state"], e["job"]) for e in helper] == [("agent", "trying", "job")]
    assert "sk-secret-value" not in str(helper)
    with pytest.raises(ToolError, match="Pass text"):
        asyncio.run(mcp_tools.try_agent("p", "helper"))
    with pytest.raises(ToolError, match="isn't an agent"):
        asyncio.run(mcp_tools.try_agent("p", "orders", "hi"))


def test_a_try_that_was_stopped_or_has_no_price_says_so(helper, monkeypatch):
    from app.api import agents

    async def start(*_):
        return "job"

    now = {"state": "stopped", "error": None, "steps": {"answer": {"state": "running"}}}
    monkeypatch.setattr(agents, "start_try", start)
    monkeypatch.setattr(agent_try, "status", lambda job: now)
    r = asyncio.run(mcp_tools.try_agent("p", "helper", "hi"))
    assert r["ok"] is False and "was stopped" in r["error"] and "cost_usd" not in r
    now.update(state="done", steps={"answer": {"state": "done", "text": "ok", "cost": None}, "sort": {"state": "done", "cost": 0.0}})
    assert asyncio.run(mcp_tools.try_agent("p", "helper", "hi"))["cost_usd"] == 0
    now["steps"]["sort"]["cost"] = None
    assert "cost_usd" not in asyncio.run(mcp_tools.try_agent("p", "helper", "hi"))  # nobody knows: that isn't free


def test_the_page_is_told_how_building_went(helper):
    async def works():
        return 1

    async def fails():
        raise ToolError("no")

    assert asyncio.run(mcp_tools._shown_live("p", {"helper": {"steps": []}}, works())) == 1
    with pytest.raises(ToolError):
        asyncio.run(mcp_tools._shown_live("p", {"helper": {"steps": []}}, fails()))
    assert [e["state"] for e in helper] == ["building", "added", "building", "failed"]
    project_watcher.announce("p")
    project_watcher.announce("p")
    assert [e["kind"] for e in helper].count("modified") == 1 and len(helper) == 5


def test_an_approval_has_to_say_what_is_approved():
    schema = {"attributes": {"steps": {"type": "array"}}}
    asked = lambda step: mcp_tools.setting_problems("agentic_pipeline", schema, {"steps": [{"id": "ok", "op": "approve", **step}]}, partial=True)  # noqa: E731
    assert "ignores inputs" in "".join(asked({"inputs": {"text": {"from": "draft"}}}))
    assert not asked({"source": "draft"})


def test_a_connected_ai_hears_how_to_try_an_agent(helper, monkeypatch):
    async def nothing(*_):
        return {}

    async def component(cid):
        return None, None

    monkeypatch.setattr(mcp_tools, "_assets", lambda p: [{"asset": "helper_answer", "step": "helper"}])
    monkeypatch.setattr(mcp_tools, "_catalog", nothing)
    monkeypatch.setattr(mcp_tools, "_component", component)
    monkeypatch.setattr(mcp_tools.test_run, "held_back", lambda *a: "it asks an AI")
    r = asyncio.run(mcp_tools.test_project("p"))
    assert r["ok"] is None and "try_agent with step 'helper'" in r["next"]


def test_one_step_again_with_the_answers_of_the_others(monkeypatch, tmp_path):
    sent = []
    monkeypatch.setattr(agent_try.threading, "Thread", lambda target, args, daemon: C(start=lambda: sent.append(args[3])))
    request = {"attributes": {"steps": [{"id": "find"}, {"id": "write"}, {"id": "send"}]}}
    first = agent_try.start("one", tmp_path, tmp_path, request)
    with pytest.raises(ValueError, match="no answers yet"):
        agent_try.start("one", tmp_path, tmp_path, request, "write", first)
    agent_try._tries[first]["state"] = "running"
    for step in ("find", "write"):
        agent_try.take(agent_try._tries[first], {"step": step, "state": "done", "text": step, "kept": {"text": step, "rows": [1]}})
    assert "kept" not in agent_try.status(first)["steps"]["find"]  # not for the screen
    second = agent_try.start("one", tmp_path, tmp_path, request, "write", first)
    assert sent[-1]["only"] == "write" and sent[-1]["kept"] == {"find": {"text": "find", "rows": [1]}}
    assert list(agent_try.status(second)["steps"]) == ["find"]
    with pytest.raises(ValueError, match="aren't there any more"):  # the first one made way
        agent_try.start("one", tmp_path, tmp_path, request, "write", first)
    agent_try._tries.pop(second)


def test_one_step_again_with_the_answers_of_a_real_run(monkeypatch, tmp_path):
    sent = []
    monkeypatch.setattr(agent_try.threading, "Thread", lambda target, args, daemon: C(start=lambda: sent.append(args[3])))
    request = {"attributes": {"steps": [{"id": "sort"}, {"id": "write"}]}}
    job = agent_try.start("one", tmp_path, tmp_path, request, "write", given={"sort": {"text": "refund", "picked": "refund"}, "write": {"text": "Dear"}})
    assert sent[-1]["only"] == "write"
    assert sent[-1]["kept"] == {"sort": {"text": "refund", "outcome": "refund", "label": "refund", "selected_specialist": "refund"}}
    agent_try._tries.pop(job)
    with pytest.raises(ValueError, match="isn't in this agent"):
        agent_try.start("one", tmp_path, tmp_path, request, "gone", given={})


def test_a_step_is_answered_instead_of_started_over(monkeypatch, tmp_path):
    sent = []
    monkeypatch.setattr(agent_try.threading, "Thread", lambda target, args, daemon: C(start=lambda: sent.append(args[3])))
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "claude"))
    request = {"attributes": {"steps": [{"id": "find"}, {"id": "write", "op": "claude_code"}]}}
    made = tmp_path / "made"
    session = "e35d27dc-258f-44d5-a3a2-5ab240e8f71b"
    talk = {"session": session, "folder": str(made), "made": str(made), "account": None}
    conversation = tmp_path / "claude" / "projects" / "made" / f"{session}.jsonl"
    conversation.parent.mkdir(parents=True)
    conversation.write_text("{}", encoding="utf-8")
    made.mkdir()

    first = agent_try.start("talk", tmp_path, tmp_path, request)
    job = agent_try._tries[first]
    job["state"] = "running"
    agent_try.take(job, {"step": "find", "state": "done", "text": "found", "kept": {"text": "found"}})
    agent_try.take(job, {"step": "write", "state": "running", "talk": talk})
    assert "can_reply" not in job["steps"]["write"]
    agent_try.take(job, {"step": "write", "state": "done", "text": "long", "kept": {"text": "long"}, "talk": talk})
    assert agent_try.status(first)["steps"]["write"] == {"state": "done", "text": "long", "can_reply": True}

    second = agent_try.start("talk", tmp_path, tmp_path, request, "write", first, "shorter")
    assert sent[-1]["reply"] == "shorter" and sent[-1]["talk"] == talk and sent[-1]["kept"] == {"find": {"text": "found"}}
    job = agent_try._tries[second]
    job["state"] = "running"
    agent_try.take(job, {"step": "write", "state": "running"})
    agent_try.stop(second)  # what it said before still stands, and it can be asked again
    assert agent_try.status(second)["steps"]["write"]["text"] == "long"
    third = agent_try.start("talk", tmp_path, tmp_path, request, "write", second, "politely")
    assert conversation.exists() and made.exists()

    fourth = agent_try.start("talk", tmp_path, tmp_path, request)  # starting over: nothing of it stays behind
    assert not conversation.exists() and not made.exists() and third not in agent_try._tries
    agent_try._tries[fourth]["kept"] = {"find": {}}
    with pytest.raises(ValueError, match="Try it once more"):
        agent_try.start("talk", tmp_path, tmp_path, request, "write", fourth, "shorter")
    agent_try._tries.pop(fourth)


def test_a_program_gets_the_time_its_step_allows():
    assert agent_try.longest({"steps": [{"op": "generate"}]}) == agent_try.LONGEST
    assert agent_try.longest({"steps": [{"op": "claude_code", "timeout_seconds": 2400}]}) == 2460
    assert agent_try.longest({"steps": [{"op": "claude_code"}, {"op": "codex"}]}) == 3720


def test_what_a_run_needs_to_change_an_earlier_answer():
    from app.services.agent_steps import change_config
    agent = {"asset_name_prefix": "brief", "steps": [{"id": "find", "op": "tool_use_loop"}, {"id": "rows", "op": "extract"}, {"id": "write", "op": "claude_code"},
                                                     {"id": "title", "op": "llm_call"}]}
    said = {"find": "found", "rows": "[1]", "write": "old", "title": "t"}
    # rows and fields aren't in the text, so that step runs again; what comes after always does
    assert change_config(agent, "write", "shorter", said) == {"ops": {"brief_pipeline": {"config": {"change": {
        "step": "write", "words": "shorter", "answers": {"find": "found", "write": "old"}}}}}}
    for step, words in (("rows", "Only a step"), ("gone", "isn't in this agent")):
        with pytest.raises(ValueError, match=words):
            change_config(agent, step, "x", said)
    with pytest.raises(ValueError, match="isn't there any more"):
        change_config(agent, "write", "x", {})


@pytest.mark.parametrize("split, key", [("hourly", "2026-12-30-23:00"), ("daily", "2026-12-30"), ("weekly", "2026-12-27"), ("monthly", "2026-12-01")])
def test_a_try_is_told_the_date_it_stands_for(monkeypatch, split, key):
    class Now(agent_try.datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 12, 31, 4, 30, tzinfo=agent_try.ZoneInfo("UTC")).astimezone(tz)
    monkeypatch.setattr(agent_try, "datetime", Now)
    settings = {"partition_type": split, "partition_timezone": "America/New_York", "source": {"kind": "literal", "text": "Sales of {partition_key}"}}
    assert agent_try.source_for(settings, "", None)["text"] == f"Sales of {key}"
    with pytest.raises(ValueError, match="There is no time zone 'Mars/Base'"):
        agent_try.source_for({**settings, "partition_timezone": "Mars/Base"}, "", None)


def test_a_time_filled_in_later_does_not_stop_a_try():
    assert agent_try.longest({"steps": [{"op": "claude_code", "timeout_seconds": "{{ env.TIMEOUT }}"}]}) == 1860


@pytest.mark.skipif(agent_try.os.name == "nt", reason="Windows ends the whole tree by itself")
def test_stopping_a_try_ends_what_it_started(monkeypatch, tmp_path):
    import sys
    import time
    script = tmp_path / "try.py"
    script.write_text("import subprocess, sys, time\nsys.stdin.read()\nchild = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                      "print('@@TRY {\"step\": \"a\", \"state\": \"running\", \"text\": \"%d\"}' % child.pid, flush=True)\ntime.sleep(60)\n", encoding="utf-8")
    monkeypatch.setattr(agent_try, "SCRIPT", script)
    monkeypatch.setattr(agent_try.component_dependencies, "ensure_dependencies", lambda *a: {"failed": None})

    def gone(pid):
        for _ in range(50):
            if agent_try.subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()[:1] in ("", "Z"):
                return True
            time.sleep(0.1)
        agent_try.os.kill(pid, 9)
        return False

    for end in (agent_try.stop, lambda _job: agent_try._forget_all()):  # by the person, and when Designer closes
        job = agent_try.start("tree", agent_try.Path(sys.executable), tmp_path, {"attributes": {"steps": []}})
        while not agent_try.status(job)["steps"]:
            assert agent_try.status(job)["state"] != "failed", agent_try.status(job)["error"]
            time.sleep(0.05)
        child = int(agent_try.status(job)["steps"]["a"]["text"])
        end(job)
        assert gone(child)
    agent_try._tries.clear()


def test_a_tool_finds_the_saved_connection_it_reads(monkeypatch, tmp_path):
    """Tables of a saved database: the tool looks its connection up in the project's files, so it has to hear where they are."""
    from types import SimpleNamespace

    monkeypatch.syspath_prepend(str(agent_try.SCRIPT.parent))
    import try_agent

    (tmp_path / "src" / "shop" / "defs").mkdir(parents=True)
    monkeypatch.chdir(tmp_path)

    class Tables:
        model_fields = {"name": None, "sql_resource_key": None}

        def __init__(self, name, sql_resource_key=None):
            self.name = name

        def build_defs(self, context):
            return SimpleNamespace(resources={self.name: context.path})

    monkeypatch.setattr(try_agent, "library_class", lambda name: Tables)
    made = try_agent.resources_for({"tables"}, [{"key": "tables", "type": "x.Tables", "attributes": {"name": "tables", "sql_resource_key": "shop_db"}},
                                                {"key": "shop_db", "type": "x.Tables", "attributes": {"name": "shop_db"}}, {"key": "other", "type": "x.Tables", "attributes": {"name": "other"}}])
    assert made == dict.fromkeys(("tables", "shop_db"), tmp_path / "src" / "shop" / "defs")


def test_a_table_that_ran_but_was_never_looked_at_is_read_first(monkeypatch):
    """Trying an agent said "Run it first" about a table that had just run, because nobody had opened its rows yet."""
    from app.api import agents, assets
    kept, looked = {}, []

    async def look(project, asset):
        looked.append(asset)
        kept[asset] = {"rows": [{"id": 1}]}

    monkeypatch.setattr(agents.test_run, "saved_rows", lambda project, asset: kept.get(asset))
    monkeypatch.setattr(assets, "preview_asset_data", look)
    for _ in range(2):
        asyncio.run(agents._rows_of_the_last_run("p", {"kind": "upstream_asset", "upstream_asset_key": "reviews"}))
    asyncio.run(agents._rows_of_the_last_run("p", {"kind": "literal", "text": "hello"}))
    assert looked == ["reviews"]


def test_a_connected_ai_hears_that_a_try_reads_only_the_first_rows(helper, monkeypatch):
    """It took the five rows of a try for all there were, and told the person that messages were missing."""
    from app.api import agents

    async def start(project, settings, text):
        return "job"

    monkeypatch.setattr(agents, "start_try", start)
    monkeypatch.setattr(agent_try, "status", lambda job: {"state": "done", "error": None, "steps": {"answer": {"state": "done", "text": "Fine"}}})
    mcp_tools._project("p").components[0].attributes["source"] = {"kind": "upstream_asset", "upstream_asset_key": "messages"}
    assert asyncio.run(mcp_tools.try_agent("p", "helper"))["read"].startswith("The first 5 rows of messages")
    assert "read" not in asyncio.run(mcp_tools.try_agent("p", "helper", "hi"))


def test_a_folder_of_the_project_is_found_by_a_try(tmp_path):
    steps = {"steps": [{"op": "claude_code", "working_directory": "{{ project_root }}/shop", "prompt": "Say \"hi\""}]}
    assert agent_try.at_home(steps, tmp_path)["steps"][0] == {**steps["steps"][0], "working_directory": f"{tmp_path.as_posix()}/shop"}
