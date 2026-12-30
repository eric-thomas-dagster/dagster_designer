"""Adding Designer to the AI coding apps on this computer. The apps themselves are stood in for."""
import json
from types import SimpleNamespace

import pytest

from app.services import ai_apps

HERE, OTHER = "http://127.0.0.1:8100/api/v1/mcp", "http://127.0.0.1:9000/api/v1/mcp"


@pytest.fixture
def apps(monkeypatch, tmp_path):
    monkeypatch.setattr(ai_apps.Path, "home", lambda: tmp_path)
    for variable in ("CLAUDE_CONFIG_DIR", "CODEX_HOME", "VIBE_HOME", "PI_CODING_AGENT_DIR", "OPENCODE_CONFIG_DIR"):
        monkeypatch.setenv(variable, str(tmp_path))
    calls = []

    def run(program, args):
        calls.append(args)
        file = tmp_path / {"claude": ".claude.json", "pi": "mcp.json", "opencode": "opencode.json", "agy": ".gemini/config/mcp_config.json"}.get(program, "config.toml")
        file.parent.mkdir(parents=True, exist_ok=True)
        if args[1] == "remove":
            file.unlink()
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        at = next(a for a in args if a.startswith("http://"))
        file.write_text(json.dumps({"mcpServers": {ai_apps.NAME: {"type": "http", "url": at}}}) if program in ("claude", "pi")
                        else json.dumps({"mcpServers": {ai_apps.NAME: {"disabled": False, "serverUrl": at}}}) if program == "agy"
                        else json.dumps({"mcp": {"servers": {ai_apps.NAME: {"type": "remote", "url": at}}}}) if program == "opencode"
                        else f'[mcp_servers.{ai_apps.NAME}]\nurl = "{at}"\n' if program == "codex"
                        else f'[[mcp_servers]]\nname = "{ai_apps.NAME}"\ntransport = "http"\nurl = "{at}"\n', encoding="utf-8")
        return SimpleNamespace(returncode=0, stdout="", stderr="")
    monkeypatch.setattr(ai_apps, "find", lambda app: app)
    monkeypatch.setattr(ai_apps, "_run", run)
    return calls


def _state(app):
    return next(a for a in ai_apps.listed(HERE) if a["id"] == app)


@pytest.mark.parametrize("app", ["claude", "codex", "vibe", "agy", "pi"])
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


def test_opencode_moves_and_disconnects_without_a_command_for_it(apps):
    ai_apps.change("opencode", OTHER, True)
    assert _state("opencode")["elsewhere"]
    ai_apps.change("opencode", HERE, True)
    assert _state("opencode")["connected"]
    ai_apps.change("opencode", HERE, False)
    assert not _state("opencode")["connected"] and [c[1] for c in apps] == ["add", "add"]


ENTRY = '"dagster-designer": { "type": "remote", "url": "http://x/mcp", "headers": { "a": "}" } }'


@pytest.mark.parametrize("before, after", [
    ('{ // mine, "dagster-designer"\r\n "mcp": {"servers": {"a": {"url": "http://a//b"}, %s,}, }, }', '{ // mine, "dagster-designer"\r\n "mcp": {"servers": {"a": {"url": "http://a//b"},}, }, }'),
    ('{"mcp": {"servers": {%s, "z": {}}}}', '{"mcp": {"servers": { "z": {}}}}'),
    ('{"mcp": {"servers": {%s}}, "x": 1}', '{"mcp": {"servers": {}}, "x": 1}'),
    ('{"mcp": {%s}}', '{"mcp": {}}'),
])
def test_only_designers_entry_leaves_opencodes_settings(apps, tmp_path, before, after):
    file = tmp_path / "opencode.jsonc"
    file.write_bytes((before % ENTRY).encode())
    assert ai_apps._opencode_url() == "http://x/mcp"
    ai_apps.change("opencode", HERE, False)
    assert file.read_bytes().decode() == after


def test_opencodes_settings_stay_when_the_entry_cannot_be_cut_out(apps, tmp_path):
    file = tmp_path / "opencode.json"
    text = '{"mcp": {"servers": {"dagster-designer": {"url": "u", "a": {"b": {"c": {}}}}}}}'
    file.write_text(text, encoding="utf-8")
    with pytest.raises(ValueError, match="yourself"):
        ai_apps.change("opencode", HERE, False)
    assert file.read_text(encoding="utf-8") == text
