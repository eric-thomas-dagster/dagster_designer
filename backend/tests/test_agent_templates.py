"""GET /templates/agents and /pipelines: the ready-made templates from the component library, and what happens without a connection."""
import httpx
import pytest
from fastapi.testclient import TestClient

from app.api import templates_registry as reg
from app.main import app

client = TestClient(app, base_url="http://localhost")


@pytest.fixture
def library(monkeypatch):
    monkeypatch.setattr(reg, "_designer_templates", {})
    state = {"answer": {"templates": [{"id": "a"}]}, "calls": 0}

    async def get(self, url, **kwargs):
        state["calls"] += 1
        if isinstance(state["answer"], Exception):
            raise state["answer"]
        return httpx.Response(200, json=state["answer"], request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx.AsyncClient, "get", get)
    return state


def test_read_once_and_kept_when_the_connection_goes(library):
    for _ in range(2):
        assert client.get("/api/v1/templates/agents").json() == {"templates": [{"id": "a"}]}
    assert library["calls"] == 1
    reg._designer_templates["agents"]["until"] = 0.0
    library["answer"] = httpx.ConnectError("offline")
    assert client.get("/api/v1/templates/agents").json() == {"templates": [{"id": "a"}]}


@pytest.mark.parametrize("answer", [httpx.ConnectError("offline"), ["not", "a", "file"], {"templates": None}])
def test_nothing_when_it_cannot_be_read(library, answer):
    library["answer"] = answer
    assert client.get("/api/v1/templates/agents").json() == {"templates": []}


def test_pipelines_are_kept_apart_from_agents(library):
    client.get("/api/v1/templates/agents")
    library["answer"] = {"templates": [{"id": "p"}], "parts": {}}
    assert client.get("/api/v1/templates/pipelines").json() == {"templates": [{"id": "p"}], "parts": {}}
    assert client.get("/api/v1/templates/agents").json() == {"templates": [{"id": "a"}]}
