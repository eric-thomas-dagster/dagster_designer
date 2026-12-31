"""What agents know about tables, kept in a GitHub repository: read, changed there, and nobody's work lost."""
import asyncio
import base64
import hashlib

import httpx
import pytest
import yaml
from fastapi import HTTPException

from app.api import connections as api
from app.models.project import ComponentInstance, Project
from app.services import connections, plus_change, table_notes

ORDERS = """# Ask Kim before changing this
table: orders
description: One row for each order
grain: id  # never twice
hidden_columns: [card]
columns:
  id: {type: INTEGER}
"""


class Hub:
    """GitHub's API, for one repository."""

    def __init__(self, files):
        self.branches, self.commits, self.pulls, self.trees = {"main": dict(files)}, {}, [], {}
        self.commits["c0"] = dict(files)
        self.heads = {"main": "c0"}
        self.keys = set()

    def answer(self, r: httpx.Request) -> httpx.Response:
        import json
        self.keys.add(r.headers["authorization"])
        path, body = r.url.path.removeprefix("/repos/acme/notes"), json.loads(r.content) if r.content else {}
        if not r.url.path.startswith("/repos/acme/notes"):
            return httpx.Response(404, json={"message": "Not Found"})
        if path == "":
            return httpx.Response(200, json={"default_branch": "main"})
        if path.startswith("/git/ref/heads/"):
            sha = self.heads.get(path.removeprefix("/git/ref/heads/"))
            return httpx.Response(200, json={"object": {"sha": sha}}) if sha else httpx.Response(404, json={})
        if r.method == "GET" and path.startswith("/git/trees/"):
            files = self.commits[path.split("/")[-1]]
            return httpx.Response(200, json={"tree": [{"path": p, "type": "blob", "sha": hashlib.sha1(t.encode()).hexdigest()} for p, t in files.items()]})
        if path.startswith("/contents/"):
            text = self.commits[r.url.params["ref"]][path.removeprefix("/contents/")]
            return httpx.Response(200, json={"content": base64.b64encode(text.encode()).decode()})
        if r.method == "GET" and path.startswith("/git/commits/"):
            return httpx.Response(200, json={"tree": {"sha": path.split("/")[-1]}})
        if path == "/git/trees":
            files = dict(self.commits[body["base_tree"]])
            for t in body["tree"]:
                files.pop(t["path"], None) if t.get("sha", 1) is None else files.__setitem__(t["path"], t["content"])
            self.trees["t"] = files
            return httpx.Response(201, json={"sha": "t"})
        if path == "/git/commits":
            sha = f"c{len(self.commits)}"
            self.commits[sha] = self.trees[body["tree"]]
            return httpx.Response(201, json={"sha": sha})
        if path == "/git/refs":
            self.heads[body["ref"].removeprefix("refs/heads/")] = body["sha"]
            return httpx.Response(201, json={})
        if r.method == "PATCH":
            self.heads[path.removeprefix("/git/refs/heads/")] = body["sha"]
            return httpx.Response(200, json={})
        if path == "/pulls":
            self.pulls.append(body)
            return httpx.Response(201, json={"html_url": "https://github.com/acme/notes/pull/1"})
        raise AssertionError(f"{r.method} {path}")

    def now(self, branch="main"):
        return self.commits[self.heads[branch]]


@pytest.fixture()
def hub(monkeypatch):
    hub, real = Hub({"README.md": "Hello", "context/tables/orders.yaml": ORDERS, "context/tables/other.yaml": "table: crm.people\n",
                     "context/metrics/revenue.yaml": "name: Revenue\nsql: SELECT 1\nowner: finance\n", "elsewhere/tables/x.yaml": "table: x\n"}), httpx.AsyncClient
    monkeypatch.setattr(plus_change.httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(hub.answer), headers=k.get("headers")))
    return hub


def read(**kw):
    return asyncio.run(table_notes.read(**{"token": "k", "repo": "acme/notes", "branch": "", "path": "/context/", **kw}))


def save(before, **kw):
    given = {"tables": before["tables"], "metrics": before["metrics"], "gone": [], "version": before["version"], "pull_request": False, **kw}
    return asyncio.run(table_notes.save("k", "acme/notes", "", "context", **given))


