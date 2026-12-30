"""Antigravity as Designer's own AI: one conversation per piece of work, with Designer's tools and none of its own."""

import asyncio
import json
import sys
from pathlib import Path

import pytest

from app.api import projects
from app.services import agy_session, ai_program, claude_code_llm, claude_code_planner, program_planner, program_worker
from app.services.genie_service import GenieError

# A stand-in run for real. It reads the agent file Designer wrote, and calls the tools over HTTP like agy does.
AGY = '''
import json, pathlib, sys, urllib.request, urllib.error
kept = pathlib.Path(sys.argv[1]); args = sys.argv[2:]
text = pathlib.Path(".agents/agents/dagster-designer.md").read_text(encoding="utf-8")
head, body = text.split("---\\n", 2)[1:]
about = {k: json.loads(v) for k, v in (line.split(": ", 1) for line in head.splitlines())}
asked = json.loads(sys.stdin.buffer.readline())["message"]["content"]
server = (about.get("mcpServers") or [None])[0]
with kept.open("a", encoding="utf-8") as f: f.write(json.dumps({"args": args, "about": about, "body": body, "asked": asked}) + "\\n")
def post(method, params, key=None):
    ask = urllib.request.Request(server["serverUrl"], json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                                 {"Content-Type": "application/json", "Authorization": key or server["headers"]["Authorization"]})
    return json.loads(urllib.request.urlopen(ask).read())["result"]
def call(tool, **a): return post("tools/call", {"name": tool, "arguments": a})["content"][0]["text"]
def say(event): print(json.dumps(event), flush=True)
def used(n): say({"event": "step_update", "step_update": {"usage": {"input_tokens": n, "output_tokens": 1, "thinking_tokens": 2, "cache_read_tokens": 3}}})
def end(text, status="SUCCESS", **more): say({"event": "result", "result": {"status": status, "response": text, **more}})
say({"event": "init"})
'''
LOOK = {"name": "look", "description": "Look.", "input_schema": {"type": "object", "properties": {"x": {"type": "integer"}}}}


@pytest.fixture
def agy(monkeypatch, tmp_path):
    """agy(body) puts the stand-in in place; agy.runs() is what each start of it got."""
    monkeypatch.setenv(ai_program.CHOICE, "agy")
    monkeypatch.delenv(claude_code_planner.ENV_FLAG, raising=False)
    monkeypatch.setattr(ai_program, "_SIGNED_IN", {})
    kept = tmp_path / "runs.jsonl"

    def put(body: str):
        file = tmp_path / "agy.py"
        file.write_text(AGY + body, encoding="utf-8")
        monkeypatch.setattr(ai_program, "command", lambda program: [sys.executable, str(file), str(kept)])

    put.runs = lambda: [json.loads(line) for line in kept.read_text(encoding="utf-8").splitlines()]
    return put


def _asked(messages, talk, tools=(LOOK,)):
    return claude_code_llm.messages_response({"system": "SYS", "messages": messages, "tools": list(tools), "talk": talk}, timeout=20)


def test_a_question_gets_an_agent_without_any_tools(agy):
    agy("used(7); end('Because.')")
    said = asyncio.run(claude_code_llm.complete("Be brief ✓", [{"role": "user", "content": "Why?"}]))
    run = agy.runs()[0]
    assert said == "Because." and run["asked"] == "Be brief ✓\n\n---\n\nWhy?"
    assert run["about"]["tools"] == [] and run["about"]["excludeDefaultComponents"] is True
    assert run["about"]["inheritMcp"] is False and run["about"]["inheritCustomizations"] is False and "mcpServers" not in run["about"]
    allowed = json.loads(run["args"][run["args"].index("--settings") + 1])["permissions"]
    assert allowed["allow"] == [] and {"command(*)", "write_file(*)", "read_file(*)"} <= set(allowed["deny"])
    assert not any("skip-permissions" in a for a in run["args"])


def test_a_long_question_goes_in_whole(agy):
    agy("end('ok')")
    asyncio.run(claude_code_llm.complete("SYS", [{"role": "user", "content": "é" * 100_000 + "\n# a comment\nTHE END"}]))
    run = agy.runs()[0]
    assert len(run["asked"]) < 200 and run["body"].rstrip().endswith("\\# a comment\nTHE END") and "é" * 100_000 in run["body"]


def test_one_conversation_does_the_whole_loop(agy):
    agy("used(5); a = call('look', x=1); used(6); b = call('look', x=2); end(a + b)")

    async def work():
        talk, messages, seen = {}, [{"role": "user", "content": "go"}], []
        for _ in range(3):
            said = await _asked(messages, talk)
            seen.append(said)
            calls = [b for b in said["content"] if b["type"] == "tool_use"]
            if not calls:
                break
            assert talk["session"].proc.returncode is None
            messages += [{"role": "assistant", "content": said["content"]},
                         {"role": "user", "content": [{"type": "tool_result", "tool_use_id": c["id"], "content": f"saw {c['input']['x']}. "} for c in calls]}]
        return seen, talk

    seen, talk = asyncio.run(work())
    assert [s["stop_reason"] for s in seen] == ["tool_use", "tool_use", "end_turn"] and seen[2]["content"][0]["text"] == "saw 1. saw 2."
    assert len(agy.runs()) == 1 and talk == {}
    assert seen[0]["usage"] == {"input_tokens": 5, "cache_read_input_tokens": 3, "output_tokens": 3} and seen[1]["usage"]["input_tokens"] == 6 and seen[2]["usage"] == {}


