"""Watching a database: what is suggested, that the saved settings say the same thing back, and that the queries work."""
import datetime as dt
import json
import subprocess
import sys
from types import SimpleNamespace

import pytest

from app.services import connections, watch

NOW = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)


@pytest.fixture
def shop(tmp_path):
    duckdb = pytest.importorskip("duckdb")
    path = tmp_path / "shop.duckdb"
    con = duckdb.connect(str(path))
    con.execute('CREATE SCHEMA sales')
    con.execute('CREATE TABLE sales.orders(order_id INTEGER, "Customer ID" INTEGER, status VARCHAR, amount DOUBLE, created_at TIMESTAMP, note VARCHAR)')
    con.executemany('INSERT INTO sales.orders VALUES (?, ?, ?, ?, ?, ?)', [
        (i, i % 40, ["paid", "it's late"][i % 2], i * 1.5, NOW - dt.timedelta(hours=3 * (400 - i)), None if i % 5 else "x") for i in range(1, 401)])
    con.execute('CREATE TABLE sales."Old Things"(id INTEGER, updated_at TIMESTAMP)')
    con.executemany('INSERT INTO sales."Old Things" VALUES (?, ?)', [(i, NOW - dt.timedelta(days=40 + i)) for i in range(20)])
    con.execute('CREATE TABLE sales.nothing_yet(id INTEGER)')
    con.execute('CREATE VIEW sales.big AS SELECT * FROM sales.orders WHERE amount > 100')
    con.close()
    return path


def ask(path, what, inside=""):
    r = subprocess.run([sys.executable, "-X", "utf8", str(connections._SCRIPT)], capture_output=True, text=True, encoding="utf-8",
                       input=json.dumps({"kind": "duckdb", "connect": {"database": str(path)}, "what": what, "inside": inside}))
    answer = json.loads(r.stdout.splitlines()[-1])
    assert "error" not in answer, answer
    return {t["name"]: t for t in answer["rows"]}


def step(sid, kind, **attributes):
    return SimpleNamespace(id=sid, component_type=f"dagster_community_components.{kind}", attributes=attributes)


def project_with(settings):
    names = watch.step_names("My shop")
    return SimpleNamespace(components=[step("db", "DuckDBResourceComponent", resource_key="My shop"),
                                       *(step(names[part], watch._CLASSES[part], **s) for part, s in settings.items())])


def tables_of(path, *names):
    seen = ask(path, "profile", [{"schema": "sales", "name": n} for n in names])
    return [{"schema": "sales", "name": n, "checks": watch.suggest(seen[n])} for n in names]


def test_tables_and_views_with_their_size(shop):
    found = ask(shop, "overview")
    assert {n: (t["view"], t["rows"]) for n, t in found.items()} == {
        "orders": (False, 400), "Old Things": (False, 20), "nothing_yet": (False, 0), "big": (True, None)}


def test_suggestions_in_words(shop):
    orders, old, empty = tables_of(shop, "orders", "Old Things", "nothing_yet")
    on = [watch.words(c) for c in orders["checks"] if c["on"]]
    assert on == ["New rows arrive every day", "Has at least 200 rows", "order_id, Customer ID, status and amount are never blank",
                  "No two rows have the same order_id", "amount is never negative"]
    assert [watch.words(c) for c in orders["checks"] if not c["on"]] == ["status is always it's late or paid"]
    late = old["checks"][0]
    assert late["kind"] == "fresh" and not late["on"] and "40 days old" in late["note"]
    assert [(c["kind"], c["on"]) for c in empty["checks"]] == [("rows", False)]


def test_a_very_large_table_only_gets_the_cheap_checks(shop):
    seen = ask(shop, "profile", [{"schema": "sales", "name": "orders"}])["orders"]
    assert [c["kind"] for c in watch.suggest({**seen, "rows": 80_000_000}) if c["on"]] == ["fresh", "rows"]


def test_a_missing_table_does_not_hide_the_others(shop):
    found = ask(shop, "profile", [{"schema": "sales", "name": "gone"}, {"schema": "sales", "name": "orders"}])
    assert "error" in found["gone"] and found["orders"]["rows"] == 400


