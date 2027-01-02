import pytest
import yaml

from app.services import agent_change, connection_change

FILE = """# where orders are
type: dagster_community_components.PostgresResourceComponent
attributes:
  resource_key: orders_db
  host: old.example.com   # the replica
  password_env_var: ORDERS_PASSWORD
---
type: shop.components.S3ResourceComponent
attributes:
  region: us-east-1
"""


def test_it_is_found_by_its_name_or_the_one_it_has_without():
    texts = {"other": "type: x.Step\nattributes: {asset_name: orders_db}\n", "a": FILE}
    assert connection_change.find(texts, "orders_db", {}) == ("a", 0)
    assert connection_change.find(texts, "s3_resource", {"S3ResourceComponent": "s3_resource"}) == ("a", 2)
    assert connection_change.find(texts, "nope", {"S3ResourceComponent": "s3_resource"}) is None


def test_a_search_server_is_what_makes_its_tool_server():
    texts = {"a": "type: x.Search\nattributes: {resource_key: docs, mcp_server_resource_key: docs_mcp}\n", "b": "type: x.Agent\nattributes: {mcp_server_resource_key: docs_mcp}\n"}
    assert connection_change.find(texts, "docs_mcp", {}) == ("a", 0)


def test_what_the_form_fills_in_by_itself_stays_out():
    fields = {"port": {"default": 5432}, "ssl": {"default": False}}
    got = connection_change.only_changed({"host": "a", "note": ""}, {"host": "b", "note": "", "port": 5432, "ssl": True, "user": "", "tags": []}, fields)
    assert got == {"host": "b", "note": "", "ssl": True}


def test_only_the_lines_that_change():
    for text in (FILE, FILE.replace("\n", "\r\n")):
        after = connection_change.with_settings(text, 0, {"resource_key": "orders_db", "host": "new.example.com", "password_env_var": "ORDERS_PASSWORD", "port": 5433})
        said = [line for line in agent_change.difference(text, after).splitlines() if line[0] in "+-"]
        assert said == ["-  host: old.example.com   # the replica", "+  host: new.example.com   # the replica", "+  port: 5433"]
        assert ("\r\n" in after) == ("\r\n" in text)
    assert list(yaml.safe_load_all(after))[1]["attributes"] == {"region": "us-east-1"}


def test_a_draft_has_the_file_as_it_will_be(monkeypatch):
    import asyncio

    from app.services import genie_service, plus_change, plus_live, promotion_service, dagster_plus_token

    class Repo:
        def __init__(self, name): ...
        async def __aenter__(self): return self
        async def __aexit__(self, *a): ...
        async def files(self, ref): return ["src/shop/defs/orders/defs.yaml", "src/shop/defs/orders/notes.md"]

    class Home:
        owner_repo, default_branch, defs_subdir = "me/shop", "main", "src/shop/defs"

    async def home(*a): return Home()
    async def branch(*a): return "main"
    files = {"orders": {"path": "src/shop/defs/orders/defs.yaml", "text": FILE, "doc": None}}
    async def steps(*a): return files
    async def manifest(): return {"components": [{"id": "postgres_resource", "category": "resource", "schema_url": "u", "component_type": "dagster_community_components.PostgresResourceComponent"}, {"id": "rows", "component_type": "dagster_community_components.RowsComponent"}]}
    async def schema(url): return {"attributes": {"port": {"default": 5432}}}
    for where, name, what in ((plus_change, "home_of", home), (plus_change, "GitHub", Repo), (promotion_service, "_resolve_target_git_branch", branch), (plus_live, "_steps", steps),
                              (genie_service, "fetch_manifest", manifest), (genie_service, "_fetch_schema", schema), (dagster_plus_token, "project_token", lambda p: "x")):
        monkeypatch.setattr(where, name, what)
    project = type("P", (), {"dagster_plus_org": "o", "dagster_plus_deployment": "prod", "dagster_plus_region": "us"})()
    now = asyncio.run(connection_change.look(project, "shop", "orders_db"))
    assert now["component"] == "postgres_resource" and now["attributes"]["host"] == "old.example.com"
    new = asyncio.run(connection_change.draft(project, "shop", "orders_db", {**now["attributes"], "host": "new.example.com", "port": 5432}))
    assert new["edit"] == {"path": "src/shop/defs/orders/defs.yaml", "before": FILE, "after": FILE.replace("old.example", "new.example")}
    for settings in (now["attributes"], {**now["attributes"], "port": 5432}):
        with pytest.raises(plus_change.ChangeError, match="Nothing was changed"):
            asyncio.run(connection_change.draft(project, "shop", "orders_db", settings))
    with pytest.raises(plus_change.ChangeError, match="written in Python"):
        asyncio.run(connection_change.look(project, "shop", "other"))

    # Anything else that is live goes the same way, and can be taken out.
    for path, text in {"raw": "type: dagster_community_components.RowsComponent\nattributes: {asset_name: raw, rows: 5}\n", "mine": "type: shop.Mine\nattributes: {asset_name: clean, upstream_asset_key: raw}\n"}.items():
        files[path] = {"path": f"src/shop/defs/{path}/defs.yaml", "text": text, "doc": None}
    own = asyncio.run(connection_change.look(project, "shop", "clean", "asset"))
    assert own["component"] is None and own["type"] == "shop.Mine"
    with pytest.raises(plus_change.ChangeError, match="mine still uses the name raw"):
        asyncio.run(connection_change.draft(project, "shop", "raw", {"asset_name": "raw2", "rows": 5}, "asset"))
    gone = asyncio.run(connection_change.removal(project, "shop", "clean", "asset"))
    assert gone["edit"]["files"] == [{"path": "src/shop/defs/mine/defs.yaml", "before": files["mine"]["text"], "after": None}]
    assert "Still used by mine" in asyncio.run(connection_change.removal(project, "shop", "raw", "asset"))["edit"]["why"]
