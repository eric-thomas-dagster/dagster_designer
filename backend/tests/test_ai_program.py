"""Codex, Mistral Vibe and OpenCode in Claude Code's place: one saved choice, and answers in the shape Claude Code gives."""

import asyncio
import json
import os
import sys

import pytest

from app.services import ai_apps, ai_program, claude_code_llm, claude_code_planner, dagster_ai_service
from app.services.genie_service import GenieError


@pytest.fixture(autouse=True)
def nothing_chosen(monkeypatch):
    for key in (ai_program.CHOICE, claude_code_planner.ENV_FLAG, "OPENAI_API_KEY", "CODEX_API_KEY", "MISTRAL_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(ai_program, "_SIGNED_IN", {})
    monkeypatch.setattr(ai_program, "_ONLY_FREE", set())


def _program(monkeypatch, tmp_path, body: str):
    """A stand-in for the program, run for real: `body` gets what it was asked as `asked`."""
    file = tmp_path / "program.py"
    file.write_text(f"import json, sys, os\nasked = sys.stdin.buffer.read().decode('utf-8')\nsay = lambda e: print(json.dumps(e))\n{body}\n", encoding="utf-8")
    monkeypatch.setattr(ai_program, "command", lambda program: [sys.executable, str(file)])


CODEX_SAYS = "say({'type': 'item.completed', 'item': {'type': 'agent_message', 'text': %s}}); say({'type': 'turn.completed', 'usage': {'input_tokens': 10, 'cached_input_tokens': 4, 'output_tokens': 2}})"


def test_only_one_is_chosen(monkeypatch):
    assert ai_program.chosen() is None
    for program in ("claude", "codex", "vibe", "opencode", "agy", "pi", None):
        for key, value in ai_program.settings_for(program).items():
            monkeypatch.setenv(key, value)
        assert ai_program.chosen() == program
        assert claude_code_planner.enabled() is (program == "claude")


def test_whoever_turned_claude_code_on_before_keeps_it(monkeypatch):
    monkeypatch.setenv(claude_code_planner.ENV_FLAG, "1")
    assert ai_program.chosen() == "claude" and ai_program.name() == "Claude Code"


@pytest.mark.parametrize("signed_in, expected", [(True, True), (None, True), (False, False)])
def test_it_goes_before_a_key_unless_signed_out(monkeypatch, signed_in, expected):
    monkeypatch.setenv(ai_program.CHOICE, "codex")
    monkeypatch.setattr(ai_apps, "find", lambda app: "/bin/codex")
    monkeypatch.setattr(ai_program, "signed_in", lambda program: signed_in)
    assert ai_program.available() is True and ai_program.preferred() is expected


def test_codex_answers_in_claude_codes_shape(monkeypatch, tmp_path):
    monkeypatch.setenv(ai_program.CHOICE, "codex")
    monkeypatch.setenv("OPENAI_API_KEY", "made-up")
    _program(monkeypatch, tmp_path, CODEX_SAYS % "json.dumps([asked, 'OPENAI_API_KEY' in os.environ, os.listdir('.')])")
    said = json.loads(asyncio.run(claude_code_llm.complete("Be brief ✓", [{"role": "user", "content": "Why?"}])))
    assert said == ["Be brief ✓\n\n---\n\nWhy?", False, []]
    data = asyncio.run(ai_program.answer("codex", "Why?"))
    assert data["usage"] == {"input_tokens": 6, "cache_read_input_tokens": 4, "output_tokens": 2}


def test_vibe_answers_and_a_discarded_message_is_left_out(monkeypatch, tmp_path):
    _program(monkeypatch, tmp_path, """
for text, outcome in (('Because.', None), ('Not this', {'type': 'discarded'})):
    say({'type': 'message', 'role': 'assistant', 'content': [{'type': 'text', 'text': text}], 'outcome': outcome})
folder = sys.argv[sys.argv.index('--output-dir') + 1]
open(os.path.join(folder, 'export.json'), 'w').write(json.dumps({'outcome': 'finished', 'usage': {'input_tokens': 3, 'output_tokens': 1}}))
assert sys.argv[sys.argv.index('--enabled-tools') + 1] == 'nothing_at_all' and os.environ['VIBE_MCP_SERVERS'] == '[]'""")
    data = asyncio.run(ai_program.answer("vibe", "Why?"))
    assert data["result"] == "Because." and data["usage"]["input_tokens"] == 3


def test_vibe_gets_designers_instructions_and_a_level_its_model_knows(monkeypatch, tmp_path):
    _program(monkeypatch, tmp_path, """
if '--thinking' in sys.argv:
    assert sys.argv[sys.argv.index('--thinking') + 1] == 'low'
    sys.stderr.write('API error: reasoning_effort low is not supported for this model'); sys.exit(1)
told = open(sys.argv[sys.argv.index('--system-prompt-file') + 1], encoding='utf-8').read()
say({'type': 'message', 'role': 'assistant', 'content': [{'type': 'text', 'text': json.dumps([asked, told])}]})""")
    asked, told = json.loads(asyncio.run(ai_program.answer("vibe", "Why?", system="Be brief ✓"))["result"])
    assert asked == "Why?" and told.endswith("Be brief ✓") and "are switched off" in told


def test_what_vibe_tried_itself_becomes_a_call_of_designers_tool(monkeypatch, tmp_path):
    monkeypatch.setenv(ai_program.CHOICE, "vibe")
    _program(monkeypatch, tmp_path, """
assert sys.argv[sys.argv.index('--max-turns') + 1] == '1'
say({'type': 'message', 'role': 'assistant', 'content': [{'type': 'text', 'text': 'I will write it.'}]})
for tool, given in (('file_system.write_file', {'filePath': 'a.txt', 'content': 'hi'}), ('bash', {'command': 'ls'}), ('file_system.edit', {'filePath': 'b', 'oldString': 'x', 'newString': 'y'})):
    say({'type': 'effect', 'detail': {'toolName': tool, 'input': given}, 'state': {'status': 'failed'}})
folder = sys.argv[sys.argv.index('--output-dir') + 1]
open(os.path.join(folder, 'export.json'), 'w').write(json.dumps({'outcome': 'turn_limit', 'usage': {}})); sys.exit(3)""")
    tools = [{"name": name, "input_schema": {}} for name in ("write_file", "edit_file")]
    out = asyncio.run(claude_code_llm.messages_response({"messages": [{"role": "user", "content": "go"}], "tools": tools}))
    assert [(b["name"], b["input"]) for b in out["content"]] == [("write_file", {"path": "a.txt", "content": "hi"}), ("edit_file", {"path": "b", "old": "x", "new": "y"})]


def test_opencode_gets_an_agent_without_tools_and_no_free_models(monkeypatch, tmp_path):
    monkeypatch.setenv("OPENAI_API_KEY", "made-up")
    monkeypatch.setenv("OPENCODE_CONFIG_CONTENT", '{"permissions": []}')
    _program(monkeypatch, tmp_path, """
assert '--standalone' in sys.argv and '--auto' not in sys.argv
agent = json.loads(os.environ['OPENCODE_CONFIG_CONTENT'])['agents'][sys.argv[sys.argv.index('--agent') + 1]]
part = lambda kind, **more: say({'type': kind, 'part': more})
used = {'input': 5, 'output': 1, 'reasoning': 2, 'cache': {'read': 3}}
part('step_start'); part('text', text='Let me look.'); part('step_finish', tokens=used); part('step_start')
part('text', text=json.dumps([asked, agent['system'], agent['permissions'], os.environ['OPENCODE_DISABLE_FREE_MODELS'], 'OPENAI_API_KEY' in os.environ])); part('step_finish', tokens=used)""")
    data = asyncio.run(ai_program.answer("opencode", "Why?", system="Be brief ✓"))
    assert json.loads(data["result"]) == ["Why?", "Be brief ✓", [{"action": "*", "resource": "*", "effect": "deny"}], "1", False]
    assert data["usage"] == {"input_tokens": 10, "cache_read_input_tokens": 6, "output_tokens": 6}


@pytest.mark.parametrize("lists, expected", [("google/gemini-4", True), ("", False)])
def test_opencode_is_ready_when_it_has_a_model(monkeypatch, tmp_path, lists, expected):
    _program(monkeypatch, tmp_path, f"assert '--standalone' in sys.argv; print({lists!r})")
    assert ai_program.signed_in("opencode") is expected


@pytest.mark.parametrize("accounts, only_free", [([{"id": "opencode"}], True), ([], False)])
def test_opencode_with_only_free_models_says_so(monkeypatch, tmp_path, accounts, only_free):
    _program(monkeypatch, tmp_path, f"print({json.dumps(accounts)!r} if 'auth' in sys.argv else '')")
    monkeypatch.setattr(ai_apps, "find", lambda app: "/bin/x" if app == "opencode" else None)
    state = next(p for p in ai_program.status() if p["id"] == "opencode")
    assert state["signed_in"] is False and state["only_free"] is only_free
    assert ("only with its free models" in ai_program.cannot_work("opencode")) is only_free
    _program(monkeypatch, tmp_path, "print('google/gemini-4')")  # a provider was connected
    assert ai_program.signed_in("opencode", refresh=True) is True and not ai_program.only_free("opencode") and ai_program.cannot_work("opencode") is None


@pytest.mark.parametrize("problem", ["No model is available for session x", '{"error": {"code": 400, "message": "API key not valid. Please pass a valid API key."}}'])
def test_opencode_without_a_working_sign_in_says_so(monkeypatch, tmp_path, problem):
    _program(monkeypatch, tmp_path, f"say({{'type': 'error', 'error': {{'message': {problem!r}}}}}); sys.exit(1)")
    with pytest.raises(GenieError, match="OpenCode isn't signed in"):
        asyncio.run(ai_program.answer("opencode", "Why?"))


def test_pi_answers_without_any_tools_or_keys_of_designer(monkeypatch, tmp_path):
    for key in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"):
        monkeypatch.setenv(key, "made-up")
    _program(monkeypatch, tmp_path, """
end = lambda **m: say({'type': 'message_end', 'message': {'role': 'assistant', **m}})
say({'type': 'message_end', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': asked}]}})
end(content=[], stopReason='error', errorMessage='busy')  # it tries again by itself
system = open(sys.argv[sys.argv.index('--system-prompt') + 1], encoding='utf-8').read()
keys = [k for k in os.environ if k.startswith(('OPENAI_', 'ANTHROPIC_')) and k.endswith(('_KEY', '_TOKEN'))]
end(content=[{'type': 'thinking', 'thinking': 'hm'}, {'type': 'text', 'text': json.dumps([asked, system, keys, sys.argv])}], stopReason='stop', usage={'input': 6, 'output': 2, 'cacheRead': 4})
say({'type': 'agent_settled'})""")
    data = asyncio.run(ai_program.answer("pi", "Why?", system="Be brief ✓"))
    asked, system, keys, argv = json.loads(data["result"])
    assert (asked, system, keys) == ("Why?", "Be brief ✓", []) and data["usage"] == {"input_tokens": 6, "cache_read_input_tokens": 4, "output_tokens": 2}
    assert {"--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-approve", "--no-session"} <= set(argv) and argv[argv.index("--thinking") + 1] == "low"


@pytest.mark.parametrize("lists, expected", [("provider  model\ngoogle  gemini-4", True), ("No models available. Use /login", False)])
def test_pi_is_ready_when_it_has_a_model(monkeypatch, tmp_path, lists, expected):
    _program(monkeypatch, tmp_path, f"print({lists!r})")
    assert ai_program.signed_in("pi") is expected


@pytest.mark.parametrize("body", [
    "print('No API key found for the selected model.\\n\\nUse /login. See:\\n' + '/a/long/path/to/the/docs.md\\n' * 20, file=sys.stderr); sys.exit(1)",
    """say({'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': 'error', 'errorMessage': json.dumps({'error': {'message': json.dumps({'error': {'message': 'API key not valid.'}})}})}}); say({'type': 'agent_settled'})""",
])
def test_pi_without_a_working_sign_in_says_so(monkeypatch, tmp_path, body):
    _program(monkeypatch, tmp_path, body)
    with pytest.raises(GenieError, match="Pi isn't signed in"):
        asyncio.run(ai_program.answer("pi", "Why?"))


def test_a_tool_call_is_read_from_the_reply_and_asked_for_again(monkeypatch, tmp_path):
    monkeypatch.setenv(ai_program.CHOICE, "codex")
    right = {"calls": [{"tool": "look", "input": {"x": 1}}], "reply": ""}
    _program(monkeypatch, tmp_path, CODEX_SAYS % f"'Here: ```json\\n' + json.dumps({right!r}) + '```' if 'lacks `reply`' in asked else json.dumps({{'calls': []}})")
    out = asyncio.run(claude_code_llm.messages_response({"messages": [{"role": "user", "content": "go"}], "tools": [{"name": "look", "input_schema": {}}]}))
    assert [(b["name"], b["input"]) for b in out["content"]] == [("look", {"x": 1})]


def test_what_went_wrong_is_said_plainly(monkeypatch, tmp_path):
    problem = json.dumps({"error": {"message": "You've hit your usage limit."}})
    _program(monkeypatch, tmp_path, f"say({{'type': 'turn.failed', 'error': {{'message': {problem!r}}}}}); sys.exit(1)")
    with pytest.raises(GenieError, match="Codex couldn't answer: You've hit your usage limit."):
        asyncio.run(ai_program.answer("codex", "Why?"))
    _program(monkeypatch, tmp_path, "sys.stderr.write('Error: Missing MISTRAL_API_KEY environment variable'); sys.exit(1)")
    with pytest.raises(GenieError, match="Mistral Vibe isn't signed in"):
        asyncio.run(ai_program.answer("vibe", "Why?"))
    assert ai_program.signed_in("vibe") is False  # so a key answers next time


def test_a_slow_program_is_stopped(monkeypatch, tmp_path):
    _program(monkeypatch, tmp_path, "import time; time.sleep(30)")
    with pytest.raises(GenieError, match="took too long"):
        asyncio.run(ai_program.answer("codex", "Why?", timeout=0.5))


@pytest.mark.parametrize("value, wrong", [
    ({"a": "x", "n": None}, None), ({"a": "z"}, "must be one of"), ({}, "lacks `a`"), ({"a": "x", "n": True}, "must be integer or null"), ({"a": "x", "l": ["b", 1]}, "must be string")])
def test_a_reply_is_checked(value, wrong):
    schema = {"type": "object", "required": ["a"], "properties": {"a": {"type": "string", "enum": ["x", "y"]}, "n": {"type": ["integer", "null"]}, "l": {"type": "array", "items": {"type": "string"}}}}
    said = ai_program.mismatch(value, schema)
    assert said is None if wrong is None else wrong in said


def test_the_chat_goes_to_the_chosen_program(monkeypatch):
    monkeypatch.setenv(ai_program.CHOICE, "vibe")
    monkeypatch.setattr(ai_apps, "find", lambda app: "/bin/vibe")
    asked = []

    async def run(prompt, **k):
        asked.append(prompt)
        return {"result": "An asset is a table."}
    monkeypatch.setattr(claude_code_llm, "_run", run)

    async def chat():
        return [json.loads(line) async for line in dagster_ai_service.stream_cli_chat("What is it?", [{"role": "user", "content": "An asset"}])]
    assert asyncio.run(chat())[0]["message"]["content"][0]["text"] == "An asset is a table."
    assert "An asset" in asked[0] and "What is it?" in asked[0]


def test_choosing_is_saved_and_shown(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from app.api import genie
    from app.main import app

    monkeypatch.setattr(genie, "_ENV_PATH", tmp_path / ".env")
    monkeypatch.setattr(ai_apps, "find", lambda app: None)
    monkeypatch.setattr(claude_code_planner, "find_claude_cli", lambda: None)
    for key in ai_program.settings_for(None):
        monkeypatch.setenv(key, "")  # put back after the test
    client = TestClient(app)
    on = client.post("/api/v1/ai/program", json={"program": "codex"}).json()
    assert [(p["id"], p["on"]) for p in on["other_programs"]] == [("codex", True), ("vibe", False), ("opencode", False), ("agy", False), ("pi", False)] and on["claude_code_enabled"] is False
    assert "DESIGNER_AI_PROGRAM='codex'" in (tmp_path / ".env").read_text(encoding="utf-8")
    monkeypatch.setattr(ai_apps, "find", lambda app: "/bin/codex")
    monkeypatch.setattr(ai_program, "signed_in", lambda program, refresh=False: True)
    assert client.get("/api/v1/ai/dagster-expert/status").json()["other_program"] == "Codex"
    then = client.post("/api/v1/ai/claude-code", json={"enabled": True}).json()
    assert then["claude_code_enabled"] is True and not any(p["on"] for p in then["other_programs"])
    assert client.post("/api/v1/ai/program", json={"program": "other"}).status_code == 422
    assert os.environ[ai_program.CHOICE] == "claude"
