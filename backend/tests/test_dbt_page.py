"""The dbt page: its models as Dagster assets, and changes to the project's yml files."""

import json
import sqlite3
from types import SimpleNamespace as N

import pytest
import yaml

from app.services import dbt_edit, dbt_on_dagster, dbt_suggest


def asset(key, kinds=(), deps=(), **more):
    return N(node_kind="asset", data={"asset_key": key, "kinds": list(kinds), "deps": list(deps), **more})


MANIFEST = {
    "nodes": {
        "model.shop.orders": {"resource_type": "model", "name": "orders", "config": {"schema": None}, "depends_on": {"nodes": ["source.shop.app.raw_orders"]}},
        "model.shop.paid": {"resource_type": "model", "name": "paid", "config": {"schema": "marts"}},
        "model.shop.own": {"resource_type": "model", "name": "own", "config": {"meta": {"dagster": {"asset_key": ["a", "b"]}}}},
        "model.shop.part": {"resource_type": "model", "name": "part", "config": {"materialized": "ephemeral"}},
        "test.shop.not_null_orders_id.1": {"resource_type": "test", "name": "not_null_orders_id", "attached_node": "model.shop.orders"},
    },
    "sources": {"source.shop.app.raw_orders": {"resource_type": "source", "source_name": "app", "name": "raw_orders"}},
}


def test_models_are_matched_to_their_assets():
    nodes = [asset("orders", ["dbt"]), asset("marts/paid", ["dbt", "duckdb"]), asset("a/b", ["dbt"]), asset("part", ["python"])]
    assert dbt_on_dagster.models_as_assets(MANIFEST, nodes) == {"model.shop.orders": "orders", "model.shop.paid": "marts/paid", "model.shop.own": "a/b"}


def test_a_renamed_asset_is_found_when_only_one_can_be_meant():
    assert dbt_on_dagster.models_as_assets(MANIFEST, [asset("wh/orders", ["dbt"])])["model.shop.orders"] == "wh/orders"
    assert "model.shop.orders" not in dbt_on_dagster.models_as_assets(MANIFEST, [asset("x/orders", ["dbt"]), asset("y/orders", ["dbt"])])


def test_a_second_dbt_project_gets_names_and_a_group_of_its_own():
    first = asset("orders", ["dbt"], component_attributes={"project": "{{ project_root }}/shop"})
    assert dbt_on_dagster.names_apart("marketing", MANIFEST, []) == {"group_name": "marketing"}
    both = dbt_on_dagster.names_apart("marketing", MANIFEST, [first])
    assert both["group_name"] == "marketing" and "'marketing/'" in both["key"]
    own_groups = {"nodes": {"model.x.a": {"resource_type": "model", "name": "a", "config": {"meta": {"dagster": {"group": "finance"}}}}}}
    assert dbt_on_dagster.names_apart("marketing", own_groups, []) == {}


def test_a_model_is_matched_to_the_step_of_its_own_dbt_project():
    nodes = [asset("orders", ["dbt"], component_attributes={"project": "{{ project_root }}/shop"}), asset("marketing/orders", ["dbt"], component_attributes={"project": "{{ project_root }}/marketing"})]
    assert dbt_on_dagster.models_as_assets(MANIFEST, nodes, "shop")["model.shop.orders"] == "orders"
    assert dbt_on_dagster.models_as_assets(MANIFEST, nodes, "marketing")["model.shop.orders"] == "marketing/orders"
    assert dbt_on_dagster.models_as_assets(MANIFEST, nodes[:1], "marketing") == {}  # not on the map yet


def test_a_model_is_credited_to_the_dbt_project_its_sql_is_in():
    from app.services.asset_introspection_service import dbt_project_made as made
    copy = "src/p/defs/.local_defs_state/DbtProjectComponent__shop_models__/project/models/marts/orders.sql"
    assert made(copy, "{{ project_root }}/shop_models") and made(copy, "/home/me/p/shop_models") and made(copy, {"project_dir": "{{ project_root }}/dbt/shop_models"})
    assert not made(copy, "{{ project_root }}/marketing_models") and not made(copy, None) and not made("", "shop_models")
    assert made("shop_models/models/orders.sql", "{{ project_root }}/shop_models") and not made("shop_models/models/orders.sql", "{{ project_root }}/models_of_ours")
    # Two dbt projects in one repository: Dagster keeps one copy of it.
    copy = "src/p/defs/.local_defs_state/DbtProjectComponent__https______github.com__acme__data.git__/project/dbt/shop/models/orders.sql"
    repo = {"repo_url": "https://github.com/acme/data.git"}
    assert made(copy, repo) and made(copy, {**repo, "repo_relative_path": "./dbt/shop"}) and not made(copy, {**repo, "repo_relative_path": "dbt/marketing"})
    assert not made(copy, {"repo_url": "https://github.com/acme/other.git"}) and not made(copy, "{{ project_root }}/shop_models")


