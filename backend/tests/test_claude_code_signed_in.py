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
