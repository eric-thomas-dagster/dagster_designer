import asyncio

from app.services import local_time, mcp_tools


def test_it_is_a_name_schedules_take(monkeypatch):
    monkeypatch.delenv("TZ", raising=False)
    zone = local_time.time_zone()
    assert zone is None or zone == "UTC" or "/" in zone
    monkeypatch.setenv("TZ", "Europe/Paris")
    assert local_time.time_zone() == "Europe/Paris"
    monkeypatch.setenv("TZ", "EST5EDT,M3.2.0,M11.1.0")
    assert local_time.time_zone() is None


def test_claude_is_told_which_time_zone_a_named_time_is_in(monkeypatch):
    monkeypatch.setattr(mcp_tools.project_service, "list_projects_summary", lambda: [])
    monkeypatch.setattr(mcp_tools, "time_zone", lambda: "Europe/Paris")
    assert "Europe/Paris" in asyncio.run(mcp_tools.list_projects())["schedules"]
    monkeypatch.setattr(mcp_tools, "time_zone", lambda: None)
    assert "ask the user" in asyncio.run(mcp_tools.list_projects())["schedules"]
