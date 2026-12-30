import asyncio
import json
from types import SimpleNamespace

import pytest

from app.services import agent_tests as t, agent_try, mcp_tools

SETTINGS = {"asset_name_prefix": "helper", "steps": [{"id": "look", "op": "tool_use_loop"}, {"id": "answer", "op": "llm_call", "system_prompt": "Be kind."}]}
STEPS = {"look": {"state": "done", "text": "found", "tools": ["search"], "seconds": 1.0, "cost": 0.1}, "answer": {"state": "done", "text": "You have **30 days**.", "seconds": 2.0, "cost": 0.2}}


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    monkeypatch.setattr(t, "_POLL", 0)
    t._runs.clear()


def tries(monkeypatch, came):
    """`came`: what each try comes to, by what it was given."""
    given = []

    async def start(attributes, text):
        given.append((attributes, text))
        return text
    monkeypatch.setattr(agent_try, "status", lambda job: came(job))
    monkeypatch.setattr(agent_try, "stop", lambda job: None)
    return start, given


async def yes(system, prompt):
    asked = json.loads(prompt)["has_to_be_true"]
    return json.dumps({"checks": [{"n": c["n"], "ok": "wrong" not in c["text"], "why": "It does."} for c in asked]})


async def nobody(system, prompt):
    raise RuntimeError("No AI is set up.")


def test_tests_are_kept_in_the_project_and_an_empty_one_isnt(tmp_path):
    kept = t.save(tmp_path, "helper", [{"text": " Can I return it? ", "expect": "Says yes\n\n\"30 days\""}, {"text": "", "expect": []}])
    assert [(x["text"], x["expect"]) for x in kept] == [("Can I return it?", ["Says yes", '"30 days"'])]
    assert t.tests_of(tmp_path, "helper") == kept and (tmp_path / ".designer/agent_tests/helper.json").is_file()
    t.save(tmp_path, "helper", [])
    assert t.tests_of(tmp_path, "helper") == [] and not (tmp_path / ".designer/agent_tests/helper.json").exists()


def test_a_name_never_leaves_the_folder(tmp_path):
    t.save(tmp_path, "../../x", [{"text": "a"}])
    assert [p.parent for p in tmp_path.rglob("*.json")] == [tmp_path / ".designer/agent_tests"]


def test_words_in_quotes_are_looked_up_and_the_rest_is_judged():
    test = {"text": "Hi", "expect": ['"30 DAYS"', '"60 days"', "Says how long", "Is wrong"]}
    came = asyncio.run(t.check(SETTINGS, test, STEPS, yes))
    assert [c["ok"] for c in came] == [True, False, True, False]
    came = asyncio.run(t.check(SETTINGS, test, STEPS, nobody))  # quotes need no AI
    assert [c["ok"] for c in came] == [True, False, None, None] and "No AI is set up." in came[2]["why"]


def test_running_them_says_what_passed_and_what_changed(tmp_path, monkeypatch):
    good, bad, broken = t.save(tmp_path, "helper", [{"text": "one", "expect": ["Fine"]}, {"text": "two", "expect": ["wrong"]}, {"text": "three"}])
    start, given = tries(monkeypatch, lambda job: {"state": "failed", "error": "No key.", "steps": {}} if job == "three" else {"state": "done", "error": None, "steps": STEPS})

    async def go(attributes=SETTINGS, only=None, ask=yes):
        await t.begin("p", tmp_path, "helper", attributes, {"looking": True}, start, ask, only)
        return t.state("p", tmp_path, "helper", attributes)
    now = asyncio.run(go())
    assert [now["results"][x["id"]]["ok"] for x in (good, bad, broken)] == [True, False, False]
    assert now["results"][broken["id"]]["error"] == "No key." and now["results"][good["id"]]["cost"] == 0.3 and not now["changed"] and now["running"] is None
    assert given[0] == ({"looking": True}, "one")
    # Only one again, with an AI that has another opinion: it was good before.
    other = {**SETTINGS, "steps": SETTINGS["steps"][:1]}
    assert t.state("p", tmp_path, "helper", other)["changed"]

    async def no(system, prompt):
        return '{"checks": [{"n": 1, "ok": false, "why": "No."}]}'
    now = asyncio.run(go(only=[good["id"]], ask=no))
    assert now["results"][good["id"]]["ok"] is False and now["results"][good["id"]]["before"] is True and len(given) == 4
    # A test that was changed has no result yet.
    t.save(tmp_path, "helper", [{**good, "expect": ["Something else"]}])
    assert t.state("p", tmp_path, "helper", SETTINGS)["results"] == {}


def test_stopping_and_being_pushed_aside(tmp_path, monkeypatch):
    t.save(tmp_path, "helper", [{"text": "one"}, {"text": "two"}])
    start, given = tries(monkeypatch, lambda job: None)  # another try took its place
    asyncio.run(_run(tmp_path, start))
    now = t.state("p", tmp_path, "helper", SETTINGS)
    assert len(given) == 1 and "somewhere else" in now["problem"] and now["results"] == {}

    async def twice():
        monkeypatch.setattr(agent_try, "status", lambda job: {"state": "stopped" if t._runs[("p", "helper")]["stop"] else "running", "error": None, "steps": {}})
        going = t.begin("p", tmp_path, "helper", SETTINGS, SETTINGS, start, yes)
        await asyncio.sleep(0.01)
        with pytest.raises(ValueError, match="already"):
            t.begin("p", tmp_path, "helper", SETTINGS, SETTINGS, start, yes)
        t.stop("p", "helper")
        await going
        return t.state("p", tmp_path, "helper", SETTINGS)
    now = asyncio.run(twice())
    assert now["problem"] is None and now["running"] is None


async def _run(folder, start):
    await t.begin("p", folder, "helper", SETTINGS, SETTINGS, start, yes)


def test_suggestions_leave_out_secrets():
    seen = []

    async def ai(system, prompt):
        seen.append(prompt)
        return "not json" if len(seen) == 1 else 'Here: {"tests": [{"text": "Hello", "expect": ["Greets back"]}, {"nothing": 1}]}'
    made = asyncio.run(t.suggest({"steps": [], "api_key": "sk-abcdefghijklmnop"}, [], ["before"], ai))
    assert made == [{"text": "Hello", "expect": ["Greets back"]}] and "sk-abcdef" not in seen[0]


def test_an_ai_app_can_add_and_run_them(tmp_path, monkeypatch):
    agent = SimpleNamespace(id="helper", label="Helper", component_type="x.AgenticPipelineComponent", attributes=SETTINGS)
    target = SimpleNamespace(id="p", components=[agent], is_dagster_plus=False)
    monkeypatch.setattr(mcp_tools, "_project", lambda *a, **k: target)
    monkeypatch.setattr(mcp_tools.project_service, "_get_project_dir", lambda p: tmp_path)
    from app.api import agents as api
    start, _ = tries(monkeypatch, lambda job: {"state": "done", "error": None, "steps": STEPS})
    monkeypatch.setattr(api, "start_try", lambda project, settings, text: start(settings, text))
    monkeypatch.setattr(api, "_ask", yes)
    said = asyncio.run(mcp_tools.agent_tests("p", "helper", add=[{"text": "one", "expect": ["Fine"]}], run=True))
    assert [(x["text"], x["result"]) for x in said["tests"]] == [("one", "passed")]
    with pytest.raises(mcp_tools.ToolError, match="no test nope"):
        asyncio.run(mcp_tools.agent_tests("p", "Helper", remove=["nope"]))
    assert asyncio.run(mcp_tools.agent_tests("p", "helper", remove=[said["tests"][0]["id"]]))["tests"] == []
