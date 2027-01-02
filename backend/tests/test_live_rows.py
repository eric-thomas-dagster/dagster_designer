"""The first rows of a live table, read with a key from the sandbox."""
import asyncio
import json
import sqlite3
import subprocess
import sys
from types import SimpleNamespace

import pytest

from app.services import live_rows


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text("SHOP_DB=postgres://me:hunter2@db/shop\nFILE_DB=duckdb:///a.db\nBQ=bigquery://p\nTOKEN=abc\n")
    monkeypatch.setattr(live_rows, "_folder", lambda _: tmp_path)


def test_only_database_addresses_that_can_be_read_from_here(sandbox):
    assert live_rows.keys("p") == ["SHOP_DB"]


def test_a_password_never_shows_in_an_error(sandbox, monkeypatch):
    ran = []
    monkeypatch.setattr(live_rows.subprocess, "run", lambda command, **how: ran.append((command, how["input"])) or SimpleNamespace(stdout=json.dumps({"error": "no login with hunter2"}), stderr=""))
    with pytest.raises(ValueError, match="no login with …"):
        asyncio.run(live_rows.read("p", "sales.orders", "SHOP_DB"))
    command, said = ran[0]
    assert "psycopg2-binary" in command and not any("hunter2" in c for c in command)
    assert json.loads(said)["url"].startswith("postgresql+psycopg2://")
    with pytest.raises(ValueError, match="no database address"):
        asyncio.run(live_rows.read("p", "sales.orders", "TOKEN"))


def test_reads_the_first_rows_and_nothing_else(tmp_path):
    db = sqlite3.connect(tmp_path / "a.db")
    db.executescript("create table Orders (id int, paid real); insert into Orders values (1, 2.5), (2, null), (3, 1)")
    db.commit()
    ask = lambda table: json.loads(subprocess.run([sys.executable, str(live_rows.SCRIPT)], input=json.dumps({"url": f"sqlite:///{tmp_path}/a.db", "table": table, "limit": 2}), capture_output=True, text=True).stdout)  # noqa: E731
    assert ask("main.Orders")["data"] == [{"id": 1, "paid": 2.5}, {"id": 2, "paid": None}]
    assert "no such table" in ask('x"; drop table Orders; --')["error"]
    assert ask("Orders")["dtypes"] == {"id": "int64", "paid": "float64"}
