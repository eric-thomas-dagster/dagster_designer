"""Codex and Vibe plan by asking Designer for what they miss, and end with the plan Claude Code would give."""

import asyncio

import pytest

from app.services import claude_code_llm, claude_code_planner, genie_service, planner_prompt_facts, program_planner
from app.services.genie_service import GenieError

COMPONENTS = [{"id": "dataframe_from_csv", "name": "CSV file", "category": "ingestion", "description": "Read a CSV"},
              {"id": "slack_message", "name": "Slack", "category": "sink", "description": "Send a message"}]
PLAN = {"picks": [{"component_id": "dataframe_from_csv", "asset_name": "orders", "reason": "r", "config": {"file_path": "orders.csv"}}], "summary": "Read orders."}


def _said(*calls):
    return {"content": [{"type": "tool_use", "id": str(n), "name": name, "input": args} for n, (name, args) in enumerate(calls)], "usage": {"input_tokens": 5, "output_tokens": 1}}


@pytest.fixture
def replies(monkeypatch):
    """What the program says, turn by turn. `asked` keeps the requests."""
    left, asked = [], []

    async def respond(body, *, model, timeout):
        asked.append({**body, "messages": list(body["messages"]), "model": model})
        return left.pop(0) if len(left) > 1 else left[0]

    async def manifest():
        return {"components": COMPONENTS}

    async def nothing(*a, **k):
        return ""

    async def schemas(ids, by_id, project_dir):
        return {i: {} for i in ids}
    monkeypatch.setattr(claude_code_llm, "messages_response", respond)
    monkeypatch.setattr(genie_service, "fetch_manifest", manifest)
    monkeypatch.setattr(claude_code_planner, "_prompt_facts", nothing)
    monkeypatch.setattr(claude_code_planner.project_context, "gather_context", nothing)
    monkeypatch.setattr(planner_prompt_facts, "load_schemas", schemas)
    monkeypatch.setattr(planner_prompt_facts, "render_schemas", lambda found: f"fields of {list(found)}")
    return left, asked


def _events(tmp_path, model="codex"):
    async def go():
        return [e async for e in claude_code_planner.plan_stream("Load orders.csv", [], tmp_path, model=model)]
    return asyncio.run(go())


def test_it_looks_things_up_and_then_plans(replies, tmp_path):
    left, asked = replies
    (tmp_path / "notes.md").write_text("Orders are in orders.csv ✓", encoding="utf-8")
    left += [_said(("search_components", {"query": "csv"}), ("component_fields", {"ids": ["dataframe_from_csv", "made_up"]}), ("read_file", {"path": "notes.md"})), _said(("return_plan", PLAN))]
    events = _events(tmp_path)
    assert [e["text"] for e in events[:-1]] == ["Starting Codex…", "Looking at your data…", "Codex is working on the plan…", "Searching components for “csv”", "Checking the fields of dataframe_from_csv", "Reading notes.md", "Codex is working on the plan…", "Writing up the plan"]
    plan = events[-1]["plan"]
    assert [p.component_type for p in plan.picks] == ["dataframe_from_csv"] and plan.model_used == "Codex" and plan.tokens_prompt == 10
    found = [r["content"] for r in asked[1]["messages"][-1]["content"]]
    assert found[0].startswith("dataframe_from_csv | CSV file") and "made_up" not in found[1] and "✓" in found[2]
    assert asked[0]["model"] == "codex" and "dagster-component" not in asked[0]["system"]


def test_a_plan_that_does_not_fit_is_asked_for_again(replies, tmp_path):
    left, asked = replies
    left += [_said(("return_plan", {"picks": [{"asset_name": "orders"}]})), _said(("return_plan", PLAN))]
    assert len(asyncio.run(claude_code_planner.plan("Load orders.csv", [], tmp_path, model="vibe")).picks) == 1
    assert "can't be used" in asked[1]["messages"][-1]["content"][0]["content"]


def test_it_does_not_look_things_up_forever(replies, tmp_path):
    left, asked = replies
    left += [_said(("search_components", {"query": "csv"}))]
    with pytest.raises(GenieError, match="Mistral Vibe didn't finish the plan"):
        _events(tmp_path, "vibe")
    assert len(asked) == program_planner.MAX_TURNS and [t["name"] for t in asked[-1]["tools"]] == ["return_plan"]


@pytest.mark.parametrize("path", ["../secret.md", ".env", ".git/config.txt", "data.parquet", ".venv/x.py", "missing.md", "link.md"])
def test_only_this_projects_own_files_are_read(tmp_path, path):
    root = tmp_path / "project"
    root.mkdir()
    (tmp_path / "secret.md").write_text("SECRET", encoding="utf-8")
    (root / ".env").write_text("SECRET", encoding="utf-8")
    try:
        (root / "link.md").symlink_to(tmp_path / "secret.md")
    except OSError:  # Windows without the right to make links
        pass
    said = program_planner.read_file(root, path)
    assert "SECRET" not in said and said.startswith(("That file can't", "There is no such"))