def test_what_comes_before_and_after_dbt():
    nodes = [asset("orders", ["dbt"]), asset("app/raw_orders"), asset("report", deps=["orders"]), asset("other", deps=["report"])]
    before, after = dbt_on_dagster.around(MANIFEST, {"model.shop.orders": "orders"}, nodes)
    assert before == [{"asset_key": "app/raw_orders", "models": ["source.shop.app.raw_orders"]}]
    assert after == [{"asset_key": "report", "models": ["model.shop.orders"]}]


def test_a_source_nothing_here_loads_has_nothing_before_it():
    nodes = [asset("orders", ["dbt"]), asset("app/raw_orders", is_executable=False)]
    assert dbt_on_dagster.around(MANIFEST, {"model.shop.orders": "orders"}, nodes)[0] == []


def test_the_reason_of_each_broken_model():
    said = ("failed with exit code 1\n\nErrors parsed from dbt logs:\n\n2 of 9 ERROR creating sql view model main.pay .... [\x1b[31mERROR\x1b[0m in 0.05s]\n\n"
            "[\x1b[31mERROR\x1b[0m]: in model pay (models\\pay.sql)\n\n  Runtime Error in model pay (models\\pay.sql)\n  Binder Error: no column \"nope\"\n  \n  LINE 5: select nope")
    assert dbt_on_dagster.what_broke(said) == {"pay": 'Binder Error: no column "nope"\n\nLINE 5: select nope'}


def _records(tmp_path, assets, runs, failures=()):
    h = tmp_path / ".designer_dagster_home" / "history"
    (h / "runs").mkdir(parents=True)
    c = sqlite3.connect(h / "runs" / "index.db")
    c.execute("create table asset_keys (asset_key text, last_materialization text, last_run_id text, wipe_timestamp text)")
    c.executemany("insert into asset_keys values (?,?,?,null)", assets)
    c.commit(); c.close()
    c = sqlite3.connect(h / "runs.db")
    c.execute("create table runs (run_id text, status text, end_time real)")
    c.executemany("insert into runs values (?,?,?)", runs)
    c.commit(); c.close()
    for run, text in failures:
        c = sqlite3.connect(h / "runs" / f"{run}.db")
        c.execute("create table event_logs (event text, dagster_event_type text)")
        c.execute("insert into event_logs values (?, 'STEP_FAILURE')", (json.dumps({"dagster_event": {"event_specific_data": {"user_failure_data": {"description": text}}}}),))
        c.commit(); c.close()


def _made(at, run, took):
    return json.dumps({"event_log_entry": {"timestamp": at, "run_id": run, "dagster_event": {"event_specific_data": {"materialization": {"metadata_entries": [
        {"label": "Execution Duration", "entry_data": {"value": took}}]}}}}})


def test_last_runs_tell_broken_from_never_started(tmp_path):
    _records(tmp_path, [('["orders"]', _made(100.0, "r1", 0.25), "r2"), ('["pay"]', None, "r2"), ('["ok"]', _made(200.0, "r2", 1.0), "r2"), ('["else"]', None, None)],
             [("r1", "SUCCESS", 101.0), ("r2", "FAILURE", 210.0)], [("r2", "  Runtime Error in model pay (models/pay.sql)\n  no table\n")])
    r = dbt_on_dagster.last_runs(tmp_path, ["orders", "pay", "ok"])
    assert (r["ok"]["status"], r["ok"]["ms"]) == ("success", 1000)
    assert (r["pay"]["status"], r["pay"]["message"], r["pay"]["run_id"]) == ("error", "no table", "r2")
    assert r["orders"]["status"] == "skipped"


def test_the_newer_result_wins(tmp_path):
    _records(tmp_path, [('["orders"]', _made(100.0, "r1", 0.25), "r1")], [("r1", "SUCCESS", 101.0)])
    keys = {"model.shop.orders": "orders"}
    old = {"model.shop.orders": {"status": "error", "at": 50.0}}
    new = {"model.shop.orders": {"status": "error", "at": 500.0}}
    assert dbt_on_dagster.with_dagster(old, MANIFEST, keys, tmp_path)["model.shop.orders"]["status"] == "success"
    assert dbt_on_dagster.with_dagster(new, MANIFEST, keys, tmp_path)["model.shop.orders"]["status"] == "error"


def test_a_project_that_never_ran():
    assert dbt_on_dagster.with_dagster({}, MANIFEST, {}, __import__("pathlib").Path("nowhere")) == {}


