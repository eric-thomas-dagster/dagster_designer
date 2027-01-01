"""dbt models made with steps, and dbt projects that live outside the Dagster project. GitHub is a small fake."""

import asyncio
import json
import sqlite3
from types import SimpleNamespace as NS

import pytest
from jinja2 import Environment

from app.services import dbt_on_dagster, dbt_outside, dbt_steps, plus_change

OPS = [
    {"op": "filter", "predicate": '"orders" >= 2'},
    {"op": "group_by", "group_by": ["city"], "aggregations": {"spent": {"col": "spent", "agg": "sum"}, "people": {"col": "name", "agg": "nunique"}}},
    {"op": "with_columns", "expressions": {"each": '"spent" / "people"'}},
    {"op": "rank", "order_by": ["spent"], "method": "rank", "ascending": False, "output_column": "place"},
    {"op": "sort", "by": ["spent"], "descending": True},
]


def dbt_reads(text, ref=lambda *a, **k: "main.customers"):
    """(the SQL, the settings) as dbt's Jinja gives them."""
    given = {}

    def config(**kw):
        given.update(kw)
        return ""

    return Environment().from_string(text).render(config=config, ref=ref, source=lambda *a: ".".join(a)), given


def test_steps_become_sql_that_runs_and_can_be_opened_again():
    text = dbt_steps.file_text(dbt_steps.sql_of("{{ ref('customers') }}", "customers", OPS, "duckdb"), "model.shop.customers", OPS, built_as="table")
    sql, given = dbt_reads(text)
    assert given["materialized"] == "table"
    kept = dbt_steps.steps_in(given["meta"])
    assert (kept["start"], kept["operations"]) == ("model.shop.customers", OPS) and not dbt_steps.by_hand(text, kept)

    db = sqlite3.connect(":memory:")
    db.execute('create table customers (name text, city text, spent real, orders int)')
    db.executemany("insert into customers values (?,?,?,?)", [("a", "Leeds", 10, 2), ("b", "Leeds", 20, 3), ("c", "Oslo", 50, 2), ("d", "Oslo", 99, 1)])
    assert db.execute(sql).fetchall() == [("Oslo", 50.0, 1, 50.0, 1), ("Leeds", 30.0, 2, 15.0, 2)]


def test_sql_changed_by_hand_is_not_opened_as_steps_but_its_settings_can_change():
    text = dbt_steps.file_text("select 1", "model.a.b", OPS)
    kept = dbt_steps.steps_in(dbt_reads(text)[1]["meta"])
    assert not dbt_steps.by_hand(text.replace("'view'", "'table', tags=['x']").replace("select 1", "select   1\r"), kept)
    assert dbt_steps.by_hand(text.replace("select 1", "select 2"), kept)


def test_saving_again_keeps_the_settings_at_the_top():
    was = dbt_steps.file_text("select 1", "model.a.b", OPS).replace("'view'", "'table', tags=['x']")
    again = dbt_steps.file_text("select 2", "model.a.b", OPS[:1], was=was)
    assert again.startswith("{{ config(materialized='table', tags=['x']) }}") and again.count("config(") == 2 and "select 1" not in again


def test_text_with_braces_quotes_and_other_alphabets_survives():
    ops = [{"op": "filter", "predicate": "\"note\" = '{{ it''s }} {% ü 🎉 \"\\'"}]
    text = dbt_steps.file_text(dbt_steps.sql_of("{{ ref('a') }}", "a", ops, "duckdb"), "model.a.a", ops)
    sql, given = dbt_reads(text, ref=lambda *a: "a")
    assert ops[0]["predicate"] in sql and given["meta"]["steps"]["operations"] == ops


@pytest.mark.parametrize("dialect, quoted, first", [("duckdb", '"a b"', "limit 5"), ("bigquery", "`a b`", "limit 5"), ("mssql", "[a b]", "select top (5) *")])
def test_each_warehouse_gets_its_own_sql(dialect, quoted, first):
    sql = dbt_steps.sql_of("{{ ref('a') }}", "a", [{"op": "select", "columns": ["a b"]}, {"op": "limit", "n": 5}], dialect)
    assert quoted in sql and first in sql


def test_a_step_dbt_cannot_do_is_said_with_its_name():
    with pytest.raises(dbt_steps.StepsError, match="pivot"):
        dbt_steps.sql_of("x", "a", [{"op": "pivot"}], "duckdb")
    with pytest.raises(dbt_steps.StepsError, match="Step 1 .sort. isn't filled in"):
        dbt_steps.sql_of("x", "a", [{"op": "sort"}], "duckdb")


def test_what_steps_start_from():
    m = {"metadata": {"project_name": "shop"}, "nodes": {"model.shop.a": {"resource_type": "model", "name": "a", "package_name": "shop"},
                                                          "model.lib.b": {"resource_type": "model", "name": "b", "package_name": "lib", "version": 2}},
         "sources": {"source.shop.app.raw": {"source_name": "app", "name": "raw"}}}
    assert dbt_steps.start_of(m, "model.shop.a")[0] == "{{ ref('a') }}"
    assert dbt_steps.start_of(m, "model.lib.b")[0] == "{{ ref('lib', 'b', v=2) }}"
    assert dbt_steps.start_of(m, "source.shop.app.raw")[0] == "{{ source('app', 'raw') }}"
    with pytest.raises(dbt_steps.StepsError):
        dbt_steps.start_of(m, "model.shop.gone")


# --- dbt projects elsewhere ---------------------------------------------------------------------------------------------------------------

URL = "https://github.com/acme/analytics.git"