def test_a_long_answer_comes_in_parts_and_none_is_lost(agy):
    agy('''
import re
whole, part = "", call("look")
while True:
    assert len(part.encode()) < 9000
    found = re.search(r"\\n\\(this answer goes on: call rest_of_answer with number (\\d+)\\)$", part)
    whole += part[:found.start()] if found else part
    if not found: break
    part = call("rest_of_answer", number=int(found[1]))
end(whole)''')
    long = "".join(f"line {i} é\n" for i in range(3000))

    async def work():
        talk = {}
        said = await _asked([{"role": "user", "content": "go"}], talk)
        return await _asked([{"role": "user", "content": [{"type": "tool_result", "tool_use_id": said["content"][0]["id"], "content": long}]}], talk)

    assert asyncio.run(work())["content"][0]["text"] == long.strip()


def test_other_programs_cannot_use_the_tools(agy):
    agy('''
try: post("tools/list", {}, key="Bearer guess"); end("let in")
except urllib.error.HTTPError as e: end(str(e.code))''')
    assert asyncio.run(_asked([{"role": "user", "content": "go"}], None))["content"][0]["text"] == "401"


def test_a_tool_that_is_no_longer_offered_is_refused(agy):
    agy("call('look'); end(call('look'))")
    finish = {**LOOK, "name": "finish"}

    async def work():
        talk = {}
        said = await _asked([{"role": "user", "content": "go"}], talk)
        return await _asked([{"role": "user", "content": [{"type": "tool_result", "tool_use_id": said["content"][0]["id"], "content": "x"}]}], talk, [finish])

    assert asyncio.run(work())["content"][0]["text"] == "That can't be used now. Use finish."


def test_a_loop_that_stops_halfway_leaves_nothing_running(agy):
    agy("call('look'); end('never')")

    async def work():
        talk = {}
        await _asked([{"role": "user", "content": "go"}], talk)
        session = talk["session"]
        folder = session.folder.name
        await claude_code_llm.done(talk)
        return session.proc.returncode, folder, talk

    code, folder, talk = asyncio.run(work())
    assert code is not None and not Path(folder).exists() and talk == {}


def test_slow_is_said_and_the_same_conversation_can_go_on(agy):
    agy("import time; time.sleep(1.5); call('look'); end('x')")

    async def work():
        talk, asked = {}, {"system": "", "messages": [{"role": "user", "content": "go"}], "tools": [LOOK]}
        with pytest.raises(ai_program.TooSlow):
            await claude_code_llm.messages_response({**asked, "talk": talk}, timeout=1)
        said = await claude_code_llm.messages_response({**asked, "talk": talk}, timeout=20)
        await claude_code_llm.done(talk)
        return said

    assert asyncio.run(work())["content"][0]["name"] == "look" and len(agy.runs()) == 1


@pytest.mark.parametrize("body, said", [
    ("print('Error: not signed in; run login', file=sys.stderr); sys.exit(1)", "isn't signed in"),
    ("end('', 'ERROR', error='quota used up')", "couldn't answer: quota used up"),
    ("sys.exit(3)", "couldn't answer: it stopped without an answer"),
])
def test_what_went_wrong_is_said_plainly(agy, body, said):
    agy(body)
    with pytest.raises(GenieError, match=said):
        asyncio.run(claude_code_llm.complete("", [{"role": "user", "content": "x"}]))
    assert (ai_program._SIGNED_IN.get("agy") or (0, None))[1] is (False if "signed in" in said else None)


def test_it_fixes_a_file_with_designers_tools(agy, tmp_path):
    agy("t = call('read_file', path='src/a.py'); call('edit_file', path='src/a.py', old='brokn', new='broken'); call('finish', summary='Put right.'); end('done')")
    (tmp_path / "p" / "src").mkdir(parents=True)
    (tmp_path / "p" / "src" / "a.py").write_text("brokn = 1\n", encoding="utf-8")

    async def work():
        return [json.loads(line) async for line in program_worker.stream("agy", "Fix it.", [program_worker.Folder("", tmp_path / "p", writable=True, only=("src",))])]

    lines = asyncio.run(work())
    assert (tmp_path / "p" / "src" / "a.py").read_text(encoding="utf-8") == "broken = 1\n"
    assert lines[-1]["event"] == "finished" and lines[-1]["returncode"] == 0 and len(agy.runs()) == 1


def test_it_makes_a_plan(agy, monkeypatch):
    agy("found = call('search_components', query='csv'); call('return_plan', **{'found': found}); end('done')")
    monkeypatch.setattr(ai_program, "mismatch", lambda *a: None)

    components = [{"id": "csv_file", "name": "CSV file", "description": "Reads a csv", "category": "ingestion"},
                  {"id": "send_email", "name": "Email", "description": "Sends an email", "category": "sink"}]

    async def work():
        return [e async for e in program_planner.events("agy", "Plan it.", components, None, timeout=30)]

    last = asyncio.run(work())[-1]
    assert last["type"] == "result" and "csv_file" in last["structured_output"]["found"] and len(agy.runs()) == 1


def test_the_dagster_plus_chat_may_look_things_up_one_by_one(agy):
    agy("got = [call('runs') for _ in range(6)]; end(f'{len(got)} looked up')")

    class Mcp:
        async def call_tool(self, name, args):
            return "a run"

    text, used = asyncio.run(projects._cc_mcp_tool_loop("SYS", "What failed?", [], Mcp(), [{"name": "runs", "description": "Runs."}], 4))
    assert text == "6 looked up" and used == ["runs"] * 6


def test_the_agent_file_keeps_comments_in_code_as_they_are():
    assert "\n\\# not a heading\n" in agy_session.agent_file([], "", "", "x\n# not a heading\ny")
