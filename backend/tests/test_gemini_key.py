import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services import genie_service

GOOGLE = "https://generativelanguage.googleapis.com/v1beta/openai"


def _answers(monkeypatch, status, body):
    asked = []
    real = httpx.AsyncClient

    def handle(request):
        asked.append(str(request.url))
        return httpx.Response(status, json=body)

    monkeypatch.setattr(httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(handle)))
    return asked


def test_geminis_models_are_listed_by_the_names_a_question_needs(monkeypatch):
    asked = _answers(monkeypatch, 200, {"data": [{"id": "models/gemini-3.8-flash"}, {"id": "gemini-4-neon"}]})
    said = TestClient(app).get("/api/v1/ai/local/models", params={"base_url": GOOGLE}).json()
    assert said["models"] == ["gemini-3.8-flash", "gemini-4-neon"] and asked == [f"{GOOGLE}/models"]


@pytest.mark.parametrize("status, message", [(400, "Please pass a valid API key"), (404, "Requested entity was not found.")])
def test_google_without_a_good_key_asks_for_one(monkeypatch, status, message):
    monkeypatch.delenv("LOCAL_LLM_API_KEY", raising=False)
    _answers(monkeypatch, status, {"error": {"code": status, "message": message}})
    assert "needs an API key" in TestClient(app).get("/api/v1/ai/local/models", params={"base_url": GOOGLE}).json()["error"]


@pytest.mark.parametrize("body", [
    [{"error": {"code": 400, "message": "API key not valid. Please pass a valid API key.", "status": "INVALID_ARGUMENT"}}],
    {"code": "invalid-argument", "error": "Incorrect API key provided. You can obtain an API key from https://console.x.ai."},
])
def test_a_wrong_key_is_called_that(body):
    assert "rejected this API key" in genie_service._friendly_provider_error("The model in Settings", 400, json.dumps(body))


def test_no_credits_left_points_to_googles_own_page():
    body = [{"error": {"code": 402, "message": "Your prepayment credits are depleted. Please go to AI Studio at https://aistudio.google.com/projects."}}]
    said = genie_service._friendly_provider_error("The model in Settings", 402, json.dumps(body))
    assert "out of credits" in said and "aistudio.google.com/billing" in said and "openai" not in said


def test_a_field_that_may_be_one_of_several_types():
    schema = {"attributes": {"limit": {"type": ["integer", "null"], "required": True}}}
    assert genie_service._render_schema_fields(schema) == "limit(integer|null,required)"
    assert genie_service._type_mismatches(schema, {"limit": 5}) == []


def test_a_saved_key_never_goes_to_another_address(monkeypatch):
    monkeypatch.setenv("LOCAL_LLM_BASE_URL", GOOGLE)
    monkeypatch.setenv("LOCAL_LLM_API_KEY", "googles-key")
    sent = []
    real = httpx.AsyncClient

    def handle(request):
        sent.append(request.headers.get("authorization"))
        return httpx.Response(200, json={"data": []})

    monkeypatch.setattr(httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(handle)))
    for url in (GOOGLE, "https://api.mistral.ai/v1"):
        TestClient(app).get("/api/v1/ai/local/models", params={"base_url": url})
    assert sent == ["Bearer googles-key", None]


@pytest.mark.parametrize("status, message, says", [
    (401, "Missing Authentication header", "rejected this API key"),
    (402, "Insufficient credits. Add more using https://openrouter.ai/credits", "openrouter.ai/credits")])
def test_openrouters_errors_are_explained(status, message, says):
    assert says in genie_service._friendly_provider_error("The model in Settings", status, json.dumps({"error": {"message": message, "code": status}}))
