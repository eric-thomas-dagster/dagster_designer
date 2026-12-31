import json
from pathlib import Path

import pytest

from app.services import ai_apps, knowledge_apps as k
from app.services.connections import LookupProblem

MODULE = "dagster_community_components.assets.ai.knowledge_search_server.component"


def server(**env):
    return {"command": ["/venv/python", "-m", MODULE], "env": {"KNOWLEDGE_SEARCH_PROVIDER": "chromadb", "KNOWLEDGE_SEARCH_CONNECTION_STRING": "/p/chroma_db", **env}}


@pytest.fixture
def folder(tmp_path):
    (tmp_path / ".env").write_text("OPENAI_API_KEY=sk-very-secret-value\nVECTOR_URL=postgresql://ann:pw@db.shop.test/docs\n")
    return tmp_path


def test_no_key_is_written_into_an_app(folder):
    s = server(KNOWLEDGE_SEARCH_PROVIDER="pgvector", KNOWLEDGE_SEARCH_CONNECTION_STRING="postgresql://ann:pw@db.shop.test/docs", KNOWLEDGE_SEARCH_EMBED_API_KEY_ENV_VAR="OPENAI_API_KEY",
               OPENAI_API_KEY="sk-very-secret-value", KNOWLEDGE_SEARCH_RUN_ID="{run_id}", KNOWLEDGE_SEARCH_RECEIPTS_DB_PATH="/p/receipts.sqlite3")
    mine, theirs = k.here(s, folder, Path("/venv/python")), k.there(s, "knowledge_search_server", {"embed_provider": "openai"}, folder)
    for entry in (mine, theirs):
        text = json.dumps(entry)
        assert "sk-very" not in text and "ann:pw" not in text and "run_id" not in text and "VECTOR_URL" in text
    assert mine["args"][:5] == ["-m", "dotenv", "-f", str(folder / ".env"), "run"] and "KNOWLEDGE_SEARCH_RECEIPTS_DB_PATH" in mine["env"]
    assert theirs["env"]["OPENAI_API_KEY"] == "YOUR OPENAI_API_KEY" and theirs["env"]["VECTOR_URL"] == "YOUR VECTOR_URL"
    assert "KNOWLEDGE_SEARCH_RECEIPTS_DB_PATH" not in theirs["env"] and "openai" in theirs["args"] and "psycopg[binary]" in theirs["args"]


def test_a_password_that_isnt_a_saved_key_is_refused(folder):
    with pytest.raises(LookupProblem, match="password"):
        k.here(server(KNOWLEDGE_SEARCH_CONNECTION_STRING="postgresql://ann:other@db.shop.test/docs"), folder, Path("/venv/python"))


def test_the_started_program_gets_the_saved_address(monkeypatch):
    import runpy
    monkeypatch.setenv("VECTOR_URL", "postgresql://x")
    ran = []
    monkeypatch.setattr(runpy, "run_module", lambda m, **kw: ran.append((m, kw["run_name"])))
    monkeypatch.setenv("KNOWLEDGE_SEARCH_CONNECTION_STRING", "")
    exec(k._start(MODULE, {"KNOWLEDGE_SEARCH_CONNECTION_STRING": "VECTOR_URL"})[1], {})
    import os
    assert ran == [(MODULE, "__main__")] and os.environ["KNOWLEDGE_SEARCH_CONNECTION_STRING"] == "postgresql://x"


@pytest.mark.parametrize("env, said", [
    ({}, "folder on this computer"),
    ({"KNOWLEDGE_SEARCH_PROVIDER": "qdrant", "KNOWLEDGE_SEARCH_CONNECTION_STRING": ""}, "runs on this computer"),
    ({"KNOWLEDGE_SEARCH_PROVIDER": "qdrant", "KNOWLEDGE_SEARCH_CONNECTION_STRING": "http://localhost:6333"}, "runs on this computer"),
    ({"KNOWLEDGE_SEARCH_PROVIDER": "qdrant", "KNOWLEDGE_SEARCH_CONNECTION_STRING": "https://x.qdrant.test"}, None),
    ({"KNOWLEDGE_SEARCH_PROVIDER": "pinecone", "KNOWLEDGE_SEARCH_CONNECTION_STRING": ""}, None),
])
def test_who_else_can_reach_it(env, said):
    why = k.why_only_here(server(**env))
    assert why is None if said is None else said in why


def test_claude_keeps_its_other_settings(tmp_path, monkeypatch):
    file = tmp_path / "claude_desktop_config.json"
    file.write_text('{\n  "theme": "dark",\n  "mcpServers": {"other": {"command": "x"}, "dagster-designer": {"command": "y"}}\n}')
    monkeypatch.setattr(k, "_desktop_files", lambda: [file])
    entry = {"command": "/venv/python", "args": ["-m", MODULE], "env": {"KNOWLEDGE_SEARCH_JSON": '{"a": "}"}'}}
    assert "Quit Claude" in k.change("claude_desktop", "shop-docs", entry, True)
    now = json.loads(file.read_text())
    assert now["theme"] == "dark" and set(now["mcpServers"]) == {"other", "dagster-designer", "shop-docs"} and now["mcpServers"]["shop-docs"] == entry
    assert next(a for a in k.listed("shop-docs", entry) if a["id"] == "claude_desktop")["connected"]
    assert next(a for a in k.listed("shop-docs", {**entry, "env": {}}) if a["id"] == "claude_desktop")["old"]
    k.change("claude_desktop", "shop-docs", {**entry, "env": {}}, True)
    k.change("claude_desktop", "shop-docs", entry, False)
    assert set(json.loads(file.read_text())["mcpServers"]) == {"other", "dagster-designer"}


def test_hermes_gets_the_whole_command(monkeypatch):
    """It drops everything after a -- that comes behind its --args, and there is one in the command."""
    ran = []
    monkeypatch.setattr(ai_apps, "hermes_put", lambda *a: ran.append(a))
    k.APPS["hermes"]["put"]("shop-docs", {"command": "python", "args": ["-m", "dotenv", "run", "--", "python"], "env": {"A": "1", "B": "2"}})
    k.APPS["hermes"]["put"]("shop-docs", {"command": "python", "args": [], "env": {}})
    assert [a[1] for a in ran] == [["--env", "A=1", "B=2", "--", "python", "-m", "dotenv", "run", "--", "python"], ["--", "python"]]


def test_an_app_that_isnt_there(monkeypatch):
    monkeypatch.setattr(ai_apps, "find", lambda app: None)
    with pytest.raises(ValueError, match="wasn't found"):
        k.change("codex", "a", {"command": "x", "args": [], "env": {}}, True)


def test_names():
    assert k.name_for("Copper and Clay", "help_docs_kb") == "copper-and-clay-help-docs-kb"
    assert k.name_for("Ø", "docs") == "docs"
