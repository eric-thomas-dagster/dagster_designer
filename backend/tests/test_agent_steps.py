"""What agent steps need from the server: approvals, and the settings of library components used inside an agent."""
import json
from types import SimpleNamespace

import pytest

from app.services import agent_steps


def _project(where="data/ok"):
    gate = {"id": "ok", "op": "approve", "approval_dir": where}
    return SimpleNamespace(components=[SimpleNamespace(id="a1", label="a1", component_type="x.AgenticPipelineComponent", attributes={"asset_name_prefix": "help", "steps": [gate]})])


def _ask(folder, fingerprint="f1"):
    pending = folder / "data/ok/pending"
    pending.mkdir(parents=True, exist_ok=True)
    (pending / "ok.json").write_text(json.dumps({
        "step": "ok", "fingerprint": fingerprint, "requested_at": "2026-01-01", "summary": "Send it?", "preview": "Grüße", "parked": True,
        "approve_by_writing": {"json": {"approved": True, "fingerprint": fingerprint}}}), encoding="utf-8")


def test_a_question_is_listed_until_its_answered(tmp_path):
    _ask(tmp_path)
    [asked] = agent_steps.waiting(_project(), tmp_path)
    assert (asked["agent"], asked["step"], asked["preview"], asked["resumes"]) == ("help", "ok", "Grüße", True)
    agent_steps.decide(_project(), tmp_path, "a1", "ok", "ok", "f1", False, "Too long")
    assert agent_steps.waiting(_project(), tmp_path) == []
    answer = json.loads((tmp_path / "data/ok/ok.json").read_text(encoding="utf-8"))
    assert answer["approved"] is False and answer["reason"] == "Too long" and answer["fingerprint"] == "f1" and answer["approved_at"]
    _ask(tmp_path, "f2")  # something else is asked: the old answer doesn't count for it
    assert len(agent_steps.waiting(_project(), tmp_path)) == 1


def test_an_approval_that_led_nowhere_is_asked_again(tmp_path):
    _ask(tmp_path)
    pending = tmp_path / "data/ok/pending/ok.json"
    pending.write_text(json.dumps({**json.loads(pending.read_text(encoding="utf-8")), "checkpoint_id": "c1"}), encoding="utf-8")
    kept = tmp_path / "data/ok/checkpoints/c1.json"
    kept.parent.mkdir()
    kept.write_text("{}", encoding="utf-8")
    assert agent_steps.waiting(_project(), tmp_path)[0]["again"] is False
    agent_steps.decide(_project(), tmp_path, "a1", "ok", "ok", "f1", True)
    assert agent_steps.waiting(_project(), tmp_path) == []
    kept.write_text(json.dumps({"stalled_at": "2099-01-01T00:00:00+00:00"}), encoding="utf-8")  # every run it led to died
    [asked] = agent_steps.waiting(_project(), tmp_path)
    assert asked["again"] is True
    kept.write_text(json.dumps({"stalled_at": "2020-01-01T00:00:00+00:00"}), encoding="utf-8")  # approved again since
    assert agent_steps.waiting(_project(), tmp_path) == []


def test_a_second_answer_does_not_replace_the_first(tmp_path):
    _ask(tmp_path)
    agent_steps.decide(_project(), tmp_path, "a1", "ok", "ok", "f1", False, "Too long")
    with pytest.raises(LookupError, match="already"):  # the same page, still open somewhere else
        agent_steps.decide(_project(), tmp_path, "a1", "ok", "ok", "f1", True)
    assert json.loads((tmp_path / "data/ok/ok.json").read_text(encoding="utf-8"))["approved"] is False


def test_an_answer_that_is_too_old_to_count_is_asked_again(tmp_path):
    project = _project()
    project.components[0].attributes["steps"][0]["max_age_hours"] = 24
    _ask(tmp_path)
    agent_steps.decide(project, tmp_path, "a1", "ok", "ok", "f1", True)
    assert agent_steps.waiting(project, tmp_path) == []
    given = tmp_path / "data/ok/ok.json"
    given.write_text(json.dumps({**json.loads(given.read_text(encoding="utf-8")), "approved_at": "2026-01-01T00:00:00Z"}), encoding="utf-8")
    assert len(agent_steps.waiting(project, tmp_path)) == 1  # the library doesn't take it any more either
    agent_steps.decide(project, tmp_path, "a1", "ok", "ok", "f1", True)
    assert agent_steps.waiting(project, tmp_path) == []


@pytest.mark.parametrize("change", [{"fingerprint": "old"}, {"key": "../ok"}, {"step_id": "other"}, {"key": "gone"}])
def test_an_answer_to_something_else_is_refused(tmp_path, change):
    _ask(tmp_path)
    given = {"component": "a1", "step_id": "ok", "key": "ok", "fingerprint": "f1", "approved": True, **change}
    with pytest.raises(LookupError):
        agent_steps.decide(_project(), tmp_path, **given)
    assert not (tmp_path / "data/ok/ok.json").exists()


def test_approvals_kept_elsewhere_are_left_out(tmp_path):
    assert agent_steps.waiting(_project("s3://bucket/ok"), tmp_path) == []


def test_only_settings_that_matter_inside_an_agent():
    schema = {"attributes": {
        "asset_name": {"type": "string", "required": True}, "upstream_asset_key": {"type": "string"}, "partition_type": {"type": "string"}, "group_name": {},
        "keep": {"type": "string", "enum": ["first", "last"]}, "by": {"type": "array", "items": {"type": "string"}, "required": True}}}
    fields = agent_steps.component_fields(schema)["fields"]
    assert [f["name"] for f in fields] == ["by", "keep"] and fields[0]["text_items"]
    assert "problem" in agent_steps.component_fields({"attributes": {"left": {}, "right": {}}})
