"""Reads a knowledge base out of its vector store, and searches it, in the project's own Python.

One process answers many questions: a JSON line in, a JSON line out. The search model takes a while to load, so it stays
loaded; the store is opened for each question and closed again, because a folder of Qdrant data can only be open in one
place, and a run needs it. Answers start with PREFIX, so what libraries print is never taken for one. Designer stops the
process when it has been quiet for a while (app/services/knowledge_reader.py).
"""
import importlib
import json
import logging
import os
import re
import sys
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

PREFIX = "@@QLR "
MOST_PASSAGES = 500
SUPPORTED = ("chromadb", "qdrant", "pinecone", "pgvector")
_models = {}


class NotBuilt(Exception):
    """There is no such knowledge base in the store yet."""


def fill_env(value):
    """Settings may name an environment variable, {{ env.X }} or {{ env('X') }}, and the project's folder, which is the one this runs in."""
    if isinstance(value, str):
        value = re.sub(r"\{\{\s*project_root\s*\}\}", lambda m: os.getcwd(), value)
        return re.sub(r"\{\{\s*env(?:\.(\w+)|\(\s*['\"](\w+)['\"].*?\))\s*\}\}", lambda m: os.environ.get(m[1] or m[2], ""), value)
    if isinstance(value, dict):
        return {k: fill_env(v) for k, v in value.items()}
    return [fill_env(v) for v in value] if isinstance(value, list) else value


def library_class(component_type):
    import dagster_community_components
    return getattr(dagster_community_components, component_type.rsplit(".", 1)[-1])


def open_connection(connection):
    """The project's saved connection, ready to use."""
    cls = library_class(connection["type"])
    attributes = {k: v for k, v in fill_env(connection["attributes"]).items() if k in cls.model_fields and v not in (None, "")}
    made = cls(**attributes)
    resource = made.build_defs(None).resources[made.resource_key]
    return resource.process_config_and_initialize() if hasattr(resource, "process_config_and_initialize") else resource


@contextmanager
def client_of(connection):
    opened = open_connection(connection).get_client()
    if hasattr(opened, "__enter__") and hasattr(opened, "gen"):
        with opened as client:
            yield client
        return
    try:
        yield opened
    finally:
        if hasattr(opened, "close"):
            opened.close()


def local_folder(spec):
    """The folder the store is kept in, or None when it is a server."""
    connection, step = spec.get("connection"), spec["write"]
    provider = step.get("provider", "chromadb")
    if connection:
        a = connection["attributes"]
        if provider == "chromadb":
            return None if a.get("host") else a.get("local_path") or "./chroma_db"
        return a.get("local_path") if provider == "qdrant" else None
    return (step.get("connection_string") or "./chroma_db") if provider == "chromadb" else None


def passage(chunk_id, text, meta, vector=None, score=None):
    meta = {k: v for k, v in (meta or {}).items() if v not in (None, "", "None", "nan")}
    url = next((str(meta[k]) for k in ("url", "source_url", "link") if str(meta.get(k, "")).startswith(("http://", "https://"))), None)
    source = str(meta.get("source_id") or meta.get("doc_id") or chunk_id)
    p = {"id": str(meta.get("chunk_id") or chunk_id), "text": str(text or ""), "source": source, "title": str(meta.get("title") or url or source), "url": url}
    if str(meta.get("feedback_quarantined")).lower() == "true":
        p["left_out"] = True  # it kept being rated badly, so agents don't get it
    if vector is not None:
        p["vector"] = [float(x) for x in vector]
    if score is not None:
        p["score"] = float(score)
    return p


def _text_of(payload, column):
    return next((payload[k] for k in (column, "chunk_text", "text", "document", "content") if payload.get(k)), "")


def cosine(a, b):
    import numpy as np
    a, b = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    size = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(a @ b) / size if size else 0.0


