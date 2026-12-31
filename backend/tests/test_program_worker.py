"""Codex and Vibe change files only through Designer, only in the folders of the run, and what they did is checked."""

import asyncio
import json

import pytest

from app.api import ai_fix
from app.services import ai_fix_service, ai_program, claude_code_llm, program_worker
from app.services import migration_import_service as imports
from app.services.genie_service import GenieError
from app.services.program_worker import Files, Folder, Refused, Tool


@pytest.fixture
def project(tmp_path):
    root = tmp_path / "project"
    (root / "src" / "defs").mkdir(parents=True)
    (root / "src" / "defs" / "defs.yaml").write_text("type: a\nname: b ✓\n", encoding="utf-8")
    (root / "src" / ".env").write_text("KEY=SECRET", encoding="utf-8")
    (root / "data").mkdir()
    (root / "data" / "orders.csv").write_text("a\n1\n", encoding="utf-8")
    (tmp_path / "outside.txt").write_text("SECRET", encoding="utf-8")
    (tmp_path / "project2").mkdir()
    (tmp_path / "project2" / "x.txt").write_text("SECRET", encoding="utf-8")
    return root


@pytest.fixture
def replies(monkeypatch):
    left, asked = [], []

    async def respond(body, *, model, timeout):
        asked.append(json.loads(json.dumps(body)))
        said = left.pop(0) if len(left) > 1 else left[0]
        if isinstance(said, Exception):
            raise said
        return {"content": [{"type": "tool_use", "id": str(n), "name": name, "input": args} for n, (name, args) in enumerate(said)], "usage": {"input_tokens": 1}}
    monkeypatch.setattr(claude_code_llm, "messages_response", respond)
    return left, asked


def _go(folders, **kw):
    async def go():
        return [json.loads(line) async for line in program_worker.stream("codex", "Fix it", folders, **kw)]
    return asyncio.run(go())


def _check(*answers):
    left = list(answers)

    async def run(args):
        return left.pop(0)
    return Tool("check", run, "Checking the project"), left


@pytest.mark.parametrize("path", ["../outside.txt", "src/../../outside.txt", "../project2/x.txt", "src/.env", "src/defs/../.env", ".git/config", ".venv/a.py", "link.txt", "linked/x.txt", "ABSOLUTE", "C:/Windows/x.txt", "D:x.txt"])
def test_nothing_outside_the_run_is_read_changed_or_removed(project, path, request):
    if path.startswith("link"):
        request.getfixturevalue("links")
        (project / "link.txt").symlink_to(project.parent / "outside.txt")
        (project / "linked").symlink_to(project.parent / "project2", target_is_directory=True)
    path = str(project.parent / "outside.txt") if path == "ABSOLUTE" else path
    files = Files([Folder("", project, writable=True)])
    for act in (lambda: files.read_file(path), lambda: files.write_file(path, "x"), lambda: files.edit_file(path, "SECRET", "x"), lambda: files.delete_file(path)):
        with pytest.raises(Refused):
            act()
    assert (project.parent / "outside.txt").read_text(encoding="utf-8") == "SECRET" and (project / "src" / ".env").exists()
    assert "SECRET" not in files.find_text("secret") and ".env" not in files.list_files() and "outside" not in files.list_files()


def test_only_what_undo_covers_can_change(project):
    files = Files([Folder("", project, writable=True, only=tuple(ai_fix_service.TRACKED_ROOTS))])
    assert "1" in files.read_file("data/orders.csv")
    with pytest.raises(Refused, match="can't be changed"):
        files.write_file("data/orders.csv", "x")
    files.write_file("src/defs/new/defs.yaml", "type: c\n")
    assert "src/defs/new/defs.yaml" in files.list_files("src")
    with pytest.raises(Refused):
        Files([Folder("", project)]).write_file("src/defs/defs.yaml", "x")


def test_an_edit_keeps_the_line_endings_and_must_be_clear(project):
    file = project / "src" / "a.py"
    file.write_bytes(b"x = 1\r\ny = 1\r\n")
    files = Files([Folder("", project, writable=True)])
    with pytest.raises(Refused, match="2 times"):
        files.edit_file("src/a.py", "= 1", "= 2")
    files.edit_file("src/a.py", "x = 1\ny", "x = 3\ny")
    assert file.read_bytes() == b"x = 3\r\ny = 1\r\n"


def test_a_long_file_is_read_in_parts(project):
    (project / "src" / "long.py").write_text("".join(f"line {n}\n" for n in range(1, 5001)), encoding="utf-8")
    files = Files([Folder("", project)])
    first = files.read_file("src/long.py")
    at = int(first.rsplit("from line ", 1)[1].rstrip(")"))
    assert files.read_file("src/long.py", at).startswith(f"line {at}\n")


