"""The first rows and files shown for a step that hasn't run yet, from the path in its settings."""
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.models.project import Project
from app.services.project_service import project_service


@pytest.fixture
def sample(tmp_path, monkeypatch):
    monkeypatch.setattr(project_service, "projects_dir", tmp_path)
    monkeypatch.setattr(project_service, "get_project", lambda pid: Project(id="p", name="Shop", directory_name="shop"))
    (tmp_path / "shop" / "data").mkdir(parents=True)
    client = TestClient(app)
    return tmp_path / "shop" / "data", lambda kind, path: client.get(f"/api/v1/assets/p/sample-{kind}", params={"path": path}).json()


@pytest.mark.parametrize("name, sep", [("orders.csv", ","), ("orders.tsv", "\t")])
def test_a_file_in_the_projects_own_folder(sample, name, sep):
    data, ask = sample
    (data / name).write_text(f"zip{sep}city\n00123{sep}Oslo\n", encoding="utf-8")
    for path in (f"data/{name}", str(data / name)):
        assert ask("rows", path) == {"columns": ["zip", "city"], "rows": [{"zip": "00123", "city": "Oslo"}]}
    assert [f["name"] for f in ask("files", "data")["files"]] == [name]


def test_a_spreadsheet(sample):
    import pandas as pd
    data, ask = sample
    pd.DataFrame({"zip": ["00123"], 2026: [5]}).to_excel(data / "orders.xlsx", index=False)
    assert ask("rows", "data/orders.xlsx") == {"columns": ["zip", "2026"], "rows": [{"zip": "00123", "2026": 5}]}
    assert ask("rows", "data/none.xlsx")["error"]