def test_it_reads_the_folder_and_nothing_else(hub):
    found = read()
    assert [t["table"] for t in found["tables"]] == ["orders", "crm.people"] and found["branch"] == "main" and found["folder"] == "context"
    assert found["metrics"] == [{"name": "Revenue", "sql": "SELECT 1", "owner": "finance"}]
    assert hub.keys == {"Bearer k"}


def test_only_what_changed_is_written_and_comments_stay(hub):
    before = read()
    assert save(before)["files"] == 0 and len(hub.commits) == 1
    orders = {"table": "main.orders", "description": "One row for each paid order", "grain": "id", "columns": {"id": {"type": "INTEGER"}, "euros": {"type": "INTEGER"}}}
    new = {"table": "sales.Items sold", "description": "Größe", "columns": {}}
    done = save(before, tables=[orders, before["tables"][1], new], metrics=[*before["metrics"], {"name": "Orders / day", "sql": "SELECT 2"}])
    files = hub.now()
    assert done["files"] == 3 and done["version"] == read()["version"] != before["version"]
    text = files["context/tables/orders.yaml"]
    assert text.startswith("# Ask Kim before changing this") and "# never twice" in text and yaml.safe_load(text) == orders
    assert yaml.safe_load(files["context/tables/sales.Items_sold.yaml"]) == new and "Größe" in files["context/tables/sales.Items_sold.yaml"]
    assert yaml.safe_load(files["context/metrics/Orders_day.yaml"])["sql"] == "SELECT 2"
    assert files["README.md"] == "Hello" and files["context/metrics/revenue.yaml"].endswith("owner: finance\n")


def test_a_table_goes_only_when_it_was_unticked(hub):
    before = read()
    save(before, tables=[], metrics=[], gone=["main.orders"])
    assert sorted(hub.now()) == ["README.md", "context/tables/other.yaml", "elsewhere/tables/x.yaml"]


def test_a_change_by_somebody_else_is_not_overwritten(hub):
    before = read()
    save(before, metrics=[])
    with pytest.raises(plus_change.ChangeError, match="Somebody changed"):
        save(before, tables=[])
    assert "context/tables/orders.yaml" in hub.now()


def test_it_can_be_a_pull_request(hub):
    done = save(read(), metrics=[], pull_request=True)
    assert done["pull_request"].endswith("/pull/1") and hub.pulls[0]["base"] == "main"
    assert "context/metrics/revenue.yaml" in hub.now() and "context/metrics/revenue.yaml" not in hub.now(hub.pulls[0]["head"])


def test_what_cannot_be_read_is_said(hub):
    hub.commits["c0"] |= {"context/tables/bad.yaml": "a: [", "context/metrics/none.yaml": "x: 1\n"}
    problems = read()["problems"]
    assert "context/metrics/none.yaml has no 'name'." in problems and any(p.startswith("context/tables/bad.yaml can't be read") for p in problems)
    for wrong, said in (({"repo": "acme/other"}, "can't open acme/other"), ({"repo": "acme"}, "owner/name"), ({"branch": "gone"}, "no branch 'gone'"), ({"path": "../x"}, "Write the folder")):
        with pytest.raises(plus_change.ChangeError, match=said):
            read(**wrong)


def test_it_uses_the_key_of_the_connection_and_never_says_it(hub, monkeypatch, tmp_path):
    project = Project(id="p1", name="P", directory_name="p", is_imported=False)
    project.components = [ComponentInstance(id="gh", component_type="dagster_community_components.GithubResourceComponent", label="gh", attributes={"resource_key": "gh", "token_env_var": "NOTES_KEY"})]

    async def nothing(*a, **k):
        pass
    monkeypatch.setattr(api, "_project", lambda _: project)
    monkeypatch.setattr(connections, "learn_default_keys", nothing)
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda _: tmp_path)
    ask = api.TableNotesRequest(connection="gh", repository="acme/notes")
    with pytest.raises(HTTPException, match="NOTES_KEY is still empty"):
        asyncio.run(api.read_table_notes("p1", ask))
    (tmp_path / ".env").write_text("NOTES_KEY=very-secret\n", encoding="utf-8")
    found = asyncio.run(api.read_table_notes("p1", ask))
    assert found["token_env_var"] == "NOTES_KEY" and hub.keys == {"Bearer very-secret"} and "very-secret" not in str(found)
    with pytest.raises(HTTPException, match="isn't there any more"):
        asyncio.run(api.read_table_notes("p1", ask.model_copy(update={"connection": "none"})))
