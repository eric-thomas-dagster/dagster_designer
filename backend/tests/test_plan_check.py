import asyncio
from types import SimpleNamespace as NS

from app.services import plan_check
from app.services.project_service import project_service

COMPONENTS = {"sql_transform": {"component_type": "l.Sql", "name": "SQL Transform"}, "polars_pipeline": {"component_type": "l.Polars", "name": "Polars Pipeline"}}


def pick(name, kind, config, up=()):
    return NS(asset_name=name, component_type=kind, config=config, upstream_asset_names=list(up), action="add", display_name="old")


def plan(*picks):
    return NS(task="what sold less", picks=list(picks), notes=[], clarifying_question=None)


def run(monkeypatch, tmp_path, p, results, answer):
    monkeypatch.setattr(project_service, "get_project", lambda pid: NS(is_dagster_plus=False))
    monkeypatch.setattr(project_service, "_get_project_dir", lambda project: tmp_path)
    left, asked = list(results), []

    async def try_out(*a):
        return left.pop(0)

    async def ask(system, question):
        asked.append(question)
        return answer

    monkeypatch.setattr(plan_check, "try_out", try_out)
    asyncio.run(plan_check.check(p, "p", COMPONENTS, ask))
    return asked


def test_a_step_that_needs_a_database_is_exchanged_before_anybody_sees_it(monkeypatch, tmp_path):
    p = plan(pick("less", "sql_transform", {"sql": "select 1"}, ["orders"]))
    answer = 'Here: {"steps": [{"name": "less", "component": "polars_pipeline", "config": {"operations": []}}]}'
    asked = run(monkeypatch, tmp_path, p, [{"problems": [{"step": "less", "problem": "database"}]}, {"problems": []}], answer)
    assert "no database" in asked[0]
    assert (p.picks[0].component_type, p.picks[0].config, p.notes) == ("polars_pipeline", {"operations": []}, [])
    assert p.picks[0].display_name != "old"


def test_a_correction_that_does_not_help_is_dropped_and_said(monkeypatch, tmp_path):
    p = plan(pick("less", "sql_transform", {"sql": "a"}))
    bad = {"problems": [{"step": "less", "problem": "it stops with: no column x", "columns": {"orders": ["day"]}}]}
    asked = run(monkeypatch, tmp_path, p, [bad, bad], '{"steps": [{"name": "less", "config": {"sql": "b"}}]}')
    assert "orders has the columns: day" in asked[0]
    assert p.picks[0].config == {"sql": "a"} and "no column x" in p.notes[0]


def test_a_plan_that_works_asks_nothing(monkeypatch, tmp_path):
    p = plan(pick("less", "sql_transform", {"sql": "a"}))
    assert run(monkeypatch, tmp_path, p, [{"problems": [], "tried": ["less"]}], "") == [] and p.notes == []


def test_steps_are_tried_after_the_ones_they_read():
    a, b, c = pick("a", "x", {}, ["b"]), pick("b", "x", {}, ["c"]), pick("c", "x", {}, ["raw"])
    assert [p.asset_name for p in plan_check._in_order([a, b, c])] == ["c", "b", "a"]
