import asyncio
import json
from types import SimpleNamespace

import pytest
import yaml

from app.services import agent_evals as evals, agent_slack, agent_steps, agent_tests, asset_rename, plus_change

T = "dagster_community_components."
AGENT = {"asset_name_prefix": "helper", "steps": [{"id": "answer", "op": "llm_call"}], "group_name": "support"}
TESTS = [{"id": "a", "text": "Can I return it?", "expect": ["Says yes", '"30 days"']}, {"id": "b", "text": "Tell me a joke", "expect": []}]


def _step(id, kind, **a):
    return SimpleNamespace(id=id, label=id, component_type=T + kind, attributes=a)


def _file(kind, **a):
    return yaml.safe_dump({"type": T + kind, "attributes": a}, sort_keys=False)


@pytest.mark.parametrize("text", ["Can I return it?", '"typo"', '{"order": 7, "ok": true}', "30", "007", "0x10", "None", "[1,2]", "It's {1, 2}", "{1, 2}", "'a' and 'b'", "two\nlines"])
def test_a_test_reads_the_same_after_dagster_read_the_step(text):
    tests = [{"id": "a", "text": text, "expect": [text]}]
    kept = yaml.safe_load(yaml.safe_dump(evals.golden(tests)))
    assert evals.tests_in(kept)[0]["text"] == text
    with pytest.raises(ValueError, match="Write it another way"):
        evals.golden([{"id": "a", "text": "Hi {{ name }}", "expect": []}])


def test_words_in_quotes_are_looked_up_and_what_else_was_set_stays():
    made = evals.golden(TESTS, [{"id": "a", "input": "old", "note": "ours"}])
    assert made[0] == {"id": "a", "note": "ours", "input": "Can I return it?", "expected": ["Says yes", {"contains": "30 days"}]}
    assert evals.tests_in(made) == TESTS
    # The library names one without an id by what is in it.
    assert evals.tests_in([{"input": "Hi"}])[0]["id"] == evals._short_hash("Hi", [])[:8]


def test_the_step_only_says_which_tools_look_when_their_names_dont():
    assert evals.looking_tools(["get_order", "search"], ["send_mail"]) is None
    odd = evals.looking_tools(["orders", "get_order"], ["read_and_delete"])
    assert "orders" in odd and "read[_-]*" not in odd and "get[_-]*" in odd and "get_order" not in odd
    made = evals.settings("inbox", {**AGENT, "steps": [{"id": "eval"}]}, TESTS, odd)
    assert made["asset_name"] == "helper_agent_eval" and made["agent"] == "inbox" and made["group_name"] == "support" and made["looking_tools"] == odd


def _asks(version="v1", running=(), last=None, rows=None):
    row = {"id": "a", "about": evals._about(TESTS[0]), "ok": False, "before": True, "ran": True, "at": 5, "answer": "Yes", "cost_usd": 0.1, "agent_version": "v1", "left_out": ["send"],
           "checks": [{"expect": "Says yes", "ok": True, "why": ""}, {"expect": {"contains": "30 days"}, "ok": False, "why": "Not there"}]}
    rows = rows if rows is not None else [row, {"id": "b", "about": "of another wording", "ok": True, "ran": True}]

    async def ask(gql, values):
        return {"assetNodes": [{"metadataEntries": [{"label": "agent_version", "text": version}, {"label": "golden_set", "jsonString": json.dumps(evals.golden(TESTS))}],
                                "assetMaterializations": [{"timestamp": "5000", "runId": "r1", "metadataEntries": [{"label": "eval_results", "jsonString": json.dumps(rows)}]}]}],
                "assetsLatestInfo": [{"inProgressRunIds": list(running), "unstartedRunIds": [], "latestRun": last}]}
    return ask


def test_how_they_went_comes_from_dagster():
    now = evals.shown(TESTS, asyncio.run(evals.look(_asks(), "helper_eval")))
    assert list(now["results"]) == ["a"] and now["results"]["a"]["checks"][1] == {"expect": '"30 days"', "ok": False, "why": "Not there"}
    assert now["results"]["a"]["left_out"] == ["send"] and not now["changed"] and now["running"] is None and now["problem"] is None and now["ready"]
    changed = evals.shown(TESTS, asyncio.run(evals.look(_asks("v2", ["r2"]), "helper_eval")))
    assert changed["changed"] and changed["running"] == {"now": None, "waiting": ["a", "b"]}
    broke = evals.shown(TESTS, asyncio.run(evals.look(_asks(last={"id": "r2", "status": "FAILURE", "endTime": 9}), "helper_eval")))
    assert "broke off" in broke["problem"]
    assert evals.shown(TESTS, None)["ready"] is False


