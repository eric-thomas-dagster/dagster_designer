import json
import subprocess
from types import SimpleNamespace

import pytest

from app.services import claude_accounts, claude_code_planner


@pytest.fixture(autouse=True)
def place(tmp_path, monkeypatch):
    monkeypatch.setattr(claude_accounts, "_root", lambda: tmp_path / "accounts")
    monkeypatch.setattr(claude_accounts, "find_claude_cli", lambda: "claude")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "made-up")
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "made-up")
    return tmp_path / "accounts"


def test_an_account_has_its_own_folder_and_no_other_sign_in(place, monkeypatch):
    asked = []

    def run(cmd, env=None, **_):
        asked.append((cmd[1:], env))
        return SimpleNamespace(stdout=json.dumps({"loggedIn": True, "email": "me@work.example"}))
    monkeypatch.setattr(subprocess, "run", run)
    assert claude_accounts.add("  My Work ") == "my-work"
    assert claude_accounts.listed() == [{"id": "my-work", "name": "My Work", "folder": "~/.dagster-designer/claude-accounts/my-work", "email": "me@work.example", "signed_in": True}]
    env = asked[0][1]
    assert env["CLAUDE_CONFIG_DIR"] == str(place / "my-work") and not {"ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"} & set(env)
    with pytest.raises(ValueError, match="already an account"):
        claude_accounts.add("my work")
    started = []
    monkeypatch.setattr(claude_code_planner, "start_sign_in", lambda env=None: started.append(env))
    claude_accounts.sign_in("my-work")
    assert started[0]["CLAUDE_CONFIG_DIR"] == str(place / "my-work")
    claude_accounts.remove("my-work")
    assert asked[-1][0] == ["auth", "logout"] and not (place / "my-work").exists()


@pytest.mark.parametrize("account", ["..", "../other", "someone", "", "A b"])
def test_only_folders_made_here(place, account):
    (place / "someone").mkdir(parents=True)  # not made by Designer
    (place / "someone" / "keep.txt").write_text("x", encoding="utf-8")
    with pytest.raises(ValueError):
        claude_accounts.remove(account)
    assert (place / "someone" / "keep.txt").exists() and claude_accounts.listed() == []


def test_a_name_is_needed():
    with pytest.raises(ValueError, match="Give the account a name"):
        claude_accounts.add("  ")
