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
