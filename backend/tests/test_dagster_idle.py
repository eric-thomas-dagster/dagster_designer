"""A project that was left stops its Dagster, unless something in it still needs it."""
import asyncio

import pytest

from app.api import dagster_webserver as servers
from app.services import dagster_idle as idle

NOTHING = {"busy": False, "schedules": [], "triggers": []}


@pytest.fixture
def two(monkeypatch, tmp_path):
    """Two projects with a Dagster; "b" is on screen and "a" was left ten minutes ago."""
    clock = [10_000.0]
    monkeypatch.setattr(idle.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(servers, "_project_ports", {"a": (3000, 1), "b": (3001, 2)})
    monkeypatch.setattr(servers, "_starting_projects", set())
    monkeypatch.setattr(servers, "_project_path_for_id", lambda p: tmp_path / p)
    monkeypatch.setattr(idle.psutil, "pid_exists", lambda pid: True)
    ended = []
    monkeypatch.setattr(servers, "stop_dev_server_family", lambda path: ended.append(path.name) or [1])
    monkeypatch.setattr(idle, "_seen", {"a": clock[0] - 600})
    monkeypatch.setattr(idle, "_kept", {})
    monkeypatch.setattr(idle, "_app_said", float("-inf"))
    answer = {"is": dict(NOTHING)}

    async def ask(port):
        return answer["is"]

    monkeypatch.setattr(idle, "_ask", ask)
    return clock, ended, answer


def test_the_one_that_was_left_stops_and_the_one_on_screen_stays(two):
    _, ended, _ = two
    idle.on_screen("b")
    assert asyncio.run(idle.look()) == ["a"] and ended == ["a"]
    assert list(servers._project_ports) == ["b"] and not servers._starting_projects


def test_it_stays_for_a_few_minutes_and_while_the_app_is_closed(two):
    clock, ended, _ = two
    assert asyncio.run(idle.look()) == []  # nobody said anything: the app is closed
    idle.on_screen("a")
    clock[0] += 200
    idle.on_screen("b")
    assert asyncio.run(idle.look()) == [] and ended == []


@pytest.mark.parametrize("why", [{"busy": True}, {"schedules": ["daily"]}, {"triggers": ["slack"]}])
def test_it_stays_while_something_needs_it_and_says_so(two, why):
    _, ended, answer = two
    answer["is"] = {**NOTHING, **why}
    idle.on_screen("b")
    assert asyncio.run(idle.look()) == [] and ended == []
    assert idle.still_running("b") == [{"project_id": "a", **NOTHING, **why}]
    idle.on_screen("a")
    assert idle.still_running("a") == []


def test_no_answer_never_stops_it(two):
    _, ended, answer = two
    answer["is"] = None
    idle.on_screen("b")
    assert asyncio.run(idle.look()) == [] and ended == []


def _data(sensors, load="LOADED"):
    return {"runsOrError": {"results": []}, "partitionBackfillsOrError": {"results": []},
            "workspaceOrError": {"locationEntries": [{"loadStatus": load}]},
            "repositoriesOrError": {"nodes": [{"schedules": [{"name": "off", "scheduleState": {"status": "STOPPED"}}], "sensors": sensors}]}}


def test_what_counts_as_needed():
    on = {"status": "RUNNING"}
    said = idle.needs(_data([{"name": "slack", "sensorType": "STANDARD", "sensorState": on}, {"name": "failed", "sensorType": "RUN_STATUS", "sensorState": on}]))
    assert said == {**NOTHING, "triggers": ["slack"]}
    assert idle.needs(_data([], load="LOADING")) is None
    assert idle.needs({**_data([]), "runsOrError": {}}) is None
