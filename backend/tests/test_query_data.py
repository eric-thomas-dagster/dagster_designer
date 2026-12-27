"""Claude's questions about a project's data: which tables there are, all dates together, and nothing but reading."""
import pickle

import pandas as pd
import pytest

from app.services import ask_data
from scripts import query_data


@pytest.fixture
def ask(tmp_path):
    def save(name, value):
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_bytes(pickle.dumps(value))
    save("sales/orders", pd.DataFrame({"day": pd.to_datetime(["2026-12-01", "2026-12-02", "2026-12-02"]), "amount": [1.0, 2.0, 9.0],
                                       "late": [True, False, True], "tags": [["a"], [], None]}))
    save("note/2026-12-01", '{"mood": "fine"}')
    save("note/2026-12-02", "Two were broken")
    save("odd", object)
    (tmp_path / "broken").write_bytes(b"no")
    names = ask_data.table_names(["sales/orders", "note", "odd", "broken", "never_ran"])
    return lambda sql=None, rows=50: query_data.main({"folder": str(tmp_path), "tables": names, "sql": sql, "rows": rows})


def test_it_lists_the_tables_with_their_columns(ask):
    out = ask()
    tables = {t["table"]: t for t in out["tables"]}
    assert set(tables) == {"sales_orders", "note"} and "broken" in out["could_not_open"]
    assert tables["sales_orders"]["rows"] == 3 and tables["sales_orders"]["for_example"]["day"] == "2026-12-01"
    assert set(tables["note"]["columns"]) == {"partition_date", "mood", "answer"}


def test_it_answers_over_every_row_and_date(ask):
    out = ask("select day, count(*) n, median(amount) m, sum(late) from Sales_Orders group by day order by day;")
    assert out == {"columns": ["day", "n", "m", "sum(late)"], "rows": [["2026-12-01", 1, 1.0, 1], ["2026-12-02", 2, 5.5, 1]], "row_count": 2}
    assert ask("with n as (select * from note) select partition_date from n where answer like '%broken%'")["rows"] == [["2026-12-02"]]
    cut = ask("select * from sales_orders", rows=1)
    assert len(cut["rows"]) == 1 and cut["row_count"] == 3


@pytest.mark.parametrize("sql", ["drop table note", "delete from note", "attach 'x.db' as x", "pragma table_info(note)", "create table t (a)",
                                 "select 1; select 2", "select * from never_ran", "select nope from note"])
def test_it_only_reads(ask, sql):
    assert "error" in ask(sql)


def test_a_query_without_an_end_is_stopped(ask, monkeypatch):
    monkeypatch.setattr(query_data, "MAX_SECONDS", 0.2)
    assert "more than" in ask("with recursive n(i) as (select 1 union all select i + 1 from n) select sum(i) from n")["error"]


def test_two_assets_with_one_name_stay_apart():
    assert ask_data.table_names(["a/b", "a_b"]) == {"a_b": "a/b", "a_b_2": "a_b"}
