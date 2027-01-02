"""The Connections page: saving a key, and what it says about each connection."""
from types import SimpleNamespace

import pytest
from dotenv import dotenv_values

from app.services import connections


@pytest.mark.parametrize("value", ["xoxb-1", "p@ss word", "a#b$HOME", 'say "hi"', "back\\slash", "it's # odd"])
def test_a_saved_key_reads_back_the_same(tmp_path, value):
    (tmp_path / ".env").write_text("# mine\nOTHER=1\nTOKEN=old\n", encoding="utf-8")
    connections.save_key(tmp_path, "TOKEN", value)
    text = (tmp_path / ".env").read_text(encoding="utf-8")
    assert dotenv_values(tmp_path / ".env")["TOKEN"] == value
    assert text.startswith("# mine\nOTHER=1\n") and "old" not in text


@pytest.mark.parametrize("name,value", [("TOKEN", ""), ("BAD NAME", "x")])
def test_a_key_that_would_break_the_file_is_refused(tmp_path, name, value):
    with pytest.raises(connections.LookupProblem):
        connections.save_key(tmp_path, name, value)
    assert not (tmp_path / ".env").exists()


def test_only_kinds_we_can_look_into_can_be_tested():
    def step(kind):
        return SimpleNamespace(id="x", component_type=f"p.{kind}", attributes={})
    assert connections.test_with(step("SlackResourceComponent")) == "slack_channels"
    assert connections.test_with(step("PostgresResourceComponent")) == "tables"
    assert connections.test_with(step("StripeResourceComponent")) is None


def test_a_key_with_a_line_break_cant_add_another_variable(tmp_path):
    connections.save_key(tmp_path, "TOKEN", "a\nEVIL=1")
    assert dict(dotenv_values(tmp_path / ".env")) == {"TOKEN": "a\nEVIL=1"}


def test_a_new_key_replaces_the_whole_of_a_long_one(tmp_path):
    (tmp_path / ".env").write_text('A=1\nTOKEN="-----BEGIN KEY-----\nabc=\nB=not mine\n-----END KEY-----"\n# last\nC=3', encoding="utf-8")
    connections.save_key(tmp_path, "TOKEN", "new")
    assert (tmp_path / ".env").read_text(encoding="utf-8") == "A=1\n# last\nC=3\nTOKEN=new\n"


@pytest.fixture
def variables(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app.api import env_vars
    from app.main import app
    monkeypatch.setattr(env_vars.settings, "projects_dir", tmp_path)
    (tmp_path / "p.json").write_text('{"directory_name": "shop"}')
    (tmp_path / "shop").mkdir()
    (tmp_path / "shop" / ".env").write_text("TOKEN=old\n")
    client = TestClient(app, raise_server_exceptions=False)
    return tmp_path / "shop" / ".env", lambda *names: client.put("/api/v1/env/p", json={"variables": [{"key": n, "value": "x y"} for n in names]})


@pytest.mark.parametrize("name", ["MY KEY", "A=B", "A\nB", "#A", " "])
def test_a_name_that_would_break_the_file_is_refused(variables, name):
    path, put = variables
    r = put("TOKEN", name)
    assert r.status_code == 400 and "can't be a name" in r.json()["detail"]
    assert path.read_text() == "TOKEN=old\n"


def test_a_name_pasted_with_spaces_around_it_is_saved(variables):
    path, put = variables
    assert put(" TOKEN ", "with.dots-too").status_code == 200
    assert dict(dotenv_values(path)) == {"TOKEN": "x y", "with.dots-too": "x y"}


def test_a_connection_is_called_what_people_call_the_service():
    from types import SimpleNamespace as N
    called = lambda t, **a: connections.title_of(N(component_type=f"dagster_community_components.{t}", attributes=a))
    assert [called("SQLUrlResourceComponent"), called("MSTeamsResourceComponent"), called("SlackResourceComponent"), called("ServiceLoginResourceComponent", service="Jira")] == ["Database by address", "Microsoft Teams", "Slack", "Jira"]
