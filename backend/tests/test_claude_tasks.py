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
    monkeypatch.setattr(claude_tasks, "_app_folders", lambda: [])
    return tmp_path


def test_a_handed_over_task_waits_and_a_newer_copy_takes_its_place():
    claude_tasks.receive([{"name": "Briefing", "prompt": "old", "schedule": "30 1 * * 1-5"}])
    claude_tasks.receive([{"name": "briefing", "prompt": "Résumé of the day", "schedule": "30 1 * * 1-5", "connectors": ["Gmail"]}])
    [task] = claude_tasks.listed()
    assert task["prompt"] == "Résumé of the day" and task["connectors"] == ["Gmail"]
    assert (task["schedule"], task["time_zone"]) == ("30 10 * * 1-5", "Asia/Tokyo")
    claude_tasks.forget(task["id"])
    assert claude_tasks.listed() == []


def test_the_same_name_in_two_accounts():
    claude_tasks.receive([{"name": "Brief", "prompt": "mine"}])
    claude_tasks.receive([{"name": "Brief", "prompt": "of work"}], "work")
    assert [(t["prompt"], t["account"]) for t in claude_tasks.listed()] == [("mine", None), ("of work", "work")]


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


def test_tasks_of_the_desktop_app(place, monkeypatch):
    monkeypatch.setattr(claude_tasks, "_app_folders", lambda: [place / "app"])
    monkeypatch.setattr(claude_tasks, "time_zone", lambda: "Europe/Paris")
    for side, name, more in (("claude-code-sessions", "brief", {"cronExpression": "0 7 * * 1-5", "cwd": "C:/work", "enabled": True}),
                             ("local-agent-mode-sessions", "inbox", {"displayName": "Tidy my inbox", "fireAt": 1, "enabled": False, "userSelectedFolders": ["C:/mail"]})):
        file = place / "claude" / "scheduled-tasks" / name / "SKILL.md"
        file.parent.mkdir(parents=True)
        file.write_text("---\nname: " + name + "\ndescription: d\n---\nDo it.", encoding="utf-8")
        kept = place / "app" / side / "a" / "b" / "scheduled-tasks.json"
        kept.parent.mkdir(parents=True)
        kept.write_text(json.dumps({"scheduledTasks": [{"id": name, "filePath": str(file), **more}, {"id": "x", "filePath": str(place / "secret.txt")}, "odd"]}), encoding="utf-8")
    found = [{k: t[k] for k in ("name", "description", "schedule", "time_zone", "app", "folder")} for t in claude_tasks.listed()]
    assert found == [  # each once, though its file is also in the folder of task files
        {"name": "brief", "description": "d", "schedule": "0 7 * * 1-5", "time_zone": "Europe/Paris", "app": "Code", "folder": "C:/work"},
        {"name": "Tidy my inbox", "description": "Switched off in Claude", "schedule": None, "time_zone": None, "app": "Cowork", "folder": "C:/mail"}]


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
    line = _answer([{"id": "trig_01Ab", "api_token_hint": "…x9", "name": "Brief", "enabled": False, "cron_expression": "0 11 * * *", "derived_state": {"prompt": "Go", "model": "claude-opus-5-5"}, "mcp_connections": [{"name": "Gmail"}],
                      "job_config": {"ccr": {"session_context": {"sources": [{"git_repository": {"url": "https://github.com/acme/briefs"}}]}}}},
                    {"name": "No prompt", "derived_state": {}}])
    assert claude_tasks._listed_in(line) == [{"name": "Brief", "prompt": "Go", "schedule": "0 11 * * *", "description": "Switched off in Claude", "connectors": ["Gmail"],
                                              "cloud_id": "trig_01Ab", "has_token": True, "repository": "acme/briefs", "model": "claude-opus-5-5"}]
    assert claude_tasks._listed_in(_answer([{"name": "Old", "derived_state": {"prompt": "Go", "model": ""}}]))[0]["model"] is None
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


def test_what_is_connected_to_the_account():
    line = json.dumps({"type": "system", "subtype": "init", "tools": ["ToolSearch", "mcp__claude_ai_Google_Drive__read_file", "mcp__local__x"], "mcp_servers": [
        {"name": "local", "status": "connected"}, {"name": "claude.ai Notion", "status": "needs-auth"}, {"name": "claude.ai Google Drive", "status": "connected"}]}).encode()
    assert claude_tasks._connected_in(line) == [
        {"id": "mcp__claude_ai_Google_Drive", "name": "Google Drive", "state": "ready", "tools": ["read_file"]},
        {"id": "mcp__claude_ai_Notion", "name": "Notion", "state": "signed_out", "tools": []}]
    assert claude_tasks._connected_in(b'{"type":"assistant"}') is None and claude_tasks._connected_in(b"oops") is None


def test_a_connector_that_was_late_is_asked_again(monkeypatch):
    answers = [[{"id": "a", "state": "ready"}, {"id": "b", "state": "late"}], [{"id": "a", "state": "late"}, {"id": "b", "state": "ready"}]]

    async def next_one(account):
        assert account == "work"
        return answers.pop(0)
    monkeypatch.setattr(claude_tasks, "_connected", next_one)
    assert [c["state"] for c in asyncio.run(claude_tasks.connectors("work"))] == ["ready", "ready"]
