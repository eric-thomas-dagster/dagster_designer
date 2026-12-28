"""Adding Designer to the AI coding apps on this computer. The apps themselves are stood in for."""
import json
from types import SimpleNamespace

import pytest

from app.services import ai_apps

HERE, OTHER = "http://127.0.0.1:8100/api/v1/mcp", "http://127.0.0.1:9000/api/v1/mcp"


@pytest.fixture
def apps(monkeypatch, tmp_path):
    for variable in ("CLAUDE_CONFIG_DIR", "CODEX_HOME", "VIBE_HOME"):
        monkeypatch.setenv(variable, str(tmp_path))
    calls = []

    def run(program, args):
        calls.append(args)
        file = tmp_path / (".claude.json" if program == "claude" else "config.toml")
        if args[1] == "remove":
            file.unlink()
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        at = next(a for a in args if a.startswith("http://"))
        file.write_text(json.dumps({"mcpServers": {ai_apps.NAME: {"type": "http", "url": at}}}) if program == "claude"
                        else f'[mcp_servers.{ai_apps.NAME}]\nurl = "{at}"\n' if program == "codex"
                        else f'[[mcp_servers]]\nname = "{ai_apps.NAME}"\ntransport = "http"\nurl = "{at}"\n', encoding="utf-8")
        return SimpleNamespace(returncode=0, stdout="", stderr="")
    monkeypatch.setattr(ai_apps, "find", lambda app: app)
    monkeypatch.setattr(ai_apps, "_run", run)
    return calls


def _state(app):
    return next(a for a in ai_apps.listed(HERE) if a["id"] == app)


@pytest.mark.parametrize("app", ["claude", "codex", "vibe"])
def test_connect_move_and_disconnect(apps, app):
    assert not _state(app)["connected"]
    ai_apps.change(app, OTHER, True)
    assert _state(app)["elsewhere"] and not _state(app)["connected"]
    ai_apps.change(app, HERE, True)  # the old address goes first
    assert _state(app)["connected"] and [c[1] for c in apps] == ["add", "remove", "add"]
    ai_apps.change(app, HERE, False)
    assert not _state(app)["connected"] and not _state(app)["elsewhere"]
    ai_apps.change(app, HERE, False)  # nothing to take out
    assert len(apps) == 4


def test_what_went_wrong_is_said(apps, monkeypatch):
    monkeypatch.setattr(ai_apps, "_run", lambda p, a: SimpleNamespace(returncode=1, stdout="", stderr="unknown option --url"))
    with pytest.raises(ValueError, match="unknown option"):
        ai_apps.change("codex", HERE, True)
    monkeypatch.setattr(ai_apps, "_run", lambda p, a: SimpleNamespace(returncode=0, stdout="", stderr=""))
    with pytest.raises(ValueError, match="didn't save it"):
        ai_apps.change("codex", HERE, True)
    monkeypatch.setattr(ai_apps, "find", lambda app: None)
    with pytest.raises(ValueError, match="wasn't found"):
        ai_apps.change("vibe", HERE, True)


def test_settings_that_cannot_be_read_count_as_not_connected(apps, tmp_path):
    (tmp_path / "config.toml").write_text("not = [toml", encoding="utf-8")
    assert not _state("codex")["connected"] and not _state("vibe")["connected"]
