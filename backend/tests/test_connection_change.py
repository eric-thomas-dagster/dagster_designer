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
