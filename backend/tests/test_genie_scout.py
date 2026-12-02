import pytest

from app.services import genie_scout as gs

COMPS = [
    {"id": "pii_redactor", "name": "PII Redactor", "category": "ai"},
    {"id": "stripe_ingestion", "name": "Stripe Ingestion", "category": "ingestion"},
    {"id": "s3_resource", "name": "S3 Resource", "category": "resource"},
    {"id": "daily_schedule", "name": "Daily", "category": "schedule"},
    {"id": "dependency_graph", "name": "Dep graph", "category": "transformation"},
]


def test_plannable_drops_non_asset_and_hidden_but_keeps_ai():
    assert [c["id"] for c in gs.plannable(COMPS)] == ["pii_redactor", "stripe_ingestion"]


def test_catalog_text_is_id_and_name_sorted():
    assert gs.catalog_text(COMPS) == "pii_redactor | PII Redactor\nstripe_ingestion | Stripe Ingestion"


def test_valid_ids_filters_unknown_dedupes_and_caps():
    assert gs.valid_ids(["stripe_ingestion", "made_up", "stripe_ingestion", "s3_resource", 5], COMPS) == ["stripe_ingestion"]
    assert gs.valid_ids("nope", COMPS) == []
    many = [{"id": f"c{i}", "name": "x", "category": "ingestion"} for i in range(30)]
    assert len(gs.valid_ids([c["id"] for c in many], many)) == gs.MAX_PICKS


@pytest.mark.asyncio
async def test_scout_returns_selected_ids():
    seen = []

    async def post(body):
        seen.append(body)
        return {"content": [{"type": "tool_use", "id": "1", "name": "select_components", "input": {"component_ids": ["pii_redactor", "bogus"]}}]}

    assert await gs.scout("mask PII", COMPS, "openai", post=post) == ["pii_redactor"]
    assert "pii_redactor | PII Redactor" in seen[0]["system"][1]["text"]
    assert "s3_resource" not in seen[0]["system"][1]["text"]
    assert seen[0]["model"] == gs.SCOUT_MODELS["openai"]


@pytest.mark.asyncio
async def test_scout_never_raises():
    async def boom(body):
        raise RuntimeError("down")

    async def text_only(body):
        return {"content": [{"type": "text", "text": "hi"}]}

    assert await gs.scout("x", COMPS, "anthropic", post=boom) == []
    assert await gs.scout("x", COMPS, "anthropic", post=text_only) == []
