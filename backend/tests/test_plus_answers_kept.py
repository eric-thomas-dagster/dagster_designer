"""What is deployed is asked once a minute at most, however many pages want it."""
import asyncio

import pytest

from app.services import dagster_plus_client as client
from app.services import live_resources

WHERE = ("acme", "prod", "t")
THERE = client.ASSETS_THERE_QUERY


@pytest.fixture
def asked(monkeypatch):
    out, clock = [], [1000.0]

    async def ask(org, deployment, token, gql, variables, timeout, region):
        out.append((deployment, token))
        await asyncio.sleep(0)
        if token == "bad":
            raise client.DagsterPlusError("no")
        return {"assetNodes": [{"n": len(out)}]}

    monkeypatch.setattr(client, "_query", ask)
    monkeypatch.setattr(client.time, "monotonic", lambda: clock[0])
    return out, clock


def test_pages_share_one_answer_for_a_minute(asked):
    out, clock = asked

    async def pages():
        first = await asyncio.gather(*(client.query(*WHERE, THERE) for _ in range(3)))
        first[0]["assetNodes"].clear()  # A page may change what it got.
        return first[1], await client.query(*WHERE, THERE)

    assert asyncio.run(pages()) == ({"assetNodes": [{"n": 1}]},) * 2 and len(out) == 1
    asyncio.run(client.query("acme", "dev", "t", THERE))
    asyncio.run(client.query("acme", "prod", "other", THERE))
    assert len(out) == 3  # Another deployment, or somebody else's sign-in.
    clock[0] += 61
    assert asyncio.run(client.query(*WHERE, THERE)) == {"assetNodes": [{"n": 4}]}


def test_it_is_asked_again_after_a_change_or_an_error(asked):
    out, _ = asked
    asyncio.run(client.query(*WHERE, THERE))
    asyncio.run(client.query(*WHERE, "mutation X { y }"))
    asyncio.run(client.query(*WHERE, THERE))
    assert len(out) == 3
    client.forget("acme", "prod")
    asyncio.run(client.query(*WHERE, THERE))
    assert len(out) == 4
    for _ in range(2):
        with pytest.raises(client.DagsterPlusError):
            asyncio.run(client.query("acme", "prod", "bad", THERE))
    assert len(out) == 6


def test_an_answer_from_before_a_change_is_not_kept(asked):
    out, _ = asked

    async def run():
        asking = asyncio.create_task(client.query(*WHERE, THERE))
        await asyncio.sleep(0)
        client.forget("acme", "prod")
        await asking
        return await client.query(*WHERE, THERE)

    asyncio.run(run())
    assert len(out) == 2


def test_what_changes_by_itself_is_never_kept(asked):
    out, _ = asked
    for q in (client.JOBS_QUERY, client.ASSET_RUNS_QUERY, "{ version }"):
        asyncio.run(client.query(*WHERE, q))
        asyncio.run(client.query(*WHERE, q))
    assert len(out) == 6
    for q in (THERE, live_resources.CONNECTIONS_QUERY):
        assert "status" not in q.lower() and "materializations" not in q.lower()