def test_dbts_own_results_newest_first():
    a = {"metadata": {"generated_at": "2026-01-01T00:00:00Z"}, "results": [{"unique_id": "m", "status": "error"}]}
    b = {"metadata": {"generated_at": "2026-02-01T00:00:00.123456Z"}, "results": [{"unique_id": "m", "status": "success"}]}
    assert dbt_on_dagster.newest_results(b, a)["m"]["status"] == "success"


# ---- files -----------------------------------------------------------------

YML = """version: 2

models:
- name: orders  # one a customer placed
  columns:
  - name: id
    data_tests:
    - unique
"""


def test_a_description_keeps_the_rest_of_the_file(tmp_path):
    (tmp_path / "models").mkdir()
    f = tmp_path / "models" / "s.yml"
    f.write_text(YML, encoding="utf-8")
    node = {"name": "orders", "resource_type": "model", "patch_path": "shop://models/s.yml"}
    dbt_edit.change_model(tmp_path, node, description="One row per order.", columns={"id": "Its number.", "total": "What was paid, in €."},
                          tests=[("id", "not_null"), ("id", "unique"), ("total", "not_null")])
    text = f.read_text(encoding="utf-8")
    assert "# one a customer placed" in text and text.startswith("version: 2\n\nmodels:\n- name: orders")
    m = yaml.safe_load(text)["models"][0]
    assert m["description"] == "One row per order."
    assert m["columns"] == [{"name": "id", "description": "Its number.", "data_tests": ["unique", "not_null"]}, {"name": "total", "description": "What was paid, in €.", "tests": ["not_null"]}]


def test_a_seed_goes_under_seeds_next_to_its_file(tmp_path):
    f = dbt_edit.change_model(tmp_path, {"name": "countries", "resource_type": "seed", "original_file_path": "seeds\\countries.csv"}, description="Country names.")
    assert f == tmp_path / "seeds" / "schema.yml"
    assert yaml.safe_load(f.read_text(encoding="utf-8")) == {"version": 2, "seeds": [{"name": "countries", "description": "Country names."}]}


def test_a_change_dbt_cant_read_is_taken_back(tmp_path, monkeypatch):
    f, fresh = tmp_path / "s.yml", tmp_path / "new.yml"
    f.write_text("before", encoding="utf-8")
    monkeypatch.setattr(dbt_edit, "read_again", lambda *a: "Compilation Error")
    with pytest.raises(dbt_edit.DbtEditError, match="isn't saved"):
        dbt_edit.changing(tmp_path, tmp_path, [f, fresh], lambda: (f.write_text("after", encoding="utf-8"), fresh.write_text("x", encoding="utf-8")))
    assert f.read_text(encoding="utf-8") == "before" and not fresh.exists()


# ---- AI --------------------------------------------------------------------

NODE = {"unique_id": "model.shop.orders", "name": "orders", "raw_code": "select id, status from x", "columns": {"id": {"description": "Its number."}}, "description": ""}


def test_only_what_is_true_of_the_model_is_suggested():
    said = "```json\n" + json.dumps({"models": [{"name": "orders", "description": "One row per order.", "columns": {"id": "again", "status": "Where it is.", "made_up": "?"}, "tests": [
        {"kind": "not_null", "column": "id", "why": "it is the key"}, {"kind": "not_null", "column": "made_up"}, {"kind": "accepted_values", "column": "status", "values": []},
        {"kind": "relationships", "column": "id", "to_model": "nowhere", "to_field": "id"}, {"kind": "drop_table", "column": "id"}]}]}) + "\n```"
    (m,) = dbt_suggest.answer(said, [NODE], {}, ["orders"])
    assert m["description"] == "One row per order." and m["columns"] == {"status": "Where it is."}
    assert [(t["kind"], t["column"]) for t in m["tests"]] == [("not_null", "id")]


def test_an_answer_that_isnt_json_suggests_nothing():
    (m,) = dbt_suggest.answer("Sorry", [NODE], {}, [])
    assert (m["description"], m["columns"], m["tests"]) == ("", {}, [])


def test_names_the_settings_a_dbt_project_still_needs(tmp_path, monkeypatch):
    monkeypatch.delenv("SHOP_HOST", raising=False)
    monkeypatch.delenv("SHOP_PORT", raising=False)
    (tmp_path / ".env").write_text("SHOP_USER=ana\n", encoding="utf-8")
    shop = tmp_path / "shop"
    shop.mkdir()
    (shop / "profiles.yml").write_text("""host: "{{ env_var('SHOP_HOST') }}"\nuser: "{{ env_var('SHOP_USER') }}"\nport: "{{ env_var('SHOP_PORT', '5432') }}"\n""", encoding="utf-8")
    assert dbt_edit.missing_values(tmp_path, shop) == ["SHOP_HOST"]
