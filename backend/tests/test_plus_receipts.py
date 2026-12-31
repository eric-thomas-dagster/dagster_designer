import asyncio
from types import SimpleNamespace

import pytest
import yaml

from app.services import agent_receipts, plus_change, plus_receipts

T = "dagster_community_components."


def _file(kind, **a):
    return yaml.safe_dump({"type": T + kind, "attributes": a}, sort_keys=False)


def _of(text):
    return yaml.safe_load(text)["attributes"]


AGENT = _file("AgenticPipelineComponent", asset_name_prefix="inbox", steps=[{"id": "a", "mcp_servers": [{"server_resource_key": "docs_lookup"}]}])
SERVER = _file("KnowledgeSearchServerComponent", resource_key="s", mcp_server_resource_key="docs_lookup", receipts_db_path="{{ env.DESIGNER_RECEIPTS }}")
OTHER = _file("KnowledgeSearchServerComponent", resource_key="o", mcp_server_resource_key="other_lookup")


def test_an_agent_without_anything_gets_the_librarys_parts():
    after, add, says = plus_receipts.together({"a": AGENT, "s": SERVER, "o": OTHER}, "inbox")
    assert _of(after["a"])["receipts"] == {"resource_key": "context_receipts"}
    assert _of(after["s"])["receipts_sql_url_env_var"] == "RECEIPTS_DATABASE_URL" and "receipts_db_path" not in _of(after["s"]) and "o" not in after
    assert add["context_receipts"] == ("context_receipt_store", {"resource_key": "context_receipts", "backend": "sql", "sql_url_env_var": "RECEIPTS_DATABASE_URL", "usage_sensor_enabled": True})
    assert add["answer_ratings"] == ("answer_ratings", {"asset_name": "answer_ratings", "store_resource_key": "context_receipts"})
    assert any("Before you merge" in s for s in says)
    assert "designer" not in str([after, add]).lower()  # nothing in a deployment that only Designer knows


def test_what_is_there_already_stays_and_the_rest_of_the_file_too():
    store = "# ours\ntype: x.ContextReceiptStoreComponent\nattributes:\n  resource_key: kept\n  backend: sql  # snowflake\n  sql_connection:\n    dialect: snowflake\n  sql_schema: DB.R\n---\ntype: x.Other\n"
    after, add, _ = plus_receipts.together({"k": store, "a": AGENT, "s": SERVER}, "inbox")
    assert after["k"] == store.replace("  sql_schema: DB.R\n", "  sql_schema: DB.R\n  usage_sensor_enabled: true\n")
    assert _of(after["a"])["receipts"] == {"resource_key": "kept"}
    assert _of(after["s"])["receipts_sql_connection"] == {"dialect": "snowflake"} and _of(after["s"])["receipts_sql_schema"] == "DB.R"
    assert add["answer_ratings"][1]["store_resource_key"] == "kept"
    for keeps in (_file("AnswerRatingsComponent", **add["answer_ratings"][1]), _file("MCPToolCallComponent", tool_name="record_feedback")):  # the second: from before that part
        assert plus_receipts.together({"k": after["k"], "a": after["a"], "s": after["s"], "r": keeps}, "inbox")[:2] == ({}, {})
    assert list(plus_receipts.together({"k": store, "a": AGENT, "s": SERVER})[0]) == ["k"]  # only the sensor


def test_a_file_does_not_last_on_dagster_plus():
    after, add, _ = plus_receipts.together({"k": _file("ContextReceiptStoreComponent", resource_key="r", database_path="./r.sqlite3"), "a": AGENT}, "inbox")
    assert _of(after["k"]) == {"resource_key": "r", "backend": "sql", "sql_url_env_var": "RECEIPTS_DATABASE_URL", "usage_sensor_enabled": True}
    assert add["answer_ratings"][1]["store_resource_key"] == "r"  # without a knowledge base too
    with pytest.raises(plus_change.ChangeError, match="no receipt store"):
        plus_receipts.together({"a": AGENT})


def test_a_receipts_database_that_is_there_already_is_used_with_tables_of_its_own(monkeypatch):
    names = [("RECEIPTS_DB_URL", []), ("RECEIPT_TITLE", []), ("A_RECEIPTS_URL", ["other"]), ("DATABASE_URL", [])]

    async def ask(project, gql, *a, **k):
        assert "secretValue" not in gql.replace("canViewSecretValue", "")
        return {"secretsOrError": {"secrets": [{"secretName": n, "locationNames": at, "fullDeploymentScope": True} for n, at in names]}}
    monkeypatch.setattr(plus_change, "_ask", ask)
    look = lambda: asyncio.run(plus_receipts._database(SimpleNamespace(), "shop"))  # noqa: E731
    assert look() == "RECEIPTS_DB_URL"
    names.append(("RECEIPTS_DATABASE_URL", []))
    assert look() == "RECEIPTS_DATABASE_URL"
    names[:] = names[1:4]
    assert look() is None
    files = {"a": AGENT, "k": _file("ContextReceiptStoreComponent", resource_key="r", database_path="x")}
    for have in (files, {"a": AGENT}):
        after, add, says = plus_receipts.together(have, "inbox", there="RECEIPTS_DB_URL", prefix="shop_")
        store = _of(after["k"]) if "k" in have else add["context_receipts"][1]
        assert (store["backend"], store["sql_url_env_var"], store["sql_table_prefix"]) == ("sql", "RECEIPTS_DB_URL", "shop_")
        assert any("has already" in s for s in says) and not any("Before you merge" in s for s in says)
        assert plus_receipts._driver(have, after, add) == ["sqlalchemy", "psycopg2-binary"]
    assert plus_receipts._driver(after | {"k": _file("ContextReceiptStoreComponent", backend="sql", sql_url_env_var="X")}, {}, {}) == []


