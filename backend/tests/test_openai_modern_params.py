from app.services.genie_service import _openai_modern_params as fix

URL = "https://api.openai.com/v1/chat/completions"


def test_gpt5_renames_max_tokens_and_drops_temperature():
    assert fix(URL, {"model": "gpt-5.4-mini", "max_tokens": 9, "temperature": 0.2, "x": 1}) == {"model": "gpt-5.4-mini", "max_completion_tokens": 9, "x": 1}
    assert "temperature" not in fix(URL, {"model": "o3", "temperature": 0.1})


def test_older_models_and_other_providers_untouched():
    body = {"model": "gpt-4o", "max_tokens": 9, "temperature": 0.2}
    assert fix(URL, body) == body
    claude = {"model": "gpt-5", "max_tokens": 9}
    assert fix("https://api.anthropic.com/v1/messages", claude) == claude