def test_the_settings_say_the_same_thing_back(shop):
    tables = tables_of(shop, "orders", "Old Things")
    for t in tables:
        for c in t["checks"]:
            c["on"] = True
    settings = watch.settings_for(project_with({}), "My shop", "duckdb", tables, "0 7 * * *", "Europe/Paris")
    assert [a["key"] for a in settings[watch.CATALOG]["assets"]] == ["My_shop/sales/orders", "My_shop/sales/Old_Things"]
    project = project_with(settings)
    again = watch.watched(project, "My shop")
    assert (again["cron"], again["timezone"]) == ("0 7 * * *", "Europe/Paris")
    said = [{watch.words({**c, "columns": [x for x in c["columns"] if x["on"]]} if "columns" in c else c) for c in t["checks"]} for t in tables]
    assert [{watch.words(c) for c in t["checks"]} for t in again["tables"]] == said
    assert watch.settings_for(project, "My shop", "duckdb", again["tables"], "0 7 * * *", "Europe/Paris")[watch.CHECKS]["assets"].keys() == settings[watch.CHECKS]["assets"].keys()
    assert watch.sentences(project)[("My_shop/sales/orders", "enough_rows")] == "Has at least 200 rows"


def test_each_query_passes_now_and_fails_when_the_data_goes_wrong(shop):
    tables = tables_of(shop, "orders")
    for c in tables[0]["checks"]:
        c["on"] = True
    entries = watch.settings_for(project_with({}), "My shop", "duckdb", tables, "0 7 * * *", "UTC")[watch.CHECKS]["assets"]["My_shop/sales/orders"]["custom_sql_check"]
    import duckdb
    con = duckdb.connect(str(shop))

    def passes():
        got = {e["name"]: con.execute(e["sql_query"]).fetchone()[0] for e in entries}
        return {n: v > 0 if n == "new_rows_arriving" else v == 0 for n, v in got.items()}
    assert set(passes().values()) == {True} and len(entries) == 3
    con.execute("INSERT INTO sales.orders VALUES (1, 1, 'lost', 1, NULL, NULL)")
    con.execute("UPDATE sales.orders SET created_at = created_at - INTERVAL '5 days'")
    assert set(passes().values()) == {False}


def test_names_that_need_quotes_keep_them():
    """Dagster reads a setting that is only a quoted name without its quotes."""
    check = {"id": "nothing_blank", "kind": "blank", "on": True, "columns": [{"name": n, "on": True} for n in ("id", "Full Name", 'x"y', "order")]}
    tables = [{"schema": "My Shop", "name": "Old Things", "checks": [check, {"id": "Net_Amount_not_negative", "kind": "positive", "column": "Net Amount", "on": True}]}]
    settings = watch.settings_for(project_with({}), "My shop", "postgresql", tables, "0 7 * * *", "UTC")
    made = settings[watch.CHECKS]["assets"]["My_shop/My_Shop/Old_Things"]
    assert made["null_check"][0]["columns"] == ["id", '"Old Things"."Full Name"', '"Old Things"."x""y"', '"Old Things"."order"']
    assert made["range_check"][0]["columns"][0]["column"] == '"Old Things"."Net Amount"'
    back = watch.watched(project_with(settings), "My shop")["tables"][0]["checks"]
    assert [c["name"] for c in back[0]["columns"]] == ["id", "Full Name", 'x"y', "order"] and back[1]["column"] == "Net Amount"


def test_a_date_and_a_time_say_the_same_wait_back():
    for kind, days in (("date", 1), ("date", 3), ("timestamp", 1), ("timestamp", 7)):
        table = {"columns": [{"name": "at", "type": kind}], "times": {"at": {"days": 20, "longest_wait": days, "hours_old": 1}}}
        check = watch._new_rows(table)
        back = watch._read_back(*watch._entry("duckdb", "s.t", check))
        assert watch.words(back) == watch.words(check)


