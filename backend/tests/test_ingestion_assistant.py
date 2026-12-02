import pytest

from app.services import ingestion_assistant as ia
from app.services.genie_service import GenieError

COMPONENTS = [
    {"id": "stripe_ingestion", "name": "Stripe Ingestion", "category": "ingestion", "description": "Stripe data via dlt"},
    {"id": "foo_ingestion", "name": "Foo", "category": "ingestion", "description": "x"},
    {"id": "foo_to_database_asset", "name": "Foo old", "category": "ingestion", "description": "x"},
    {"id": "bar_to_database_asset", "name": "Bar old", "category": "source", "description": "x"},
    {"id": "snowflake_resource", "name": "Snowflake", "category": "resource", "description": "x"},
]
SCHEMA = {
    "properties": {
        "api_key": {"type": "string", "required": True},
        "destination": {"type": "string", "enum": ["snowflake", "duckdb"]},
        "dataset_name": {"type": "string"},
        "api_key_env_var": {"type": "string"},
    }
}


def tool(name, **inp):
    return {"content": [{"type": "tool_use", "id": f"id_{name}", "name": name, "input": inp}]}


def test_data_components_filters_category_and_superseded():
    ids = {c["id"] for c in ia.data_components(COMPONENTS)}
    assert ids == {"stripe_ingestion", "foo_ingestion", "bar_to_database_asset"}


def test_clean_answer_drops_unknown_secret_and_bad_enum():
    kept, dropped = ia.clean_answer(
        {"attributes": {"destination": "snowflake", "dataset_name": "pay", "api_key": "sk_live_1", "bogus": 1}}, SCHEMA)
    assert kept == {"destination": "snowflake", "dataset_name": "pay"}
    assert any(d.startswith("api_key") for d in dropped) and any(d.startswith("bogus") for d in dropped)
    kept, dropped = ia.clean_answer({"attributes": {"destination": "oracle"}}, SCHEMA)
    assert kept == {} and dropped


def test_env_template_for_secret_is_kept_and_env_var_name_field_is_not_secret():
    kept, _ = ia.clean_answer({"attributes": {"api_key": "{{ env.STRIPE_KEY }}", "api_key_env_var": "STRIPE_KEY"}}, SCHEMA)
    assert kept == {"api_key": "{{ env.STRIPE_KEY }}", "api_key_env_var": "STRIPE_KEY"}


def test_sanitize_asset_name():
    assert ia.sanitize_asset_name("Stripe Invoices!") == "stripe_invoices"


@pytest.mark.asyncio
async def test_fill_reads_schema_then_answers():
    turns = iter([
        tool("fetch_component_schema", component_id="stripe_ingestion"),
        tool("answer", component_id="stripe_ingestion", asset_name="Stripe Invoices",
             attributes={"destination": "snowflake", "api_key": "sk_live_1"}, summary="Stripe to Snowflake",
             needs_from_user=["API key"]),
    ])
    seen = []

    async def post(body):
        seen.append(body)
        return next(turns)

    async def fetch(cid):
        return SCHEMA

    out = await ia.fill("stripe into snowflake", post=post, components=COMPONENTS, fetch_schema=fetch)
    assert out["component_id"] == "stripe_ingestion"
    assert out["asset_name"] == "stripe_invoices"
    assert out["attributes"] == {"destination": "snowflake"}
    assert out["needs_from_user"] == ["API key"]
    # the schema result went back to the model before it answered
    assert "Fields of stripe_ingestion" in seen[1]["messages"][-2]["content"][0]["content"]
    # only catalog components are offered
    assert "snowflake_resource" not in seen[0]["system"][1]["text"]


@pytest.mark.asyncio
async def test_fill_rejects_invented_component_and_handles_no_match():
    async def post_bad(body):
        return tool("answer", component_id="made_up", summary="x")

    with pytest.raises(GenieError):
        await ia.fill("x", post=post_bad, components=COMPONENTS)

    async def post_none(body):
        return tool("answer", component_id="", summary="Nothing fits")

    out = await ia.fill("x", post=post_none, components=COMPONENTS)
    assert out["component_id"] == "" and out["attributes"] == {}


@pytest.mark.asyncio
async def test_fill_errors_on_empty_input_and_missing_tool_call():
    with pytest.raises(GenieError):
        await ia.fill("  ", components=COMPONENTS)

    async def post_text(body):
        return {"content": [{"type": "text", "text": "hi"}]}

    with pytest.raises(GenieError):
        await ia.fill("x", post=post_text, components=COMPONENTS)


def test_openai_message_conversion_round_trip():
    system = [{"type": "text", "text": "SYS"}, {"type": "text", "text": "CATALOG"}]
    messages = [
        {"role": "user", "content": "go"},
        {"role": "assistant", "content": [{"type": "tool_use", "id": "c1", "name": "fetch_component_schema", "input": {"component_id": "x"}}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "c1", "content": "Fields..."}]},
    ]
    out = ia._to_openai_messages(system, messages)
    assert out[0] == {"role": "system", "content": "SYS\n\nCATALOG"}
    assert out[2]["tool_calls"][0]["function"] == {"name": "fetch_component_schema", "arguments": '{"component_id": "x"}'}
    assert out[3] == {"role": "tool", "tool_call_id": "c1", "content": "Fields..."}


def test_openai_response_becomes_tool_use_blocks():
    data = {"choices": [{"message": {"content": None, "tool_calls": [
        {"id": "c9", "type": "function", "function": {"name": "answer", "arguments": '{"component_id": "a", "summary": "s"}'}}]}}]}
    blocks = ia._from_openai_response(data)["content"]
    assert blocks == [{"type": "tool_use", "id": "c9", "name": "answer", "input": {"component_id": "a", "summary": "s"}}]
    bad = {"choices": [{"message": {"tool_calls": [{"id": "c", "function": {"name": "answer", "arguments": "{oops"}}]}}]}
    assert ia._from_openai_response(bad)["content"][0]["input"] == {}


def test_pick_provider_prefers_anthropic_and_errors_without_keys(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    with pytest.raises(GenieError):
        ia.pick_provider()
    monkeypatch.setenv("OPENAI_API_KEY", "k")
    assert ia.pick_provider()[0] == "openai"
    monkeypatch.setenv("ANTHROPIC_API_KEY", "k")
    assert ia.pick_provider()[0] == "anthropic"
