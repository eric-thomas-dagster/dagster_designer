"""Showing a spreadsheet in the code editor."""
import datetime as dt

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from app.api import files
from app.main import app
from app.services import sheet_preview


@pytest.fixture
def book(tmp_path):
    b = Workbook()
    b.active.title = "Orders"
    for row in (["id", "day", "total"], [1, dt.datetime(2026, 12, 1), 5.0], [2, None, 7.25], [None, None, None]):
        b.active.append(row)
    b.create_sheet("Empty")
    long = b.create_sheet("Long")
    for i in range(300):
        long.append([i] * 70)
    b.save(tmp_path / "shop.xlsx")
    return tmp_path / "shop.xlsx"


def test_the_first_sheet_and_another(book):
    first = sheet_preview.preview(book)
    assert first["sheets"] == ["Orders", "Empty", "Long"] and first["total_rows"] == 3
    assert first["rows"] == [["id", "day", "total"], ["1", "2026-12-01", "5"], ["2", "", "7.25"]]
    assert sheet_preview.preview(book, "Empty")["rows"] == []
    long = sheet_preview.preview(book, "Long")
    assert len(long["rows"]) == 200 and long["total_rows"] == 300 and long["more_columns"] == 10


def test_what_cannot_be_shown(tmp_path):
    (tmp_path / "broken.xlsx").write_bytes(b"no")
    with pytest.raises(ValueError, match="couldn't be read"):
        sheet_preview.preview(tmp_path / "broken.xlsx")
    with pytest.raises(ValueError, match="can't be shown"):
        sheet_preview.preview(tmp_path / "a.xls")


def test_only_files_of_the_project(book, monkeypatch):
    (book.parent / "p").mkdir()
    monkeypatch.setattr(files.file_service, "_get_project_path", lambda i: book.parent if i == "all" else book.parent / "p")
    web = TestClient(app)
    assert web.get("/api/v1/files/sheet/all/shop.xlsx", params={"sheet": "Long"}).json()["sheet"] == "Long"
    assert web.get("/api/v1/files/sheet/p/..%2Fshop.xlsx").status_code in (400, 404)
    assert web.get("/api/v1/files/sheet/all/none.xlsx").status_code == 404


def test_the_tabs_and_columns_a_template_can_use(book, monkeypatch, tmp_path):
    (tmp_path / "people.csv").write_text("\ufeffName,E-mail\nA,b\n", encoding="utf-8")
    monkeypatch.setattr(files.file_service, "_get_project_path", lambda _: tmp_path)
    client = TestClient(app)
    ask = lambda path: client.get("/api/v1/files/tabs/p", params={"path": str(path)})  # noqa: E731
    tabs = ask(book).json()["tabs"]  # anywhere on this computer
    assert [t["name"] for t in tabs] == ["Orders", "Empty", "Long"] and tabs[0]["columns"] == ["id", "day", "total"] and tabs[1]["columns"] == [] and tabs[0]["text"] == []
    assert ask("people.csv").json()["tabs"] == [{"name": "", "columns": ["Name", "E-mail"], "text": ["Name", "E-mail"]}]
    assert ask("gone.xlsx").status_code == 404
    (tmp_path / "broken.xlsx").write_bytes(b"no")
    assert ask("broken.xlsx").status_code == 400


def test_damage_inside_a_file_is_said_in_plain_words(book, tmp_path):
    """Each of these was an "Internal Server Error"."""
    import zipfile
    broken = tmp_path / "cut.xlsx"
    with zipfile.ZipFile(book) as old, zipfile.ZipFile(broken, "w") as new:
        for name in old.namelist():
            new.writestr(name, old.read(name)[:-40] if name.endswith("sheet1.xml") else old.read(name))
    (tmp_path / "quote.csv").write_text('id,note\n1,"starts here\n' + "2,ok\n" * 50_000, encoding="utf-8")
    for read, name in ((sheet_preview.preview, "cut.xlsx"), (sheet_preview.tabs, "cut.xlsx"), (sheet_preview.tabs, "quote.csv")):
        with pytest.raises(ValueError, match="couldn't be read"):
            read(tmp_path / name)
