"""What agents remember about people, kept by the library's own component."""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import agent_memory as memory, agent_tools, plus_ready

T = "dagster_community_components."
# Stands in for the library's component: answers its command line from one file next to the project's settings.
STAND_IN = '''
import json, os, sys
s = json.loads(os.environ["AGENT_MEMORY_SETTINGS"])
at = os.path.join(s["storage_uri"], "all.json")
if s["storage_uri"].startswith("s3://"):
    sys.exit("No access to " + s["storage_uri"])
people = json.load(open(at, encoding="utf-8")) if os.path.exists(at) else []
if sys.argv[1] == "people":
    print("a line of its own"); print(json.dumps(people))
else:
    key, fact = sys.argv[2], (sys.argv[3:] or [None])[0]
    gone = 0
    for p in people:
        if p["key"] == key:
            left = [f for f in p["facts"] if fact and f["id"] != fact]
            gone, p["facts"] = len(p["facts"]) - len(left), left
    json.dump([p for p in people if p["facts"]], open(at, "w", encoding="utf-8"))
    print(json.dumps({"deleted": gone}))
'''
ADA, BEN = "a" * 32, "b" * 32


@pytest.fixture
def shop(tmp_path, monkeypatch):
    at = tmp_path / ".venv/lib/python3.12/site-packages/dagster_community_components"
    tool = at / "assets/ai/agent_memory_tools"
    tool.mkdir(parents=True)
    for d in (at, at / "assets", at / "assets/ai", tool):
        (d / "__init__.py").write_text("")
    (tool / "component.py").write_text(STAND_IN)
    (tool / "schema.json").write_text(json.dumps({"attributes": {"storage_uri": {}}}))
    (tmp_path / "src/shop/defs").mkdir(parents=True)
    monkeypatch.setattr(memory, "project_subprocess_env", lambda folder: {**__import__("os").environ, "PYTHONPATH": str(at.parent)})
    project = SimpleNamespace(id="p", name="Shop", components=[])

    async def put(project, component_id, name, attributes, refresh=True):
        assert component_id == "agent_memory_tools"
        project.components = [c for c in project.components if c.id != name] + [SimpleNamespace(id=name, component_type=T + "AgentMemoryToolsComponent", attributes=attributes)]

    monkeypatch.setattr(memory, "_put", put)

    def keep():
        (tmp_path / "agent_memory").mkdir()
        (tmp_path / "agent_memory/all.json").write_text(json.dumps([
            {"key": ADA, "person": "U1", "from": "slack/user", "facts": [{"id": "f1", "fact": "Is called Ådne", "at": 1}, {"id": "f2", "fact": "Likes tea", "at": 2}]},
            {"key": BEN, "person": "me", "from": "person", "facts": [{"id": "f3", "fact": "Works late", "at": 3}]}]), encoding="utf-8")

    return SimpleNamespace(project=project, folder=tmp_path, keep=keep, schema=tool / "schema.json",
                           save=lambda where=None: asyncio.run(memory.save(project, tmp_path, where)),
                           state=lambda: memory.state(project.components, Path(sys.executable), tmp_path),
                           forget=lambda *a: memory.forget(project.components, Path(sys.executable), tmp_path, *a))


def test_nothing_until_it_is_set_up_and_then_one_for_everybody(shop):
    assert shop.state() == {"can": True, "server": "agent_memory", "where": None, "here": False, "people": [], "problem": None}
    shop.save()
    [c] = shop.project.components
    assert c.attributes == {"resource_key": "agent_memory_tools", "mcp_server_resource_key": "agent_memory", "person": "me", "storage_uri": "{{ project_root }}/agent_memory"}
    shop.save()  # another agent: the same one
    assert shop.project.components == [c]
    now = shop.state()
    assert now["here"] and now["people"] == [] and now["problem"] is None


def test_what_is_kept_is_shown_and_deleted(shop):
    shop.save()
    shop.keep()
    assert [f["fact"] for f in shop.state()["people"][0]["facts"]] == ["Is called Ådne", "Likes tea"]
    assert shop.forget(ADA, "f1") == 1 and [f["id"] for f in shop.state()["people"][0]["facts"]] == ["f2"]
    assert shop.forget(ADA) == 1 and [p["key"] for p in shop.state()["people"]] == [BEN]
    for bad in (("../x",), (BEN, "--all"), (BEN, "a b")):
        with pytest.raises(ValueError):
            shop.forget(*bad)


def test_another_place(shop):
    (shop.folder / ".env").write_text("AWS_ACCESS_KEY_ID=x\nAWS_SECRET_ACCESS_KEY=y\nOPENAI_API_KEY=z\n")
    shop.save()
    shop.save("s3://bucket/people")
    a = shop.project.components[0].attributes
    # Only the names of the keys that place needs, never what they are.
    assert a["storage_uri"] == "s3://bucket/people" and a["mcp_extra_env_vars"] == ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] and a["person"] == "me"
    now = shop.state()
    assert not now["here"] and "No access to s3://bucket/people" in now["problem"]
    with pytest.raises(ValueError, match="s3://"):
        shop.save("https://example.com/people")
    shop.save("notes/people")
    assert shop.project.components[0].attributes["storage_uri"] == "{{ project_root }}/notes/people" and "mcp_extra_env_vars" not in shop.project.components[0].attributes
    shop.save("")
    assert shop.project.components[0].attributes["storage_uri"] == memory.HERE


def test_an_older_library_cannot(shop):
    shop.schema.unlink()
    assert not shop.state()["can"]
    with pytest.raises(ValueError, match="Update it first"):
        shop.save()


def test_it_is_told_in_words_and_before_publishing(shop, tmp_path):
    shop.save()
    assert agent_tools._in_words(shop.project.components[0], None, {})["service"] == "Memory"
    step = lambda where: [("agent_memory", {**shop.project.components[0].attributes, "storage_uri": where})]
    assert ["What it remembers is gone after the run"] == [f["title"] for f in plus_ready._in_steps(step(memory.HERE), tmp_path, {})]
    assert list(plus_ready._in_steps(step("s3://bucket/people"), tmp_path, {})) == []