def test_it_says_what_an_agent_has(monkeypatch):
    uses = ["context_receipts"]

    async def ask(project, gql, deployment=None, variables=None, timeout=30):
        if "repositoriesOrError" in gql:
            return {"repositoriesOrError": {"nodes": [{"location": {"name": "shop"}, "sensors": [{"name": n, "sensorState": {"status": s}} for n, s in (("other_usage_sensor", "RUNNING"), ("context_receipts_usage_sensor", "STOPPED"))]}]}}
        return {"assetNodes": [{"requiredResources": [{"resourceKey": u} for u in uses]}] if "requiredResources" in gql else []}
    monkeypatch.setattr(plus_change, "_ask", ask)
    assert asyncio.run(plus_receipts.state(SimpleNamespace(), "shop", ["inbox"])) == {"sensor": {"name": "context_receipts_usage_sensor", "on": False}, "receipts": True, "rates": False}
    uses.clear()
    assert asyncio.run(plus_receipts.state(SimpleNamespace(), "shop", ["inbox"]))["receipts"] is False


def test_what_it_looked_up_is_read_from_its_own_steps():
    trace = '[{"tool_name": "docs_lookup__search_knowledge", "tool_result_preview": "{\\"chunks\\":[{\\"chunk_id\\":\\"a_0\\",\\"text\\":\\"x\\"},{\\"chunk_id\\":\\"b_0\\",\\"te"}, {"tool_name": "Read", "tool_result_preview": "1"}]'
    run = {"assetMaterializations": [{"assetKey": {"path": [k]}, "timestamp": "1000", "metadataEntries": [{"label": "a__tool_call_trace", "jsonString": trace}]} for k in ("inbox", "not_mine")]}
    assert agent_receipts.lookups(run, ["inbox"]) == [{"knowledge": "docs", "at": "1970-01-01T00:00:01+00:00", "passages": ["a_0", "b_0"]}]


def test_a_change_of_some_files_goes_in_one_pull_request_and_never_over_newer_ones(monkeypatch):
    from app.services import promotion_service
    from app.services.drafts_service import Draft
    there, sent = {"a.yaml": "old\n"}, []

    class GitHub:
        def __init__(self, repo): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): pass
        async def read(self, path, ref): return there.get(path)

    async def send(home, files, title, body, **kw):
        sent.append(files)
        return {"pull_request": "url", "branch": "b"}
    monkeypatch.setattr(plus_change, "GitHub", GitHub)
    monkeypatch.setattr(plus_change, "send", send)
    monkeypatch.setattr(promotion_service, "update_draft", lambda *a, **k: None)
    files = [{"path": "a.yaml", "before": "old\n", "after": "new\n"}, {"path": "b.yaml", "before": "", "after": "b\n"}]
    draft = Draft(project_id="p", location_name="shop", component_type="Receipts", component_id="receipts", attributes="", edit={**files[0], "files": files})
    promote = lambda: asyncio.run(promotion_service._promote_edit("p", draft, SimpleNamespace(owner_repo="a/b"), "main"))  # noqa: E731
    assert promote()["files_written"] == ["a.yaml", "b.yaml"] and sent == [{"a.yaml": "new\n", "b.yaml": "b\n"}]
    there["b.yaml"] = "somebody's\n"
    with pytest.raises(RuntimeError, match="b.yaml was changed"):
        promote()


def test_a_knowledge_base_learns_from_ratings():
    base = _file("ContextEngineeringPipelineComponent", asset_name="docs", steps=[], receipts={"min_outcomes": 2})
    server = _file("KnowledgeSearchServerComponent", mcp_server_resource_key="docs_lookup", knowledge_base="docs")
    store = _file("ContextReceiptStoreComponent", resource_key="kept", backend="sql", sql_url_env_var="DB", usage_sensor_enabled=True)
    after, add, says = plus_receipts.together({"b": base, "s": server, "o": OTHER, "k": store}, knowledge="docs")
    assert _of(after["b"])["receipts"] == {"min_outcomes": 2, "resource_key": "kept", "window_days": 30, "quarantine": {"mean_outcome_below": -0.3, "mode": "flag"}}
    assert _of(after["s"])["receipts_sql_url_env_var"] == "DB" and set(after) == {"b", "s"} and add == {} and len(says) == 2
    assert plus_receipts.together({"b": after["b"], "s": after["s"], "k": store}, knowledge="docs")[:2] == ({}, {})
    for text, words in ((base, "isn't made by"), (_file("ContextEngineeringPipelineComponent", asset_name="other", execution_mode="sql"), "warehouse")):
        with pytest.raises(plus_change.ChangeError, match=words):
            plus_receipts.together({"b": text, "k": store}, knowledge="other")
