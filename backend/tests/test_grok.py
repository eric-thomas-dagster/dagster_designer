import httpx
import pytest

from app.services import genie_service, llm_endpoints


@pytest.mark.parametrize("url, model, expected", [
    ("https://api.grok.com/v1/chat/completions", "grok-4.7", "low"),
    ("https://api.x.ai/v1/chat/completions", "grok-4.3", "low"),
    ("https://api.grok.com/v1/chat/completions", "grok-4.20-0309-non-reasoning", None),  # refuses the setting
    ("http://localhost:11434/v1/chat/completions", "grok-4.7", None),
])
def test_grok_is_told_to_think_briefly(url, model, expected):
    assert genie_service._openai_modern_params(url, {"model": model, "max_tokens": 5}).get("reasoning_effort") == expected


def test_a_slow_model_is_not_called_unreachable():
    target = llm_endpoints.ChatTarget("https://api.grok.com/v1/chat/completions", {}, "grok-4.7", "The model in Settings", True)
    assert "took too long" in llm_endpoints.unreachable_message(target, httpx.ReadTimeout("")) and "running?" in llm_endpoints.unreachable_message(target, httpx.ConnectError(""))
