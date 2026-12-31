"""Answers that never reached Slack, Teams or an inbox, although the run that should have sent them is green."""
import asyncio
import json

from app.services.agent_unsent import unsent


def _node(key, *after, **said):
    entries = [{"label": k, "jsonString": json.dumps(v)} if isinstance(v, list) else {"label": k, "intValue": v} for k, v in said.items()]
    return {"assetKey": {"path": key.split("/")}, "dependedByKeys": [{"path": a.split("/")} for a in after],
            "assetMaterializations": [{"timestamp": "5000", "runId": "r1", "metadataEntries": entries}] if said else []}


def _found(*nodes, made=("bot_answer",)):
    asked = []

    async def ask(gql, values):
        keys = ["/".join(k["path"]) for k in values["keys"]]
        asked.append(keys)
        return {"assetNodes": [n for n in nodes if "/".join(n["assetKey"]["path"]) in keys]}
    return asyncio.run(unsent(ask, list(made))), asked


def test_finds_the_message_behind_the_table_of_the_answer():
    found, asked = _found(_node("bot_answer", "bot_message"), _node("bot_message", "bot_teams", "bot_email"),
                          _node("bot_teams", messages_failed=1, messages_sent=0, first_errors=["webhook rejected payload", "x"]), _node("bot_email", messages_failed=0, messages_sent=1))
    assert found == [{"asset": "bot_teams", "run_id": "r1", "at": 5.0, "failed": 1, "sent": 0, "why": "webhook rejected payload"}]
    assert asked == [["bot_answer"], ["bot_message"], ["bot_teams", "bot_email"]]


def test_a_circle_ends_and_an_older_step_has_no_reason():
    found, asked = _found(_node("bot_answer", "bot_email"), _node("bot_email", "bot_answer", messages_failed=2))
    assert found[0]["failed"] == 2 and found[0]["why"] is None and len(asked) == 2


def test_dagster_is_still_starting():
    async def ask(gql, values):
        return None
    assert asyncio.run(unsent(ask, ["a"])) is None
