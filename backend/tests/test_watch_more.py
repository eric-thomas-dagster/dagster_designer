"""Checks someone adds to a watched table: each passes on good data, fails on bad data and says itself back."""
import pytest
from tests.test_watch import ask, project_with, shop  # noqa: F401

from app.services import watch, watch_more


def answer(path, check):
    sql = watch_more.query_of("duckdb", "sales", "orders", check)
    import json
    import subprocess
    import sys

    from app.services import connections
    r = subprocess.run([sys.executable, "-X", "utf8", str(connections._SCRIPT)], capture_output=True, text=True, encoding="utf-8",
                       input=json.dumps({"kind": "duckdb", "connect": {"database": str(path)}, "what": "try", "inside": [sql]}))
    return json.loads(r.stdout.splitlines()[-1])["rows"][0]


OTHER = {"schema": "sales", "name": "Old Things", "column": "id"}
CASES = [
    ({"kind": "between", "column": "amount", "low": "0", "high": "1,000"}, {"kind": "between", "column": "amount", "high": 500}, "amount is between 0 and 1000"),
    ({"kind": "filled", "column": "note", "percent": 90}, {"kind": "filled", "column": "note", "percent": 5}, "note is blank in at most 90 percent of the rows"),
    ({"kind": "filled", "column": "order_id", "percent": 0}, {"kind": "filled", "column": "note", "percent": 0}, "order_id is never blank"),
    ({"kind": "unique", "column": "order_id"}, {"kind": "unique", "column": "Customer ID"}, "No two rows have the same order_id"),
    ({"kind": "values", "column": "status", "values": ["paid", "it's late"]}, {"kind": "values", "column": "status", "values": ["paid"]}, "status is always paid or it's late"),
    ({"kind": "found", "column": "order_id", "other": {"schema": "sales", "name": "orders", "column": "order_id"}}, {"kind": "found", "column": "order_id", "other": OTHER}, "order_id is always in orders"),
    ({"kind": "order", "column": "Customer ID", "second": "order_id"}, {"kind": "order", "column": "order_id", "second": "Customer ID"}, "Customer ID is never after order_id"),
    ({"kind": "usual", "time": "created_at", "percent": 50}, {"kind": "usual", "time": "created_at", "column": "amount", "percent": 10}, "The number of new rows in a week stays within 50 percent of usual"),
    ({"kind": "columns", "columns": ["order_id", "Customer ID"]}, {"kind": "columns", "columns": ["order_id", "gone"]}, "None of its 2 columns disappear"),
    ({"kind": "sql", "text": "No free orders: 100%", "sql": "SELECT * FROM sales.orders WHERE amount = 0;"}, {"kind": "sql", "text": "x", "sql": "SELECT 1 FROM sales.orders WHERE status LIKE 'pa%' -- all"}, "No free orders 100"),
]


@pytest.mark.parametrize("good, bad, text", CASES, ids=[c[0]["kind"] + c[0].get("column", "") for c in CASES])
def test_each_kind_passes_fails_and_says_itself_back(shop, good, bad, text):
    fine, wrong = (watch_more.build("duckdb", "sales", "orders", a) for a in (good, bad))
    assert watch.words(fine) == text
    assert answer(shop, fine) == {"found": 0} and watch_more.note(fine, 0) is None
    found = answer(shop, wrong)["found"]
    assert found > 0 and "would fail today" in watch_more.note(wrong, found)
    table = [{"schema": "sales", "name": "orders", "checks": [fine]}]
    settings = watch.settings_for(project_with({}), "My shop", "duckdb", table, "0 7 * * *", "UTC")
    back = watch.watched(project_with(settings), "My shop")
    again = watch.settings_for(project_with(settings), "My shop", "duckdb", back["tables"], "0 7 * * *", "UTC")
    assert again == settings
    assert watch.words(back["tables"][0]["checks"][0]) == text
    assert watch.sentences(project_with(settings)) == {("My_shop/sales/orders", fine["id"]): text}


@pytest.mark.parametrize("looks, right, wrong", [("email", "a.b@c.org", "a.b"), ("web", "https://a.b/c?d=1", "a.b"), ("phone", "+1 (555) 010-2030", "call me"), ("digits", "00123", "12a")])
def test_what_text_looks_like(shop, looks, right, wrong):
    duckdb = pytest.importorskip("duckdb")
    con = duckdb.connect(str(shop))
    check = watch_more.build("duckdb", "sales", "orders", {"kind": "looks", "column": "note", "looks": looks})
    con.execute("UPDATE sales.orders SET note = ? WHERE note IS NOT NULL", [right])
    assert con.execute(check["sql"]).fetchone() == (0,)
    con.execute("UPDATE sales.orders SET note = ? WHERE order_id = 5", [wrong])
    assert con.execute(check["sql"]).fetchone() == (1,)


@pytest.mark.parametrize("asked, why", [
    ({"kind": "between", "column": "amount"}, "Fill in the lowest"), ({"kind": "between", "column": "amount", "low": "NaN"}, "has to be a number"),
    ({"kind": "between", "column": "amount", "low": 5, "high": 1}, "higher than"), ({"kind": "between", "low": 5}, "Pick a column"),
    ({"kind": "filled", "column": "a", "percent": 101}, "between 0 and 100"), ({"kind": "values", "column": "a", "values": [" "]}, "at least one"),
    ({"kind": "found", "column": "a"}, "other table"), ({"kind": "order", "column": "a", "second": "a"}, "different"),
    ({"kind": "sql", "text": "x", "sql": "DROP TABLE a"}, "start with SELECT"), ({"kind": "sql", "text": "x", "sql": "SELECT 1; DROP TABLE a"}, "Only one query"),
    ({"kind": "sql", "sql": "SELECT 1"}, "few words"), ({"kind": "nope"}, "doesn't exist"),
])
def test_what_does_not_make_a_check_is_said_plainly(asked, why):
    with pytest.raises(watch_more.CannotCheck, match=why):
        watch_more.build("duckdb", "s", "t", asked)


def test_a_second_one_gets_its_own_name_and_a_broken_query_is_explained(shop):
    asked = {"kind": "sql", "text": "3 things", "sql": "SELECT nope FROM sales.orders"}
    check = watch_more.build("duckdb", "sales", "orders", asked, ["check_3_things"])
    assert check["id"] == "check_3_things_2"
    assert "nope" in answer(shop, check)["error"]


def test_values_chosen_before_are_not_replaced_by_what_is_in_the_data():
    fresh = [{"id": "known_values_in_status", "kind": "values", "column": "status", "values": ["lost", "paid"], "on": False}]
    saved = [{"id": "known_values_in_status", "kind": "values", "column": "status", "values": ["paid"], "on": True, "cron": "0 * * * *"}]
    assert watch.with_saved(fresh, saved) == saved
