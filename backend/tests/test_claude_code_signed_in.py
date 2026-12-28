"""claude_code_planner.signed_in reads `claude auth status --json` so the AI bar can ask for a sign-in up front instead of
failing a minute into a request with "Not logged in · Please run /login"."""

import subprocess

import pytest

from app.services import claude_code_planner as cc


@pytest.fixture(autouse=True)
def _clear_cache():
    cc._SIGNED_IN_CACHE.clear()
    yield
    cc._SIGNED_IN_CACHE.clear()


def _fake_run(stdout: str, calls: list):
    def run(cmd, **kwargs):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
    return run


@pytest.mark.parametrize("stdout,expected", [
    ('{"loggedIn": true, "authMethod": "claude.ai"}', True),
    ('{"loggedIn": false}', False),
    ("error: unknown command 'auth'", None),  # an older CLI
    ('{"something": 1}', None),
])
def test_signed_in_reads_auth_status(monkeypatch, stdout, expected):
    calls: list = []
    monkeypatch.setattr(subprocess, "run", _fake_run(stdout, calls))
    assert cc.signed_in("claude") is expected
    assert calls == [["claude", "auth", "status", "--json"]]


def test_signed_in_is_cached_until_refresh(monkeypatch):
    calls: list = []
    monkeypatch.setattr(subprocess, "run", _fake_run('{"loggedIn": false}', calls))
    cc.signed_in("claude")
    cc.signed_in("claude")
    assert len(calls) == 1
    monkeypatch.setattr(subprocess, "run", _fake_run('{"loggedIn": true}', calls))
    assert cc.signed_in("claude", refresh=True) is True
    assert len(calls) == 2


@pytest.mark.parametrize("signed_in, keeps_key", [(True, False), (False, True), (None, True)])
def test_a_saved_key_does_not_replace_the_persons_own_sign_in(monkeypatch, signed_in, keeps_key):
    from app.services import dagster_ai_service as ai
    monkeypatch.setattr(ai, "find_claude_cli", lambda: "claude")
    monkeypatch.setattr(cc, "signed_in", lambda path: signed_in)
    env = ai.sign_in_env({"ANTHROPIC_API_KEY": "made-up", "PATH": "p"})
    assert ("ANTHROPIC_API_KEY" in env) is keeps_key and env["PATH"] == "p"


@pytest.mark.parametrize("on, signed_in, expected", [("1", True, True), ("1", None, True), ("1", False, False), ("0", True, False)])
def test_it_goes_before_a_key_only_when_on_and_signed_in(monkeypatch, on, signed_in, expected):
    monkeypatch.setenv(cc.ENV_FLAG, on)
    monkeypatch.setattr(cc, "find_claude_cli", lambda: "claude")
    monkeypatch.setattr(cc, "signed_in", lambda path: signed_in)
    assert cc.preferred() is expected


def test_a_key_answers_when_claude_code_cannot(monkeypatch):
    import asyncio

    from fastapi import HTTPException

    from app.api import projects
    from app.services import claude_code_llm

    async def limit(*a, **k):
        raise claude_code_llm.GenieError("limit reached")
    monkeypatch.setattr(claude_code_llm, "preferred", lambda: True)
    monkeypatch.setattr(claude_code_llm, "complete", limit)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    with pytest.raises(HTTPException, match="limit reached"):
        asyncio.run(projects._call_llm("s", "u"))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "made-up")

    class Client:
        def __init__(self, **k): ...
        async def __aenter__(self): return self
        async def __aexit__(self, *a): ...
        async def post(self, *a, **k):
            import httpx
            return httpx.Response(200, json={"content": [{"type": "text", "text": "from the key"}]})
    monkeypatch.setattr("httpx.AsyncClient", Client)
    assert asyncio.run(projects._call_llm("s", "u")) == "from the key"
