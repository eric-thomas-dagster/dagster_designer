"""Adding Designer to the AI coding apps on this computer. The apps themselves are stood in for."""
import json
from types import SimpleNamespace

import pytest

from app.services import ai_apps

HERE, OTHER = "http://127.0.0.1:8100/api/v1/mcp", "http://127.0.0.1:9000/api/v1/mcp"


@pytest.fixture
def apps(monkeypatch, tmp_path):
    monkeypatch.setattr(ai_apps.Path, "home", lambda: tmp_path)
    for variable in ("CLAUDE_CONFIG_DIR", "CODEX_HOME", "VIBE_HOME", "PI_CODING_AGENT_DIR", "OPENCODE_CONFIG_DIR", "APPDATA", "XDG_CONFIG_HOME", "HERMES_HOME", "LOCALAPPDATA"):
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


def test_hermes_gets_answers_and_never_keeps_a_server_it_cannot_reach(monkeypatch, tmp_path):
    """Stood in for by its own rules: a server that needs no sign-in is only saved when every question is answered."""
    import yaml
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    file, reached, calls = tmp_path / "config.yaml", [True], []
    file.write_text("model: some-model\n", encoding="utf-8")

    def run(program, args, answers=""):
        calls.append((args[1], answers))
        settings = yaml.safe_load(file.read_text(encoding="utf-8"))
        servers = settings.setdefault("mcp_servers", {})
        if args[1] == "remove":
            servers.pop(args[2])
        elif answers == "n\ny\n" and args[2] not in servers:
            servers[args[2]] = {"url": args[4], "enabled": reached[0]}
        file.write_text(yaml.safe_dump(settings), encoding="utf-8")
        return SimpleNamespace(returncode=0, stdout="" if reached[0] else "  \x1b[31m✗ Failed to connect: refused; Cancelled via cancel scope\x1b[0m", stderr="")
    monkeypatch.setattr(ai_apps, "find", lambda app: app)
    monkeypatch.setattr(ai_apps, "_run", run)
    ai_apps.change("hermes", OTHER, True)
    assert _state("hermes")["elsewhere"]
    ai_apps.change("hermes", HERE, True)
    assert _state("hermes")["connected"]
    ai_apps.change("hermes", HERE, False)
    reached[0] = False
    with pytest.raises(ValueError, match="couldn't reach it: refused\\.$"):
        ai_apps.change("hermes", HERE, True)
    assert yaml.safe_load(file.read_text(encoding="utf-8")) == {"model": "some-model", "mcp_servers": {}}
    assert [c for c, _ in calls] == ["add", "remove", "add", "remove", "add", "remove"]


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


@pytest.mark.parametrize("app, file, key", [("vscode", ai_apps._vscode_file, "servers"), ("cursor", ai_apps._cursor_file, "mcpServers")])
@pytest.mark.parametrize("before", [None, "", "{}", '{"other": 1}', '{ // {"%s": {}}\n "%s": {}, }', '{\r\n "a": [{}], "%s": { "mine": {"url": "http://x//y"}, }, /* , */ }'])
def test_apps_changed_in_their_settings_file(apps, app, file, key, before):
    if before is not None:
        file().parent.mkdir(parents=True, exist_ok=True)
        file().write_bytes(before.replace("%s", key).encode())
    old = ai_apps._relaxed(before.replace("%s", key)) if before else {}
    for at in (OTHER, HERE):
        ai_apps.change(app, at, True)
    assert _state(app)["connected"] and not apps  # without running anything
    now = ai_apps._relaxed(file().read_text(encoding="utf-8"))
    server = now[key].pop(ai_apps.NAME)
    assert server["url"] == HERE and now == {key: {}, **old}
    ai_apps.change(app, HERE, False)
    assert ai_apps._relaxed(file().read_text(encoding="utf-8")) == {key: {}, **old}
    assert "//" not in (before or "") or before.split("//")[1][:8].replace("%s", key) in file().read_text(encoding="utf-8")


def test_settings_that_are_not_understood_are_left_alone(apps):
    file = ai_apps._cursor_file()
    file.parent.mkdir(parents=True)
    file.write_text('{"mcpServers": {', encoding="utf-8")
    with pytest.raises(ValueError, match="couldn't read"):
        ai_apps.change("cursor", HERE, True)
    assert file.read_text(encoding="utf-8") == '{"mcpServers": {'


def test_the_most_used_apps_come_first(apps):
    assert [a["id"] for a in ai_apps.listed(HERE)] == ["vscode", "claude", "codex", "cursor", "hermes", "opencode", "agy", "vibe", "pi"]