@pytest.fixture
def shop(tmp_path, monkeypatch):
    """A project with an agent, whose library has the part."""
    (tmp_path / "src/shop/defs/inbox").mkdir(parents=True)
    project = SimpleNamespace(id="p", components=[_step("inbox", "AgenticPipelineComponent", **AGENT)], is_dagster_plus=False)
    monkeypatch.setattr(evals, "available", lambda folder: True)
    evals._jobs.clear()

    async def put(target, name, attributes):
        project.components = [c for c in project.components if c.id != name] + [_step(name, evals.KIND, **attributes)]
    monkeypatch.setattr(evals, "_put", put)
    monkeypatch.setattr(evals, "_asker", lambda target: _asks())
    from app.services.project_service import project_service
    monkeypatch.setattr(project_service, "get_project", lambda id: project)
    return SimpleNamespace(project=project, folder=tmp_path)


def test_tests_of_before_move_into_the_step_when_they_are_saved(shop):
    agent_tests.save(shop.folder, "inbox", TESTS)
    assert asyncio.run(evals.state(shop.project, shop.folder, "inbox", AGENT))["tests"] == TESTS
    asyncio.run(evals.save(shop.project, shop.folder, "inbox", AGENT, TESTS))
    step = evals.step_of(shop.project.components, shop.folder, "inbox")
    assert step.id == "inbox_eval" and step.attributes["agent"] == "inbox" and not agent_tests._place(shop.folder, "inbox").exists()
    now = asyncio.run(evals.state(shop.project, shop.folder, "inbox", AGENT))
    assert now["kept"] == "dagster" and now["tests"] == TESTS and now["results"]["a"]["ok"] is False
    # What somebody else set stays, and so does what is known of the tools.
    step.attributes.update(min_score=0.8, looking_tools=["orders"])
    asyncio.run(evals.save(shop.project, shop.folder, "inbox", AGENT, TESTS[:1]))
    after = evals.step_of(shop.project.components, shop.folder, "inbox").attributes
    assert after["min_score"] == 0.8 and after["looking_tools"] == ["orders"] and len(after["golden_set"]) == 1


def test_the_last_one_takes_the_step_with_it(shop, monkeypatch):
    from app.api import projects
    gone = []

    async def delete(project_id, component_id, cascade=False, refresh=True):
        gone.append((component_id, cascade))
    monkeypatch.setattr(projects, "delete_component_instance", delete)
    asyncio.run(evals.save(shop.project, shop.folder, "inbox", AGENT, TESTS))
    asyncio.run(evals.save(shop.project, shop.folder, "inbox", AGENT, []))
    assert gone == [("inbox_eval", True)]


def test_running_them_is_one_run_that_never_runs_the_agent_itself(shop, monkeypatch):
    from app.api import projects
    asked, came = [], SimpleNamespace(success=True, stdout="", stderr="")

    async def materialize(project_id, request):
        asked.append(request)
        assert evals.shown(TESTS, None, evals._jobs[("p", "inbox")])["running"]["waiting"] == (["b"] if len(asked) == 1 else ["a", "b"])
        return came
    monkeypatch.setattr(projects, "materialize_assets", materialize)

    async def go(**how):
        await (await evals.begin(shop.project, shop.folder, "inbox", AGENT, **how))
        return await evals.state(shop.project, shop.folder, "inbox", AGENT)
    agent_tests.save(shop.folder, "inbox", TESTS)
    asyncio.run(go(only=["b"], looking=["orders"]))  # they move first
    assert asked[0].asset_keys == ["helper_eval"] and asked[0].only_these and asked[0].config == {"ops": {"helper_eval": {"config": {"only": ["b"], "with_every_tool": False}}}}
    assert evals.step_of(shop.project.components, shop.folder, "inbox").attributes["looking_tools"] == ["orders"]
    came.success, came.stderr = False, "Traceback\ndagster._core.errors.DagsterError: no\nValueError: The agent isn't there\n"
    assert asyncio.run(go(every_tool=True))["problem"] == "They broke off before the end. The agent isn't there" and asked[1].config["ops"]["helper_eval"]["config"] == {"with_every_tool": True}
    with pytest.raises(ValueError, match="no tests"):
        asyncio.run(go(only=["nope"]))


def test_a_library_without_the_part_keeps_them_as_before(tmp_path, monkeypatch):
    project = SimpleNamespace(id="p", components=[_step("inbox", "AgenticPipelineComponent", **AGENT)])
    monkeypatch.setattr(evals, "available", lambda folder: False)
    asyncio.run(evals.save(project, tmp_path, "inbox", AGENT, TESTS))
    now = asyncio.run(evals.state(project, tmp_path, "inbox", AGENT))
    assert agent_tests._place(tmp_path, "inbox").is_file() and now["kept"] == "file" and now["ready"] and len(project.components) == 1