def test_it_fixes_checks_and_says_what_it_did(project, replies):
    left, asked = replies
    check, unused = _check("The project doesn't load:\nbad type", "OK: the project loads.")
    left += [[("read_file", {"path": "src/defs/defs.yaml"}), ("read_file", {"path": "src/.env"})], [("edit_file", {"path": "src/defs/defs.yaml", "old": "type: a", "new": "type: c"})],
             [("finish", {"summary": "Done"})], [("edit_file", {"path": "src/defs/defs.yaml", "old": "type: c", "new": "type: d"})], [("finish", {"summary": "Put the type right"})]]
    events = _go([Folder("", project, writable=True)], check=check)
    assert (project / "src/defs/defs.yaml").read_text(encoding="utf-8") == "type: d\nname: b ✓\n" and not unused
    found = [r["content"] for r in asked[1]["messages"][-1]["content"]]
    assert "✓" in found[0] and "off limits" in found[1] and "bad type" in asked[3]["messages"][-1]["content"][0]["content"]
    assert events[-2]["result"] == "Put the type right" and not events[-2]["is_error"] and events[-1]["returncode"] == 0
    names = [e["message"]["content"][0]["name"] for e in events if e["type"] == "assistant"]
    assert names == ["Read", "Read", "Edit", "Checking the project", "Edit", "Checking the project"]


def test_explaining_can_not_change_anything(project, replies):
    left, asked = replies
    left += [[("write_file", {"path": "src/defs/defs.yaml", "content": "x"})], [("finish", {"summary": "The type is wrong"})]]
    _go([Folder("", project)], change=False)
    assert "write_file" not in [t["name"] for t in asked[0]["tools"]] and (project / "src/defs/defs.yaml").read_text(encoding="utf-8").startswith("type: a")


def test_a_call_that_makes_no_sense_does_not_end_the_work(project, replies):
    left, _ = replies
    left += [[("write_file", {"path": "src/a.py"}), ("read_file", {"path": 3}), ("rm", {})], [("finish", {"summary": "ok"})]]
    assert _go([Folder("", project, writable=True)])[-1]["returncode"] == 0


def test_a_problem_is_said_and_the_work_ends(project, replies):
    left, asked = replies
    left += [GenieError("Codex isn't signed in on this computer.")]
    events = _go([Folder("", project)])
    assert events[-2]["is_error"] and "signed in" in events[-2]["result"] and events[-1]["returncode"] == 1
    left[:] = [[("list_files", {})]]
    asked.clear()
    assert "stopped before it was done" in _go([Folder("", project)], turns=3)[-2]["result"] and len(asked) == 3
    assert _go([Folder("", project)], timeout=0)[-1]["timed_out"]


def test_one_slow_answer_does_not_end_the_work(project, replies):
    left, asked = replies
    slow = ai_program.TooSlow("Codex took too long to answer.")
    left[:] = [slow, [("finish", {"summary": "Fixed."})]]
    lines = _go([Folder("", project, True)])
    assert len(asked) == 2 and lines[-1]["returncode"] == 0
    left[:] = [slow]
    lines = _go([Folder("", project, True)])
    assert len(asked) == 4 and lines[-1]["returncode"] == 1 and "too long" in lines[-1]["stderr"]


def test_old_lookups_make_room():
    messages = [{"role": "user", "content": [{"type": "tool_result", "tool_use_id": str(n), "content": "x" * 100_000}]} for n in range(5)]
    program_worker._make_room(messages)
    assert [len(m["content"][0]["content"]) > 1000 for m in messages] == [False, False, True, True, True]


@pytest.mark.parametrize("mode", ["explain", "fix", "build"])
def test_the_prompt_names_only_what_they_have(mode):
    said = ai_fix_service.prompt_for_tools(ai_fix_service.build_prompt(mode, "boom", "P", "p", "as_package", task="Add a report"))
    assert "check_project" in said and "Verify with `dg" not in said and "dagster-expert" not in said and "Shell access" not in said and "site-packages" not in said


def test_the_import_prompt_fits_the_tools(tmp_path):
    source = next(iter(imports.SOURCES.values()))
    args = dict(target="existing", input_path=tmp_path / "_export" / "dags", out=tmp_path / "shop", pkg="shop", project_dir=tmp_path / "mine", prepared=True)
    said = imports.build_prompt(source, with_tools=True, **args)
    assert "_export/dags" in said and "run_tests" in said and "at project/" in said and str(tmp_path) not in said
    assert "uv run" not in said and "Write tool" not in said and "/migrating" not in said
    assert "uv run" in imports.build_prompt(source, **args)


def test_the_chosen_program_does_the_fix(project, replies, monkeypatch):
    left, _ = replies
    left += [[("finish", {"summary": "ok"})]]
    monkeypatch.setenv(ai_program.CHOICE, "vibe")
    monkeypatch.setenv("DESIGNER_USE_CLAUDE_CODE", "0")
    monkeypatch.setattr(ai_program, "cannot_work", lambda p: None)
    said = asyncio.run(ai_fix.ai_fix_status())
    assert said.can_run and said.program == "Mistral Vibe"
    monkeypatch.setattr(ai_program, "cannot_work", lambda p: "Mistral Vibe isn't signed in on this computer.")
    assert not asyncio.run(ai_fix.ai_fix_status()).can_run