@contextmanager
def store(spec):
    """(read, search) for the knowledge base's store: read() -> (passages, how many there are), search(vector, k) -> passages."""
    step, connection = fill_env(spec["write"]), spec.get("connection")
    provider, name = step.get("provider", "chromadb"), step.get("collection_name", "context_engineering_kb")
    column = step.get("text_column", "chunk_text")
    folder = local_folder(spec)
    if folder and not Path(fill_env(folder)).exists():
        raise NotBuilt()

    if provider == "chromadb":
        import chromadb
        with (client_of(connection) if connection else _plain(chromadb.PersistentClient(path=fill_env(folder)))) as client:
            try:
                c = client.get_collection(name=name)
            except Exception as e:
                if "does not exist" in str(e) or "NotFound" in type(e).__name__:
                    raise NotBuilt() from e
                raise

            def read():
                got = c.get(limit=MOST_PASSAGES, include=["documents", "metadatas", "embeddings"])
                return [passage(*p) for p in zip(got["ids"], got["documents"], got["metadatas"], got["embeddings"])], c.count()

            def search(vector, k):
                got = c.query(query_embeddings=[vector], n_results=k, include=["documents", "metadatas", "embeddings"])
                return [passage(i, d, m, score=cosine(vector, v)) for i, d, m, v in zip(got["ids"][0], got["documents"][0], got["metadatas"][0], got["embeddings"][0])]
            yield read, search

    elif provider == "qdrant":
        from qdrant_client import QdrantClient
        with (client_of(connection) if connection else _plain(QdrantClient(
                url=step.get("connection_string") or "localhost", api_key=os.environ.get(step.get("api_key_env_var") or "") or None))) as client:
            if not client.collection_exists(name):
                raise NotBuilt()

            def read():
                points, _ = client.scroll(name, limit=MOST_PASSAGES, with_payload=True, with_vectors=True)
                return [passage(p.id, _text_of(p.payload or {}, column), p.payload, p.vector) for p in points], client.count(name).count

            def search(vector, k):
                return [passage(p.id, _text_of(p.payload or {}, column), p.payload, score=p.score)
                        for p in client.query_points(collection_name=name, query=vector, limit=k).points]
            yield read, search

    elif provider == "pinecone":
        from pinecone import Pinecone
        with (client_of(connection) if connection else _plain(Pinecone(api_key=os.environ.get(step.get("api_key_env_var") or "PINECONE_API_KEY")))) as client:
            if name not in [i["name"] for i in client.list_indexes()]:
                raise NotBuilt()
            index = client.Index(name)

            def read():
                ids = []
                for page in index.list():
                    ids.extend(getattr(i, "id", i) for i in page)
                    if len(ids) >= MOST_PASSAGES:
                        break
                ids, found = ids[:MOST_PASSAGES], []
                for i in range(0, len(ids), 100):
                    for key, v in index.fetch(ids=ids[i:i + 100]).vectors.items():
                        found.append(passage(key, _text_of(v.metadata or {}, column), v.metadata, v.values))
                return found, int(index.describe_index_stats()["total_vector_count"])

            def search(vector, k):
                return [passage(m["id"], _text_of(m.get("metadata") or {}, column), m.get("metadata"), score=m["score"])
                        for m in index.query(vector=vector, top_k=k, include_metadata=True)["matches"]]
            yield read, search

    else:
        import psycopg
        from psycopg import sql
        url = open_connection(connection).connection_string if connection else os.environ.get(step.get("api_key_env_var") or "DATABASE_URL")
        if not url:
            raise ValueError(f"The database address isn't set ({step.get('api_key_env_var') or 'DATABASE_URL'}).")
        table = sql.Identifier(*name.split("."))
        with psycopg.connect(re.sub(r"^postgresql\+\w+://", "postgresql://", url), connect_timeout=10) as db:
            db.read_only = True
            if db.execute("SELECT to_regclass(%s)", (table.as_string(db),)).fetchone()[0] is None:
                raise NotBuilt()

            def read():
                rows = db.execute(sql.SQL("SELECT chunk_id, document, metadata, embedding::text FROM {} LIMIT {}").format(table, MOST_PASSAGES)).fetchall()
                total = db.execute(sql.SQL("SELECT count(*) FROM {}").format(table)).fetchone()[0]
                return [passage(i, d, m, json.loads(v)) for i, d, m, v in rows], total

            def search(vector, k):
                rows = db.execute(sql.SQL("SELECT chunk_id, document, metadata, 1 - (embedding <=> %s::vector) FROM {} ORDER BY embedding <=> %s::vector LIMIT {}").format(table, k),
                                  (json.dumps(vector), json.dumps(vector))).fetchall()
                return [passage(i, d, m, score=s) for i, d, m, s in rows]
            yield read, search


@contextmanager
def _plain(client):
    try:
        yield client
    finally:
        if hasattr(client, "close"):
            client.close()