def test_they_go_with_the_agent(tmp_path):
    agent, test = _step("inbox", "AgenticPipelineComponent", **AGENT), _step("inbox_eval", evals.KIND, agent="inbox", asset_name="helper_eval")
    assert "inbox_eval" in agent_slack.pieces_of([agent, test], agent) and "inbox_eval" not in agent_slack.pieces_of([_step("x", "AgenticPipelineComponent", **AGENT), test], _step("x", "AgenticPipelineComponent", **AGENT))
    (tmp_path / "inbox_eval").mkdir()
    file = tmp_path / "inbox_eval/defs.yaml"
    file.write_text(_file(evals.KIND, agent="inbox", asset_name="helper_eval"))
    asset_rename.rewrite_references(tmp_path, "inbox", "post")
    assert yaml.safe_load(file.read_text())["attributes"]["agent"] == "post"
    assert not agent_steps.is_agent({"kinds": ["agent", "eval"]}) and agent_steps.is_agent({"kinds": ["agent"]})


def _node(name, agent, kinds=("agent", "eval"), location="shop"):
    return {"assetKey": {"path": [name]}, "kinds": list(kinds), "tags": [{"key": evals._OF, "value": agent}], "repository": {"name": "r", "location": {"name": location}}}


def test_on_dagster_plus_they_are_found_and_run(monkeypatch):
    from app.services import plus_live
    sent = []

    async def ask(project, gql, deployment=None, values=None):
        return {"assetNodes": [_node("other", "helper", location="x"), _node("helper_eval", "helper")]} if gql == evals._FIND else await _asks()(gql, values)

    async def launch(project, deployment, params):
        sent.append(params)
        return "r9"
    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(plus_live, "_launch", launch)
    project = SimpleNamespace(id="p", dagster_plus_deployment="prod")
    now = asyncio.run(evals.deployed(project, "shop", "helper"))
    assert now["tests"] == TESTS and now["results"]["a"]["ok"] is False and now["there"]
    assert asyncio.run(evals.deployed(project, "shop", "nobody"))["tests"] == []
    assert asyncio.run(evals.run_deployed(project, "shop", "helper", ["a"])) == "r9"
    assert sent[0]["selector"]["assetSelection"] == [{"path": ["helper_eval"]}] and sent[0]["runConfigData"] == {"ops": {"helper_eval": {"config": {"only": ["a"], "with_every_tool": False}}}}
    with pytest.raises(plus_change.ChangeError, match="Nothing tests"):
        asyncio.run(evals.run_deployed(project, "shop", "nobody"))


def test_they_are_added_to_a_repository_or_changed_in_it(monkeypatch):
    agent = {"src/shop/defs/inbox/defs.yaml": _file("AgenticPipelineComponent", **AGENT)}
    _, add, says = evals.together(agent, "helper", TESTS)
    (name, (component, made)), = add.items()
    assert (name, component, made["agent"], made["asset_name"]) == ("inbox_eval", "agent_eval", "inbox", "helper_eval") and "2 examples" in says[0] and evals.WITHOUT_IT in says[1]
    there = {**agent, "src/shop/defs/inbox_eval/defs.yaml": "# ours\n" + _file(evals.KIND, **{**made, "min_score": 0.8})}
    after, add, _ = evals.together(there, "helper", TESTS[:1])
    now = after["src/shop/defs/inbox_eval/defs.yaml"]
    assert not add and now.startswith("# ours") and yaml.safe_load(now)["attributes"] == {**made, "min_score": 0.8, "golden_set": evals.golden(TESTS[:1])}
    assert evals.together(there, "helper", TESTS)[0] == {}
    with pytest.raises(plus_change.ChangeError, match="isn't a step of its own"):
        evals.together(agent, "nobody", TESTS)

    from app.services import library_versions

    async def latest(at_least=None):
        return {"latest": evals.WITHOUT_IT}
    monkeypatch.setattr(library_versions, "pypi_info", latest)
    with pytest.raises(plus_change.ChangeError, match="next release"):
        asyncio.run(evals.draft(None, "shop", "helper", TESTS))


def test_the_page_can_save_run_and_read_them(shop, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.api import agents, projects

    async def materialize(project_id, request):
        return SimpleNamespace(success=True, stdout="", stderr="")
    monkeypatch.setattr(projects, "materialize_assets", materialize)
    monkeypatch.setattr(agents, "_project", lambda id: (shop.project, shop.folder))
    app = FastAPI()
    app.include_router(agents.router)
    page = TestClient(app)
    at = f"{agents.router.prefix}/p/tests/inbox"
    assert page.get(at).json()["tests"] == []
    saved = page.put(at, json={"tests": TESTS, "looking": ["orders"], "without": ["send_mail"]}).json()
    assert saved["kept"] == "dagster" and saved["tests"] == TESTS and evals.step_of(shop.project.components, shop.folder, "inbox").attributes["looking_tools"][-1] == "orders"
    assert page.post(f"{at}/run", json={"only": ["a"]}).json()["tests"] == TESTS
    assert page.delete(f"{at}/run").json() == {"ok": True}
    assert "{{" in page.put(at, json={"tests": [{"text": "{{ x }}"}]}).json()["detail"]
