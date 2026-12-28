"""What Designer sends to Claude itself, next to the newer models' rules."""
import asyncio
import re
from pathlib import Path

import httpx

from app.api import projects


def test_nothing_sends_claude_a_temperature_or_a_reply_limit_its_thinking_would_use_up():
    found = 0
    for f in (Path(projects.__file__).parent.parent).rglob("*.py"):
        for body in re.split(r"https://api\.anthropic\.com/v1/messages\"", f.read_text(encoding="utf-8"))[1:]:
            sent = re.split(r"\n\s*(?:if r\.status_code|name = )", body)[0]
            found += 1
            assert '"temperature"' not in sent and '"top_p"' not in sent, f.name
            assert all(int(n) >= 8000 for n in re.findall(r'"max_tokens": (\d+)', sent)), f.name
    assert found >= 6


def test_the_answer_is_the_text_after_the_thinking(monkeypatch):
    sent = {}

    async def post(self, url, **k):
        sent.update(k["json"])
        return httpx.Response(200, json={"content": [{"type": "thinking", "thinking": "", "signature": "x"}, {"type": "text", "text": " Fine. "}]})
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    monkeypatch.setattr(httpx.AsyncClient, "post", post)
    assert asyncio.run(projects._call_llm("s", "u")) == "Fine." and "temperature" not in sent
