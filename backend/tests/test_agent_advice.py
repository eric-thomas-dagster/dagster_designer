import asyncio
import json

import pytest
import yaml

from app.services import agent_advice as advice, agent_change
from app.services.run_fix import Unfit

SETTINGS = {"asset_name_prefix": "brief", "steps": [
    {"id": "write", "op": "claude_code", "system_prompt": "Read the notes for {partition_key}.\nNever send email.\nWrite one page.", "allowed_tools": ["Read"]},
    {"id": "save", "op": "note_write"}]}


def call(tool, args, error=None, chars=10):
    return {"phase": "tool_call_error" if error else "tool_call", "tool_name": tool, "tool_args": args, **({"error": error} if error else {"tool_result_chars": chars})}


def node(*runs):
    return {"key": {"path": ["brief_write"]}, "assetEventHistory": {"results": [
        {"__typename": "MaterializationEvent", "timestamp": str(1000 + i), "runId": f"r{i}", "metadataEntries": [
            {"label": "write__op", "text": "claude_code"}, {"label": "write__tool_call_trace", "jsonString": json.dumps(calls)}, {"label": "write__n_llm_calls", "intValue": 4},
            {"label": "write__tokens_total", "intValue": 900}, {"label": "write__text", "mdStr": "Done."}]} for i, calls in enumerate(runs)]}}


def kinds(*runs):
    return {f["kind"]: f["text"] for f in advice.found(advice.runs_of([node(*runs)]))}


def test_what_counting_shows():
    same = call("Read", {"file_path": "a.md"})
    got = kinds([same, same, same, call("Bash", {"command": "git push"}, "Permission to use Bash with command git push has been denied.")],
                [call("mcp__drive__search", {"query": "x"}, chars=50_000)])
    assert set(got) == {"again", "refused", "big"}
    assert "git push" in got["refused"] and "1 of its last 2 runs" in got["refused"]
    assert "again 2 times" in got["again"] and "50,000" in got["big"]


def test_a_second_look_after_a_change_is_not_waste():
    read, edit = call("Read", {"file_path": "a.md"}), call("Edit", {"file_path": "a.md", "old_string": "x"})
    assert kinds([read, edit, read, edit, read, edit, read]) == {}
    part = [call("Read", {"file_path": "a.md", "offset": n}) for n in (1, 200, 400)]
    assert kinds(part) == {}


def test_a_run_that_went_well_says_nothing():
    assert kinds([call("Read", {"file_path": "a.md"})]) == {} and advice.found({}) == []


def fit(*edits, step="write", **more):
    return advice.usable(SETTINGS, {"suggestions": [{"step": step, "title": "T", "why": "W", "edits": list(edits), **more}]})


def test_only_changes_that_fit_are_shown():
    good, bad = fit({"field": "system_prompt", "find": "Write one page.", "replace": "Write one page, in the first go."}, helps=["cheaper", "magic"])
    assert bad == 0 and good[0]["helps"] == ["cheaper"] and good[0]["rules"] == []
    for wrong in ({"field": "system_prompt", "find": "not there", "replace": "x"}, {"field": "allowed_tools", "find": "", "replace": "Bash"},
                  {"field": "system_prompt", "find": " for {partition_key}", "replace": ""}, {"field": "system_prompt", "find": "", "replace": "Use {other}."},
                  {"field": "system_prompt", "find": "", "replace": "password: hunter2222"}, {"field": "system_prompt", "find": "e", "replace": "x"}):
        assert fit(wrong) == ([], 1), wrong
    assert fit(step="nope") == ([], 1)
    assert fit()[0][0]["edits"] == []  # advice about a setting


def test_a_rule_that_would_go_is_named():
    assert fit({"field": "system_prompt", "find": "Never send email.\n", "replace": ""})[0][0]["rules"] == ["Never send email."]
    assert fit({"field": "system_prompt", "find": "Never send email.", "replace": "Never send email. Not even a draft."})[0][0]["rules"] == []


def test_added_at_the_end_and_in_a_file():
    new = advice.edited(SETTINGS["steps"][0], [{"field": "system_prompt", "find": "", "replace": "Read each file once."}])
    assert new["system_prompt"].endswith("Write one page.\nRead each file once.")
    file = "# mine\n" + yaml.safe_dump({"type": "x.AgenticPipelineComponent", "attributes": SETTINGS}, sort_keys=False)
    after, _, settings = agent_change.in_file(file, "brief", [{"step": "write", "edits": [{"field": "system_prompt", "find": "one page", "replace": "half a page"}]}])
    assert after.startswith("# mine") and yaml.safe_load(after)["attributes"] == settings
    assert "half a page" in settings["steps"][0]["system_prompt"] and "Never send email." in after
    with pytest.raises(Unfit):
        agent_change.in_file(file, "brief", [{"step": "write", "edits": [{"field": "system_prompt", "find": "gone", "replace": "x"}]}])


def test_asked_once_more_when_nothing_fits(monkeypatch):
    from app.api import projects
    asked = []

    async def llm(system, ask):
        asked.append(ask)
        find = "not there" if len(asked) == 1 else "Write one page."
        return "Here: " + json.dumps({"suggestions": [{"step": "write", "title": "Shorter", "why": "It was long.", "edits": [{"field": "system_prompt", "find": find, "replace": "Write half a page."}]}]})
    monkeypatch.setattr(projects, "_call_llm", llm)
    runs = advice.runs_of([node([call("Read", {"file_path": "a.md"}), call("Web", {"url": "https://x:pass1234@y"}, "no")])])
    got = asyncio.run(advice.suggest(SETTINGS, runs, advice.found(runs), "It is too long"))
    assert len(asked) == 2 and got[0]["title"] == "Shorter"
    assert "answer: Done." in asked[0] and "mdStr" in advice.QUERY
    assert "It is too long" in asked[0] and "pass1234" not in asked[0] and "Never send email" in asked[0]


def test_a_repository_the_sign_in_cant_open_names_the_account_and_the_way_out(monkeypatch):
    from app.services import plus_change
    who = plus_change.promotion_config.PromotionConfig(github_token="t", github_login="ann", github_token_source="github_app")
    monkeypatch.setattr(plus_change.promotion_config, "load", lambda: who)
    said = plus_change.closed("bob/shop")
    assert "bob/shop, which ann can't open" in said and "Designer's GitHub app" in said
    who.github_token_source = "gh_cli"
    assert "GitHub app" not in plus_change.closed("bob/shop")


def test_what_people_rated_counts_and_reaches_ai():
    runs = advice.runs_of([node(*[[call("Read", {"file_path": "a"})]] * 7)])  # r6 is the newest
    rated = {"r1": {"good": False, "note": "It left out the prices"}, "r2": {"good": True, "note": ""}, "gone": {"good": False, "note": "x"}}
    facts = advice.found(runs, rated)
    assert facts[0] == {"step": "", "kind": "rated", "text": "1 of the 2 answers people rated was not good. The last thing they said: “It left out the prices”"}
    told = advice._told(SETTINGS, runs, facts, "", rated)
    assert "People rated this run NOT GOOD, and said: It left out the prices" in told and "People rated this run GOOD, without saying why" in told
    assert told.index("its last run") < told.index("NOT GOOD, and") < told.index("run GOOD,")
    assert "People rated" not in advice._told(SETTINGS, runs, [], "")