def step(root, name, project):
    d = root / "src" / "shop" / "defs" / name
    d.mkdir(parents=True)
    (d / "defs.yaml").write_text("type: dagster_dbt.DbtProjectComponent\nattributes:\n  project: " + json.dumps(project) + "\n")
    return d.relative_to(root).as_posix()


@pytest.fixture
def in_repo(tmp_path):
    rel = step(tmp_path, "analytics", {"repo_url": URL, "repo_relative_path": "dbt", "token": "{{ env.DBT_KEY }}", "target": "prod"})
    kept = tmp_path / "src/shop/defs/.local_defs_state/DbtProjectComponent__https______github.com__acme__analytics.git__/project/dbt"
    kept.mkdir(parents=True)
    (kept / "dbt_project.yml").write_text("name: analytics\n")
    return tmp_path, rel, kept


def test_a_dbt_folder_next_to_the_project_is_listed(tmp_path):
    from app.api.projects import _find_dbt_projects

    root = tmp_path / "dagster"
    for name in ("one", "two"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "dbt_project.yml").write_text(f"name: {name}\n")
    step(root, "a", "{{ project_root }}/../one")
    step(root, "b", {"project_dir": str(tmp_path / "two")})
    step(root, "c", "{{ project_root }}/../not_there")
    found = {p.name: p for p in _find_dbt_projects(root)}
    assert set(found) == {"one", "two"} and found["one"].relative_path == "../one" and found["one"].elsewhere
    assert dbt_outside.folder_to_read(root, "../one") == (tmp_path / "one").resolve()


def test_a_repository_is_read_from_dagsters_copy_and_never_written_there(in_repo):
    from fastapi import HTTPException

    from app.api.projects import _find_dbt_projects, _refuse_copy

    root, rel, kept = in_repo
    assert dbt_outside.folder_to_read(root, rel) == kept.resolve() and dbt_outside.dbt_options(root, rel) == ["--target", "prod"]
    (listed,) = _find_dbt_projects(root)
    assert listed.relative_path == rel and listed.is_remote_git and listed.copied
    with pytest.raises(HTTPException, match="github.com/acme/analytics"):
        _refuse_copy(root, rel)


def test_a_repositorys_models_are_matched_to_their_assets(in_repo):
    _, rel, _ = in_repo
    node = lambda cid: NS(node_kind="asset", data={"asset_key": "orders", "kinds": ["dbt"], "component_id": cid, "component_attributes": {"project": {"repo_url": URL}}})  # noqa: E731
    manifest = {"nodes": {"model.a.orders": {"resource_type": "model", "name": "orders", "config": {}}}}
    assert dbt_on_dagster.models_as_assets(manifest, [node("analytics")], rel) == {"model.a.orders": "orders"}


class Hub:
    """acme/analytics, in memory: its files on the main branch, its open pull requests and what was sent."""
    files, pulls, sent, key = {}, [], [], None

    def __init__(self, repo, token=None):
        assert repo == "acme/analytics"
        Hub.key = token

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def call(self, method, path, **kw):
        return {"default_branch": "trunk"} if path == "" else Hub.pulls

    async def read(self, path, ref):
        assert ref == "trunk"
        return Hub.files.get(path)


@pytest.fixture
def hub(monkeypatch):
    Hub.files, Hub.pulls, Hub.sent = {}, [], []

    async def send(home, files, title, body, *, gh, base=None, number=None):
        Hub.sent.append((home.default_branch, files, title, number))
        return {"pull_request": "https://github.com/acme/analytics/pull/3", "number": 3, "branch": "designer/x", "commit": "c"}

    monkeypatch.setattr(plus_change, "GitHub", Hub)
    monkeypatch.setattr(plus_change, "send", send)
    monkeypatch.setattr("app.services.promotion_config.get_github_token", lambda: None)
    return Hub


def send(root, rel, was=None):
    return asyncio.run(dbt_outside.send_model(root, rel, "models/m.sql", "new", "m", was=was))


def test_a_model_goes_to_its_repository_as_a_pull_request(in_repo, hub):
    root, rel, _ = in_repo
    (root / ".env").write_text("DBT_KEY=abc\n")
    assert send(root, rel)["file"] == "dbt/models/m.sql"
    assert hub.sent == [("trunk", {"dbt/models/m.sql": "new"}, "dbt model m", None)] and hub.key == "abc"


def test_nobody_elses_change_is_lost(in_repo, hub):
    root, rel, _ = in_repo
    hub.files = {"dbt/models/m.sql": "theirs\n"}
    with pytest.raises(dbt_outside.OutsideError, match="already has a model called m"):
        send(root, rel)
    with pytest.raises(dbt_outside.OutsideError, match="Somebody changed m"):
        send(root, rel, was="mine")
    send(root, rel, was="theirs")
    assert len(hub.sent) == 1


def test_a_second_change_joins_the_open_pull_request(in_repo, hub):
    root, rel, _ = in_repo
    pull = lambda repo, n: {"title": "dbt model m", "number": n, "head": {"ref": "designer/m", "repo": {"full_name": repo}}}  # noqa: E731
    hub.pulls = [pull("stranger/analytics", 8), pull("acme/analytics", 9)]
    assert send(root, rel)["added_to_open"] and hub.sent[0][3] == 9


def test_a_repository_that_is_not_on_github_is_said(tmp_path, hub):
    rel = step(tmp_path, "x", {"repo_url": "https://me:secret@gitlab.com/acme/a.git"})
    with pytest.raises(dbt_outside.OutsideError, match="only send changes to GitHub") as e:
        send(tmp_path, rel)
    assert "secret" not in str(e.value)
