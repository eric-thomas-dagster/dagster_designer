"""Opening a page often doesn't ask the AI the same thing often."""
import asyncio

import pytest

from app.api import projects


@pytest.fixture
def asked(monkeypatch):
    prompts = []

    async def answer(system, prompt, prior_turns=None):
        prompts.append(prompt)
        await asyncio.sleep(0.01)
        if "broken" in prompt:
            raise RuntimeError("no answer")
        return '{"summary": "Fine.", "insights": []}'
    monkeypatch.setattr(projects, "_call_llm", answer)
    monkeypatch.setattr(projects, "_advice", {})
    monkeypatch.setattr(projects, "_advice_asked", {})
    return prompts


def test_the_same_facts_are_asked_about_once_also_at_the_same_time(asked):
    async def go():
        said = await asyncio.gather(*[projects._run_insights("s", ["2 schedules"], "Look.") for _ in range(3)])
        return said + [await projects._run_insights("s", ["2 schedules"], "Look.")]
    assert [s.summary for s in asyncio.run(go())] == ["Fine."] * 4 and len(asked) == 1


def test_changed_facts_are_asked_about_again(asked):
    asyncio.run(projects._run_insights("s", ["2 schedules"], "Look."))
    asyncio.run(projects._run_insights("s", ["3 schedules"], "Look."))
    assert len(asked) == 2


def test_no_answer_is_not_kept(asked):
    for _ in range(2):
        with pytest.raises(RuntimeError):
            asyncio.run(projects._run_insights("s", ["broken"], "Look."))
    assert len(asked) == 2 and not projects._advice_asked