def test_what_was_chosen_before_stays_chosen():
    saved = [{"id": "enough_rows", "kind": "rows", "min_rows": 7, "on": True}, {"id": "my_own", "kind": "kept", "on": True}]
    fresh = [{"id": "enough_rows", "kind": "rows", "min_rows": 200, "on": True}, {"id": "no_repeats_in_id", "kind": "unique", "column": "id", "on": True}]
    assert [(c["id"], c["on"], c.get("min_rows")) for c in watch.with_saved(fresh, saved)] == [("enough_rows", True, 7), ("no_repeats_in_id", False, None), ("my_own", True, None)]


def test_a_check_written_by_hand_is_kept_as_it_is(shop):
    settings = watch.settings_for(project_with({}), "My shop", "duckdb", tables_of(shop, "orders"), "0 7 * * *", "UTC")
    mine = {"name": "my_own", "sql_query": "SELECT 1", "comparison": "equals", "expected_result": 1}
    settings[watch.CHECKS]["assets"]["My_shop/sales/orders"]["custom_sql_check"].append(mine)
    project = project_with(settings)
    tables = watch.watched(project, "My shop")["tables"]
    after = watch.settings_for(project, "My shop", "duckdb", tables, "0 7 * * *", "UTC")
    assert mine in after[watch.CHECKS]["assets"]["My_shop/sales/orders"]["custom_sql_check"]


def test_two_tables_whose_names_look_the_same_get_their_own_asset():
    rows = [{"id": "enough_rows", "kind": "rows", "min_rows": 1, "on": True}]
    settings = watch.settings_for(project_with({}), "My shop", "postgresql", [{"schema": "s", "name": n, "checks": rows} for n in ("a b", "a_b")], "0 7 * * *", "UTC")
    assert [a["key"] for a in settings[watch.CATALOG]["assets"]] == ["My_shop/s/a_b", "My_shop/s/a_b_2"]
    assert settings[watch.CHECKS]["assets"]["My_shop/s/a_b"]["table_name"] == 's."a b"'


def test_no_checks_is_just_the_tables_and_no_tables_is_nothing():
    settings = watch.settings_for(project_with({}), "My shop", "snowflake", [{"schema": "PUBLIC", "name": "ORDERS", "view": True, "checks": []}], "0 7 * * *", "UTC")
    assert list(settings) == [watch.CATALOG] and settings[watch.CATALOG]["assets"][0]["kinds"] == ["snowflake", "view"]
    assert watch.settings_for(project_with({}), "My shop", "snowflake", [], "", "") == {}


def test_messages_follow_the_checks():
    alert = step("tell_me", "FailureAlertSensorComponent", checks=["a:x", "other:y"])
    only = step("tell_me_2", "FailureAlertSensorComponent", checks=["a:x"])
    project = SimpleNamespace(components=[alert, only])
    assert watch.alerts_after(project, ["a:x"], ["a:x", "a:z"])["tell_me"]["checks"] == ["other:y", "a:x", "a:z"]
    assert watch.alerts_after(project, ["a:x"], [])["tell_me_2"] is None
    assert watch.alerts_after(project, ["b:q"], ["b:r"]) == {}


def test_only_the_names_of_columns_are_read_for_an_agent(tmp_path):
    duckdb = pytest.importorskip("duckdb")
    con = duckdb.connect(str(tmp_path / "d.duckdb"))
    con.execute('CREATE SCHEMA s; CREATE TABLE s.orders (id INTEGER, "Total Paid" DOUBLE)')
    con.close()
    import importlib.util
    from pathlib import Path
    spec = importlib.util.spec_from_file_location("lists", Path(__file__).resolve().parents[1] / "scripts" / "list_database.py")
    lists = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(lists)
    assert lists.watch("duckdb", {"database": str(tmp_path / "d.duckdb")}, "columns_of", [{"schema": "s", "name": "orders"}, {"schema": "s", "name": "gone"}]) == [
        {"schema": "s", "name": "orders", "columns": [{"name": "id", "type": "integer"}, {"name": "Total Paid", "type": "double"}]},
        {"schema": "s", "name": "gone", "columns": []}]
