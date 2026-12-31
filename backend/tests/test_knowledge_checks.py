import asyncio
import json

import pytest
import yaml

from app.services import knowledge_checks as checks, plus_change

T = "dagster_community_components."


def _file(kind, **a):
    return yaml.safe_dump({"type": T + kind, "attributes": a}, sort_keys=False)


def _node(name, kinds=("rag", "eval"), base=None, deps=("docs",), location="shop"):
    return {"assetKey": {"path": [name]}, "kinds": list(kinds), "tags": [{"key": "dagster-community/knowledge-base-name", "value": base}] if base else [],
            "dependencyKeys": [{"path": [d]} for d in deps], "repository": {"name": "r", "location": {"name": location}}}


def _event(at, run, **says):
    return {"timestamp": str(at * 1000), "runId": run, "metadataEntries": [{"label": k, "jsonString": json.dumps(v)} for k, v in says.items()]}


def test_it_is_found_however_it_was_made():
    nodes = [_node("other", base="faq"), _node("snowflake", kinds=("snowflake",)), _node("docs_eval")]
    assert checks.of(nodes, "docs")["assetKey"]["path"] == ["docs_eval"] and checks.of(nodes, "faq")["assetKey"]["path"] == ["other"]
    assert checks.of(nodes, "docs", "elsewhere") is None and checks.of([_node("both", deps=("docs", "faq"))], "docs") is None


def _read(info, events, nodes=None):
    async def ask(gql, values):
        return {"assetNodes": nodes or [_node("docs_eval", base="docs")]} if "dependencyKeys" in gql else {"assetNodes": [{"assetMaterializations": events}], "assetsLatestInfo": info}
    return asyncio.run(checks.read(ask, "docs"))


def test_how_it_went_comes_from_what_dagster_keeps():
    result = {"question": "How long?", "score": 0.5, "hit": True, "rank": 2, "matched_terms": ["30"], "missing_terms": ["days"], "sources": [{"source": "a"}, {"source": "docs", "doc_id": "b"}]}
    events = [_event(30, "r3", ad_hoc_result={"score": 1}), _event(20, "r2", eval_summary={"score": 0.5, "passed": False, "questions": 1}, eval_results=[result]),
              _event(10, "r1", eval_summary={"score": 1, "passed": True, "questions": 1}, eval_results=[result])]
    out = _read([{"assetKey": {"path": ["docs_eval"]}, "inProgressRunIds": ["r4"], "latestRun": {"id": "r3", "status": "SUCCESS", "endTime": 30}}, {"assetKey": {"path": ["docs"]}, "latestMaterialization": {"timestamp": "25000"}}], events)
    assert (out["asset"], out["running"], out["failed"], out["built"]) == ("docs_eval", True, None, 25)
    assert [r["run_id"] for r in out["runs"]] == ["r2", "r1"] and "results" not in out["runs"][1]
    assert out["runs"][0]["results"] == [{"question": "How long?", "found": ["30"], "missing": ["days"], "hit": True, "rank": 2, "pages": ["a", "b"]}]
    broke = [{"assetKey": {"path": ["docs_eval"]}, "latestRun": {"id": "r9", "status": "FAILURE", "endTime": 40}}]
    assert _read(broke, events)["failed"] == "r9"
    assert _read([], [], [_node("x", kinds=())]) == {"ready": True, "asset": None, "runs": []}


def test_questions_are_added_to_a_repository_or_changed_in_it():
    wanted = {"golden_set": [{"question": "How long?", "expected_terms": ["30 days"]}], "k": 5, "min_score": 0.6}
    server = _file("KnowledgeSearchServerComponent", resource_key="docs_search", knowledge_base="docs")
    _, add, says = checks.together({"s": server}, "docs", wanted)
    (name, (component, made)), = add.items()
    assert (name, component, made["search_resource_key"], made["upstream_asset_key"]) == ("docs_eval", "knowledge_base_eval", "docs_search", "docs") and "60%" in says[0]
    mine = "# ours\n" + _file("KnowledgeBaseEvalComponent", **{**made, "regression_pct": 5})
    more = {**wanted, "golden_set": [*wanted["golden_set"], {"question": "Who?", "expected_terms": ["Ann"]}]}
    after, add, _ = checks.together({"s": server, "e": mine}, "docs", more)
    assert add == {} and after["e"].startswith("# ours") and yaml.safe_load(after["e"])["attributes"] == {**made, "regression_pct": 5, **more}
    assert checks.together({"e": mine}, "docs", wanted)[0] == {}
    with pytest.raises(plus_change.ChangeError, match="no search to check"):
        checks.together({"s": server}, "faq", wanted)


def test_only_words_that_are_there_are_suggested():
    passages = [{"text": "Return it within 30 days.", "source": "returns.md"}, {"text": "We ship to Norway", "source": ""}]
    said = {"questions": [{"question": "How long can I return it?", "passage": 1, "words": ["30 days", "refund"]}, {"question": "Where to?", "passage": 2, "words": ["norway"]},
                          {"question": "Made up?", "passage": 2, "words": ["Sweden"]}, {"question": "No passage", "passage": 7, "words": ["x"]}]}
    asked = []

    async def llm(system, about):
        asked.append(about)
        return "nothing" if len(asked) == 1 else json.dumps(said)
    assert asyncio.run(checks.suggest(passages, llm)) == [
        {"question": "How long can I return it?", "expected_terms": ["30 days"], "expected_sources": ["returns.md"]}, {"question": "Where to?", "expected_terms": ["norway"]}]
    assert len(asked) == 2 and "[1] Return it" in asked[0]
    with pytest.raises(ValueError, match="nothing in it"):
        asyncio.run(checks.suggest([], llm))
