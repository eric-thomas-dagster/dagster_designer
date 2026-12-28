import socket

from app.api import dagster_webserver as web


def test_two_projects_opened_together_get_different_ports(monkeypatch):
    monkeypatch.setattr(web, "_promised_ports", {})
    first, second = web.port_for("a"), web.port_for("b")
    assert first != second
    assert web.port_for("a") == first  # a project that is started again keeps its own
    with socket.socket() as s:
        s.bind(("", first))
        assert web.port_for("a") not in (first, second)


def test_a_promise_runs_out(monkeypatch):
    monkeypatch.setattr(web, "_promised_ports", {})
    first = web.port_for("a")
    monkeypatch.setattr(web, "PROMISE_SECONDS", -1)
    assert web.port_for("b") == first
