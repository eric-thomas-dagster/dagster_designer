import asyncio
import json
from types import SimpleNamespace

import pytest
import yaml

from app.services import knowledge_ask as k, plus_change, plus_live

T = "dagster_community_components."


def _file(kind, **a):
    return yaml.safe_dump({"type": T + kind, "attributes": a}, sort_keys=False)


def _node(tool="search_knowledge", deps=("docs",), location="shop", partitions="docs_ask_questions"):
    return {"assetKey": {"path": ["docs_ask"]}, "tags": [{"key": "dagster-community/mcp-tool", "value": tool}], "dependencyKeys": [{"path": [d]} for d in deps],
            "repository": {"name": "r", "location": {"name": location}}, "partitionDefinition": {"dimensionTypes": [{"name": "default", "dynamicPartitionsDefinitionName": partitions}]}}


def test_it_is_known_by_what_it_does():
    assert k.of([_node()], "docs", "shop") == {"asset": ["docs_ask"], "repository": "r", "location": "shop", "partitions": "docs_ask_questions"}
    assert not any(k.of([n], "docs", "shop") for n in (_node("record_feedback"), _node(deps=()), _node(location="web"), _node(partitions=None), {**_node(), "partitionDefinition": None}))


def test_the_step_uses_the_search_the_agents_use():
    server = _file("KnowledgeSearchServerComponent", knowledge_base="docs", resource_key="s", mcp_server_resource_key="docs_lookup")
    _, add, _ = k.together({"a": server}, "docs")
    component, a = add["docs_ask"]
    assert component == "mcp_tool_call" and a["server_resource_key"] == "docs_lookup" and a["deps"] == ["docs"] and a["tool_args"]["query"] == "{partition_key}"
    assert k.together({"a": server, "b": _file("MCPToolCallComponent", **a)}, "docs") == ({}, {}, [])
    with pytest.raises(plus_change.ChangeError, match="Let an agent use it first"):
        k.together({"a": server}, "faq")


def _there(monkeypatch, status="SUCCESS", said=None, nodes=None):
    asked, started = [], []

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        asked.append((gql, variables))
        if gql is k.ASSETS_THERE_QUERY:
            return {"assetNodes": nodes if nodes is not None else [_node()]}
        if gql is plus_live._WHY:
            return {"logsForRun": {"events": [{"__typename": "ExecutionStepFailureEvent", "stepKey": "x", "error": {"message": "wrapped", "cause": {"message": "No key"}}}]}}
        if gql is k._ANSWER:
            made = [{"runId": "r1", "metadataEntries": [{"label": "response_preview", "jsonString": json.dumps(said)}]}] if said is not None else []
            return {"runOrError": {"status": status}, "assetNodes": [{"assetMaterializations": [{"runId": "older", "metadataEntries": []}, *made]}]}
        return {"addDynamicPartition": {"__typename": "DuplicateDynamicPartitionError"}}

    async def launch(project, deployment, params):
        started.append(params)
        return "r1"
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(plus_live, "_launch", launch)
    return asked, started


def test_a_question_asked_before_can_be_asked_again(monkeypatch):
    asked, started = _there(monkeypatch)
    assert asyncio.run(k.ask(SimpleNamespace(dagster_plus_deployment="prod"), "shop", "docs", " How long\n is it...... ")) == "r1"
    assert asked[1][1]["key"] == "How long is it…" == started[0]["executionMetadata"]["tags"][0]["value"]


@pytest.mark.parametrize("question, why", [("  ", "Type a question"), ("x" * 301, "at most 300")])
def test_what_cannot_be_asked(monkeypatch, question, why):
    _, started = _there(monkeypatch)
    with pytest.raises(plus_change.ChangeError, match=why):
        asyncio.run(k.ask(None, "shop", "docs", question))
    assert not started


@pytest.mark.parametrize("status, said, want", [
    ("STARTED", None, {"status": "looking"}),
    ("SUCCESS", None, {"status": "looking"}),  # what it saved isn't there yet
    ("SUCCESS", {"chunks": [{"text": "30 days", "doc_id": "returns", "source": "docs"}]}, {"status": "done", "passages": [{"text": "30 days", "source": "returns"}]}),
    ("SUCCESS", {"chunks": []}, {"status": "done", "passages": []}),
    ("FAILURE", None, {"status": "failed", "problem": "No key"}),
])
def test_how_it_goes(monkeypatch, status, said, want):
    _there(monkeypatch, status, said)
    assert asyncio.run(k.answer(None, "shop", "docs", "How long?", "r1")) == want


def test_text_that_is_no_answer_is_not_nothing_found(monkeypatch):
    _there(monkeypatch, said="oops")
    assert asyncio.run(k.answer(None, "shop", "docs", "How long?", "r1"))["status"] == "failed"
