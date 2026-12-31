"""Earlier versions of an agent, from the project's own git repository."""
import os
import asyncio
import subprocess
import sys
from pathlib import Path

import pytest
import yaml
from git import Repo

from app.services import agent_versions as v


def _write(folder, words, **more):
    file = folder / "src/shop/defs/inbox/defs.yaml"
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(yaml.safe_dump({"type": "dagster_community_components.AgenticPipelineComponent", "attributes": {"asset_name_prefix": "inbox", "steps": [{"id": "answer", "op": "llm_call", "system_prompt": words}], **more}}))
    return file


def _repo(folder):
    repo = Repo.init(folder)
    with repo.config_writer() as c:
        c.set_value("user", "name", "Ana")
        c.set_value("user", "email", "ana@example.com")
    return repo


def _save(repo, note):
    repo.git.add(A=True)
    repo.git.commit("-m", note)


def _words(state):
    return [x["settings"]["steps"][0]["system_prompt"] for x in state["versions"]]


def test_reads_what_git_has_of_its_own_file(tmp_path):
    repo = _repo(tmp_path)
    file = _write(tmp_path, "One.")
    _save(repo, "Initial commit from Dagster Designer")
    (tmp_path / "other.txt").write_text("x")
    _save(repo, "Something else")
    _write(tmp_path, "Two.")
    _save(repo, "Shorter answers")
    file.write_text("# A remark\n" + file.read_text())
    _save(repo, "A remark")
    now = v.state(file)
    assert _words(now) == ["Two.", "One."] and [x["note"] for x in now["versions"]] == ["Shorter answers", ""]
    assert now["kept"] and now["can_keep"] and not now["more"]
    _write(tmp_path, "Three.")
    assert not v.state(file)["kept"]


def test_broken_and_missing_ones_are_left_out(tmp_path):
    repo = _repo(tmp_path)
    file = _write(tmp_path, "One.")
    _save(repo, "a")
    file.write_text("type: [")
    _save(repo, "b")
    file.unlink()
    _save(repo, "c")
    _write(tmp_path, "Two.")
    _save(repo, "d")
    assert _words(v.state(file)) == ["Two.", "One."]


def test_says_when_there_is_more(tmp_path, monkeypatch):
    monkeypatch.setattr(v, "MOST", 2)
    repo = _repo(tmp_path)
    for n in range(3):
        file = _write(tmp_path, str(n))
        _save(repo, str(n))
    assert v.state(file)["more"] and _words(v.state(file)) == ["2", "1"]


def test_keeps_only_this_file_and_only_when_asked(tmp_path):
    repo = _repo(tmp_path)
    (tmp_path / "a.txt").write_text("a")
    _save(repo, "first")
    file = _write(tmp_path, "One.")
    (tmp_path / "a.txt").write_text("b")
    repo.git.add("a.txt")
    before = repo.head.commit.hexsha
    assert v.state(file)["versions"] == [] and repo.head.commit.hexsha == before
    v.keep(file, "inbox")
    assert list(repo.head.commit.stats.files) == ["src/shop/defs/inbox/defs.yaml"]
    assert repo.git.diff("--cached", "--name-only") == "a.txt"  # what the person had ready stays ready
    assert v.state(file)["kept"] and v.state(file)["versions"][0]["note"] == ""
    kept = repo.head.commit.hexsha
    v.keep(file, "inbox")
    assert repo.head.commit.hexsha == kept


def test_keeps_when_git_does_not_know_who_this_is(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "none"))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    repo = Repo.init(tmp_path / "p")
    file = _write(tmp_path / "p", "One.")
    v.keep(file, "inbox")
    assert repo.head.commit.author.name == "Dagster Designer" and not repo.config_reader("repository").has_section("user")


def test_no_repository_or_left_out_of_it(tmp_path):
    file = _write(tmp_path / "alone", "One.")
    assert v.state(file)["can_keep"] is False and v.state(file)["now"]["settings"]["asset_name_prefix"] == "inbox"
    with pytest.raises(ValueError, match="nowhere to keep it"):
        v.keep(file, "inbox")
    # A project inside somebody's own repository, which leaves the projects out.
    repo = _repo(tmp_path / "outer")
    (tmp_path / "outer/.gitignore").write_text("projects/\n")
    _save(repo, "first")
    assert v.state(_write(tmp_path / "outer/projects/p", "One."))["can_keep"] is False


def test_finds_the_file_by_its_folder(tmp_path):
    file = _write(tmp_path, "One.")
    assert v.file_of(tmp_path, "inbox") == file and v.file_of(tmp_path, "../inbox") is None and v.file_of(tmp_path, "*") is None


LIBRARY = '''
import dagster_community_components as own
from pydantic import BaseModel
class Step(BaseModel):
    id: str
    temperature: float = 1.0
def prompt_versions(a): return {s["id"]: {"version": f"p-{s.get('temperature')}"} for s in a["steps"]}
class AgenticPipelineComponent(BaseModel):
    steps: list[Step]
    personas: dict | None = None
    def build_defs(self, context): return None
own.AgenticPipelineComponent = AgenticPipelineComponent
'''


def test_the_projects_library_names_them_the_way_its_runs_do(tmp_path, monkeypatch):
    package = tmp_path / "dagster_community_components"
    package.mkdir()
    (package / "__init__.py").write_text("from . import agent\n")
    (package / "agent.py").write_text(LIBRARY)
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))
    monkeypatch.setattr(v, "project_subprocess_env", lambda folder: {**os.environ, "PYTHONPATH": str(tmp_path)})
    # 0 is 0.0 to the library: only it can say what a run will be called.
    each = [{"steps": [{"id": "b", "temperature": 0}, {"id": "a"}]}, {"steps": "nothing it can read"}]
    assert v.name_them(Path(sys.executable), tmp_path, each) == ["a=p-None b=p-0.0", None]
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: pytest.fail("asked again"))
    assert v.name_them(Path(sys.executable), tmp_path, each)[0] == "a=p-None b=p-0.0"


def test_a_library_that_does_not_answer(tmp_path, monkeypatch):
    monkeypatch.setattr(v.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 1, "", "boom"))
    assert v.name_them(Path("python"), tmp_path, [{"steps": []}]) == [None]


def test_the_page_gets_them_with_what_the_project_has(tmp_path, monkeypatch):
    from types import SimpleNamespace as NS

    from app.api import agents
    _repo(tmp_path)
    _write(tmp_path, "One.")
    parts = [NS(id="inbox", component_type="x.AgenticPipelineComponent", attributes={"asset_name_prefix": "inbox"}), NS(id="slack", component_type="x.SlackResourceComponent", attributes={"resource_key": "team_slack"})]
    project = NS(id="p", components=parts, graph=NS(nodes=[NS(id="n", data={"asset_key": "orders"})]), is_dagster_plus=False)
    monkeypatch.setattr(agents, "_project", lambda _: (project, tmp_path))
    monkeypatch.setattr(agents.project_service, "_get_project_python_path", lambda _: Path("python"))
    monkeypatch.setattr(v, "name_them", lambda python, folder, each: [f"v{i}" for i in range(len(each))])
    first = asyncio.run(agents.versions("p", "inbox"))
    assert (first["versions"], first["kept"], first["can_keep"], first["now"]["version"]) == ([], False, True, "v0") and {"team_slack", "orders"} <= set(first["known"])
    after = asyncio.run(agents.keep_version("p", "inbox"))
    assert after["kept"] and [x["version"] for x in after["versions"]] == ["v1"]
