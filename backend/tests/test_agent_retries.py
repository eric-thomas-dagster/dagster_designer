"""Dagster tries a new agent again by itself, when that can do no harm and the project's library can."""
import json

from app.services import agent_retries as r

THINKS = {"steps": [{"id": "a", "op": "llm_call"}, {"id": "b", "op": "tool_use_loop"}, {"id": "ok", "op": "approve"}]}


def _library(folder, **settings):
    at = folder / ".venv/lib/python3.12/site-packages/dagster_community_components/assets/ai/agentic_pipeline"
    at.mkdir(parents=True)
    (at / "schema.json").write_text(json.dumps({"attributes": {"steps": {}, **settings}}))
    return folder


def test_a_new_agent_that_only_thinks_is_tried_again(tmp_path):
    folder = _library(tmp_path, retry_policy_max_retries={})
    assert r.can(folder) and r.for_a_new_one(folder, THINKS) == {**THINKS, **r.BY_DEFAULT}


def test_what_was_chosen_stays(tmp_path):
    folder = _library(tmp_path, retry_policy_max_retries={})
    assert r.for_a_new_one(folder, {**THINKS, r.SETTING: 0}) == {**THINKS, r.SETTING: 0}


def test_not_when_a_step_could_do_something_twice(tmp_path):
    folder = _library(tmp_path, retry_policy_max_retries={})
    for step in ({"id": "send", "op": "mcp_call"}, {"id": "each", "op": "map", "steps": [{"op": "invoke_component"}]}, {"id": "me", "op": "claude_code"}):
        agent = {"steps": [*THINKS["steps"], step]}
        assert r.done_twice(agent) == [step["id"]] and r.for_a_new_one(folder, agent) == agent


def test_an_older_library_gets_no_setting_it_does_not_know(tmp_path):
    folder = _library(tmp_path)
    assert not r.can(folder) and r.for_a_new_one(folder, THINKS) == THINKS