def add_map(passages):
    """Takes the vectors out, and puts in what they say: a place on a flat map, and the passages most like each one."""
    import numpy as np
    vectors = [p.pop("vector", None) for p in passages]
    sizes = {len(v) for v in vectors if v}
    if len(passages) < 2 or len(sizes) != 1 or not all(vectors):
        for p in passages:
            p.update(x=0.5, y=0.5, similar=[])
        return passages
    v = np.asarray(vectors, dtype=np.float32)
    v = v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-9)
    alike = v @ v.T
    np.fill_diagonal(alike, -np.inf)
    centred = v - v.mean(axis=0)
    left, strength, _ = np.linalg.svd(centred, full_matrices=False)
    flat = (left * strength)[:, :2]
    if flat.shape[1] < 2:
        flat = np.hstack([flat, np.zeros((len(flat), 1))])
    low, high = flat.min(axis=0), flat.max(axis=0)
    flat = np.where(high - low > 1e-6, (flat - low) / np.maximum(high - low, 1e-6), 0.5)
    for i, p in enumerate(passages):
        near = np.argsort(-alike[i])[:3]
        p.update(x=round(float(flat[i, 0]), 4), y=round(float(flat[i, 1]), 4), similar=[passages[int(j)]["id"] for j in near if int(j) != i])
    return passages


def query_vector(spec, text):
    """The question, embedded the same way as the passages were."""
    step = fill_env(spec["embed"])
    # The library loads each component on its own, so its module is reached through one of the class's own functions.
    pipeline = SimpleNamespace(**library_class("ContextEngineeringPipelineComponent").get_form_config.__func__.__globals__)
    if step.get("provider", "sentence_transformers") == "sentence_transformers":
        name = pipeline._resolve_embedding_model_name(step)
        if name not in _models:
            from sentence_transformers import SentenceTransformer
            try:  # building it downloaded the model already; asking the internet about it again takes a while
                _models[name] = SentenceTransformer(name, local_files_only=True)
            except Exception:  # noqa: BLE001 -- not here yet
                _models[name] = SentenceTransformer(name)
        return _models[name].encode([text])[0].tolist()
    import pandas as pd
    resources, key = SimpleNamespace(), None
    if spec.get("embedding_connection"):
        key = "model"
        resources.model = open_connection(spec["embedding_connection"])
    context = SimpleNamespace(log=logging.getLogger("knowledge"), resources=resources)
    step = pipeline._connect_step({**step, "op": "embed"}, context, {"embedding": key, "llm": None, "store": None})
    column = step.get("text_column", "chunk_text")
    out = pipeline._do_embed_raw(pd.DataFrame({column: [text]}), step, context)
    return [float(x) for x in out[step.get("output_column", "embedding")].iloc[0]]


def best_first(rerank, question, passages):
    """The passages as the agents' search orders them, with the library's own code."""
    if not os.environ.get(rerank["key"]):
        raise ValueError(f"{rerank['key']} is empty, so the passages can't be put in order.")
    score = importlib.import_module(library_class("KnowledgeSearchServerComponent").__module__)._apply_rerank_model
    scores = score(question, [p["text"] for p in passages], rerank["model"], rerank["key"])
    return [passages[i] for i in sorted(range(len(passages)), key=lambda i: scores[i], reverse=True)]


def answer(request):
    spec = request["spec"]
    provider = spec["write"].get("provider", "chromadb")
    if provider not in SUPPORTED:
        return {"status": "unsupported"}
    try:
        if request["op"] == "warm":
            query_vector(spec, "ready")
            return {"status": "ok"}
        if request["op"] == "search":
            vector = query_vector(spec, request["query"])
            with store(spec) as (_, search):
                # What an agent gets: without what is left out, and as many as there would be without it.
                near = [p for p in search(vector, 40) if not p.get("left_out")]
            return {"status": "ok", "passages": best_first(spec["rerank"], request["query"], near[:20])[:8] if spec.get("rerank") and near else near[:8]}
        with store(spec) as (read, _):
            passages, total = read()
        return {"status": "ok" if passages else "empty", "passages": add_map(passages), "total": total}
    except NotBuilt:
        return {"status": "empty", "passages": [], "total": 0}
    except Exception as e:  # noqa: BLE001 -- told to the person
        said = f"{type(e).__name__}: {e}"
        if "already accessed by another instance" in said:
            return {"status": "busy"}
        return {"status": "error", "error": said[:600]}


def main():
    try:
        from dotenv import load_dotenv
        load_dotenv(Path.cwd() / ".env", override=False)
    except ImportError:
        pass
    print(PREFIX + json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        print(PREFIX + json.dumps(answer(json.loads(line)["args"])), flush=True)


if __name__ == "__main__":
    main()
