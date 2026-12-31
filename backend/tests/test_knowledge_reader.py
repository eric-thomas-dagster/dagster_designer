"""The knowledge base preview: which store to read, and what the reader makes of it."""
import sys
from types import SimpleNamespace

import pytest

from app.services import knowledge_reader
from scripts import read_knowledge_base as reader

CEP = "dagster_community_components.ContextEngineeringPipelineComponent"
STEPS = [{"op": "chunk"}, {"op": "embed", "provider": "openai"}, {"op": "write_vector_store", "provider": "qdrant", "collection_name": "kb"}]


def _c(component_type, **attributes):
    return SimpleNamespace(component_type=component_type, attributes=attributes)


def test_the_spec_carries_the_store_the_model_and_their_connections():
    parts = [_c("x.QdrantResourceComponent", resource_key="vectors", local_path="./q"), _c("x.OpenAIResourceComponent", resource_key="ai"),
             _c(CEP, asset_name="kb", steps=STEPS, vector_store_resource_key="vectors", embedding_resource_key="ai")]
    spec = knowledge_reader.knowledge_base_spec(parts, "kb")
    assert spec["write"]["collection_name"] == "kb" and spec["embed"]["provider"] == "openai"
    assert spec["connection"] == {"type": "x.QdrantResourceComponent", "attributes": {"resource_key": "vectors", "local_path": "./q"}}
    assert spec["embedding_connection"]["type"] == "x.OpenAIResourceComponent"
    with pytest.raises(LookupError, match="vectors"):
        knowledge_reader.knowledge_base_spec(parts[1:], "kb")


def test_only_a_knowledge_base_with_a_store_can_be_read():
    assert knowledge_reader.knowledge_base_spec([_c("x.DataframeFromCsvComponent", asset_name="kb")], "kb") is None
    assert knowledge_reader.knowledge_base_spec([_c(CEP, asset_name="kb", steps=STEPS[:2])], "kb") is None
    assert knowledge_reader.knowledge_base_spec([_c(CEP, asset_name="kb", steps=STEPS, execution_mode="sql")], "kb") is None


def test_a_knowledge_base_that_was_never_built_is_empty_and_nothing_is_created(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for spec in ({"write": {"provider": "chromadb"}}, {"write": {"provider": "qdrant"}, "connection": {"type": "x", "attributes": {"local_path": "./q"}}}):
        assert reader.answer({"op": "passages", "spec": spec})["status"] == "empty"
    assert list(tmp_path.iterdir()) == []
    assert reader.answer({"op": "passages", "spec": {"write": {"provider": "lancedb"}}}) == {"status": "unsupported"}


def test_a_passage_is_named_after_its_document():
    p = reader.passage("d_1", "text", {"source_id": "d", "title": "nan", "url": "https://a.example/d"}, vector=[1, 0])
    assert (p["source"], p["title"], p["url"], p["vector"]) == ("d", "https://a.example/d", "https://a.example/d", [1.0, 0.0])
    assert reader.passage("d_1", None, {"url": "javascript:alert(1)"})["url"] is None
    assert "left_out" not in reader.passage("d_1", "", {"feedback_quarantined": False}) and reader.passage("d_1", "", {"feedback_quarantined": "True"})["left_out"]


def test_the_map_puts_alike_passages_near_each_other():
    pytest.importorskip("numpy")
    vectors = {"a1": [1, 0, 0.1], "a2": [1, 0, 0.15], "b1": [0, 1, 0], "b2": [0.05, 1, 0]}
    out = {p["id"]: p for p in reader.add_map([reader.passage(k, k, {}, vector=v) for k, v in vectors.items()])}
    far = lambda i, j: (out[i]["x"] - out[j]["x"]) ** 2 + (out[i]["y"] - out[j]["y"]) ** 2  # noqa: E731
    assert far("a1", "a2") < far("a1", "b1") and out["a1"]["similar"][0] == "a2" and out["b2"]["similar"][0] == "b1"
    assert all("vector" not in p and 0 <= p["x"] <= 1 and 0 <= p["y"] <= 1 for p in out.values())
    assert reader.add_map([reader.passage("one", "x", {}, vector=[1, 2])])[0]["similar"] == []


def test_settings_can_name_environment_variables(monkeypatch):
    monkeypatch.setenv("KB_URL", "http://db")
    assert reader.fill_env({"a": "{{ env.KB_URL }}", "b": ["{{ env('KB_URL') }}/x"], "c": 1}) == {"a": "http://db", "b": ["http://db/x"], "c": 1}


def test_one_process_answers_several_questions(tmp_path):
    ask = lambda provider: knowledge_reader.ask(sys.executable, tmp_path, {"op": "passages", "spec": {"write": {"provider": provider}}})  # noqa: E731
    try:
        assert ask("chromadb")["status"] == "empty"
        first = knowledge_reader._readers[str(tmp_path)].proc.pid
        assert ask("other") == {"status": "unsupported"}
        assert knowledge_reader._readers[str(tmp_path)].proc.pid == first
    finally:
        knowledge_reader.stop_for(tmp_path)
    assert str(tmp_path) not in knowledge_reader._readers


def test_trying_it_puts_the_passages_in_the_order_agents_get_them(monkeypatch):
    tool = _c("x.KnowledgeSearchServerComponent", knowledge_base="kb", rerank_model="llm/m", rerank_api_key_env_var="K")
    base = _c(CEP, asset_name="kb", steps=STEPS)
    spec = knowledge_reader.knowledge_base_spec([base, tool], "kb")
    assert spec["rerank"] == {"model": "llm/m", "key": "K"}
    assert "rerank" not in knowledge_reader.knowledge_base_spec([base, _c("x.KnowledgeSearchServerComponent", knowledge_base="other", rerank_model="llm/m")], "kb")

    asked = []
    part = SimpleNamespace(_apply_rerank_model=lambda q, texts, model, key: asked.append((q, model, key)) or [len(t) for t in texts])
    monkeypatch.setitem(sys.modules, "library_part", part)
    monkeypatch.setattr(reader, "library_class", lambda _t: type("Tool", (), {"__module__": "library_part"}))
    monkeypatch.setattr(reader, "query_vector", lambda *_a: [1.0])
    monkeypatch.setattr(reader, "store", lambda _s: __import__("contextlib").nullcontext((None, lambda _v, _k: [
        reader.passage("a", "short", {}), reader.passage("b", "the longest one", {}), reader.passage("c", "left out, though it is longer", {"feedback_quarantined": True})])))
    monkeypatch.delenv("K", raising=False)
    assert "K is empty" in reader.answer({"op": "search", "query": "q", "spec": spec})["error"]
    monkeypatch.setenv("K", "x")
    assert [p["id"] for p in reader.answer({"op": "search", "query": "q", "spec": spec})["passages"]] == ["b", "a"]
    assert asked == [("q", "llm/m", "K")]
