import asyncio
import json

import pytest

from app.services import claude_tasks, mcp_tools
from app.services.mcp_protocol import ToolError


@pytest.fixture(autouse=True)
def place(tmp_path, monkeypatch):
    monkeypatch.setattr(claude_tasks.settings, "data_dir", tmp_path)
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "claude"))
    monkeypatch.setattr(claude_tasks, "time_zone", lambda: "Asia/Tokyo")  # nine hours ahead all year
    return tmp_path


def test_a_handed_over_task_waits_and_a_newer_copy_takes_its_place():
    claude_tasks.receive([{"name": "Briefing", "prompt": "old", "schedule": "30 1 * * 1-5"}])
    claude_tasks.receive([{"name": "briefing", "prompt": "Résumé of the day", "schedule": "30 1 * * 1-5", "connectors": ["Gmail"]}])
    [task] = claude_tasks.listed()
    assert task["prompt"] == "Résumé of the day" and task["connectors"] == ["Gmail"]
    assert (task["schedule"], task["time_zone"]) == ("30 10 * * 1-5", "Asia/Tokyo")
    claude_tasks.forget(task["id"])
    assert claude_tasks.listed() == []


@pytest.mark.parametrize("cron, zone, expected", [
    ("0 11 * * *", None, ("0 20 * * *", "Asia/Tokyo")),
    ("0 20 * * *", "UTC", ("0 5 * * *", "Asia/Tokyo")),
    ("0 20 * * 1-5", "UTC", ("0 20 * * 1-5", "UTC")),  # another weekday in Tokyo
    ("*/15 * * * *", "UTC", ("*/15 * * * *", "UTC")),
    ("0 7 * * *", "Asia/Tokyo", ("0 7 * * *", "Asia/Tokyo")),
    ("0 7 * * *", "Not/AZone", ("0 7 * * *", "Not/AZone")),
    (None, None, (None, None)),
])
def test_the_schedule_on_this_clock(cron, zone, expected):
    assert claude_tasks.local_schedule(cron, zone) == expected


def test_task_files_on_this_computer(place):
    for name, text in {"brief": "---\nname: Prospect brief\ndescription: Nightly\n---\n\nPrepare {the} brief.", "plain": "Just do it.", "empty": "---\nname: x\n---\n"}.items():
        folder = place / "claude" / "scheduled-tasks" / name
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(text, encoding="utf-8")
    found = claude_tasks.listed()
    assert [(t["name"], t["prompt"]) for t in found] == [("Prospect brief", "Prepare {the} brief."), ("plain", "Just do it.")]


def test_a_broken_list_is_an_empty_one(place):
    (place / "claude_tasks.json").write_text("{oops", encoding="utf-8")
    assert claude_tasks.listed() == []


def test_the_tool_says_what_happens_next():
    said = asyncio.run(mcp_tools.bring_claude_tasks([{"name": "Briefing", "prompt": "Go", "schedule": "0 11 * * *"}]))
    assert said["waiting"] == ["Briefing"] and "Agents" in said["next"]
    assert json.loads((claude_tasks.settings.data_dir / "claude_tasks.json").read_text(encoding="utf-8"))
    with pytest.raises(ToolError, match="five fields"):
        asyncio.run(mcp_tools.bring_claude_tasks([{"name": "a", "prompt": "b", "schedule": "daily"}]))
    with pytest.raises(ToolError, match="whole prompt"):
        asyncio.run(mcp_tools.bring_claude_tasks([{"name": "a"}]))


def _answer(tasks):
    return json.dumps({"type": "user", "tool_use_result": {"status": 200, "json": json.dumps({"data": tasks})}}).encode()


def test_reads_the_tasks_from_the_tools_answer():
    line = _answer([{"name": "Brief", "enabled": False, "cron_expression": "0 11 * * *", "derived_state": {"prompt": "Go"}, "mcp_connections": [{"name": "Gmail"}]},
                    {"name": "No prompt", "derived_state": {}}])
    assert claude_tasks._listed_in(line) == [{"name": "Brief", "prompt": "Go", "schedule": "0 11 * * *", "description": "Switched off in Claude", "connectors": ["Gmail"]}]
    assert claude_tasks._listed_in(b'{"type":"assistant"}') is None and claude_tasks._listed_in(b"not json") is None
    assert claude_tasks._listed_in(b'{"type":"user","tool_use_result":"Error: denied"}') is None


@pytest.mark.parametrize("asked, decision", [
    ({"tool_name": "RemoteTrigger", "tool_input": {"action": "list"}}, "allow"),
    ({"tool_name": "RemoteTrigger", "tool_input": {"action": "run"}}, "deny"),
    ({"tool_name": "RemoteTrigger", "tool_input": {"action": "delete"}}, "deny"),
    ({"tool_name": "Bash", "tool_input": {}}, "deny"),
])
def test_claude_may_only_list(asked, decision):
    import subprocess
    import sys
    out = subprocess.run([sys.executable, "-c", claude_tasks._ONLY_LIST], input=json.dumps(asked), capture_output=True, text=True, encoding="utf-8")
    assert json.loads(out.stdout)["hookSpecificOutput"]["permissionDecision"] == decision


def test_without_claude_code_it_says_so(monkeypatch):
    monkeypatch.setattr(claude_tasks, "find_claude_cli", lambda: None)
    with pytest.raises(ValueError, match="isn't installed"):
        asyncio.run(claude_tasks.read_from_claude())
