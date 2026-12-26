"""What each live asset uses, also when Dagster+ doesn't say it on the asset itself."""
import json

from app.services.live_resources import reaches, used_by_asset


def _asset(name, uses=(), **tags):
    return {"assetKey": {"path": [name]}, "requiredResources": [{"resourceKey": u} for u in uses],
            "tags": [{"key": f"dagster-community/{k.replace('_', '-')}", "value": v} for k, v in tags.items()]}


def _resource(name, used_by=(), **settings):
    return {"name": name, "assetKeysUsing": [{"path": [u]} for u in used_by], "configuredValues": [{"key": k, "value": json.dumps(v)} for k, v in settings.items()]}


def _data(*locations):
    return {"repositoriesOrError": {"nodes": [{"allTopLevelResourceDetails": list(found)} for found in locations]}}


def test_an_asset_in_two_code_locations_has_the_resources_of_both():
    data = _data([_resource("docs_mcp", ["answer"]), _resource("github_mcp", ["answer"])], [_resource("docs_mcp", ["answer"]), _resource("slack", ["answer"])])
    assert used_by_asset([_asset("answer", ["docs_mcp", "slack", "io_manager"])], data) == {"answer": ["docs_mcp", "github_mcp", "slack"]}


def test_a_search_page_shows_the_server_it_is_about():
    data = _data([_resource("search", knowledge_base="docs_kb"), _resource("search_mcp", env={"KNOWLEDGE_SEARCH_KNOWLEDGE_BASE": "docs_kb"}),
                  _resource("other_mcp", env={"KNOWLEDGE_SEARCH_KNOWLEDGE_BASE": "other_kb"}), _resource("graph", graph_name="docs"), _resource("plain", knowledge_base="plain_kb")])
    assert used_by_asset([_asset("pages", knowledge_search="docs_kb"), _asset("graph_pages", knowledge_graph_search="docs"), _asset("plain_pages", knowledge_search="plain_kb"),
                          _asset("no_label", knowledge_search="search"), _asset("table")], data) == {
        "pages": ["search_mcp"], "graph_pages": ["graph"], "plain_pages": ["plain"], "no_label": ["search"], "table": []}


def test_what_a_resource_uses_in_turn():
    data = _data([_resource("search_mcp", env={"KNOWLEDGE_SEARCH_KNOWLEDGE_BASE": "docs_kb"}), {**_resource("bot"), "nestedResources": [{"name": "login"}]}, _resource("plain", env={"A": "b"})])
    assert reaches(data) == {"search_mcp": ["docs_kb"], "bot": ["login"]}


def test_what_the_asset_says_itself_wins_and_no_list_is_fine():
    data = _data([_resource("search_mcp", env={"KNOWLEDGE_SEARCH_KNOWLEDGE_BASE": "docs_kb"})])
    assert used_by_asset([_asset("pages", ["mine"], knowledge_search="docs_kb")], data) == {"pages": ["mine"]}
    assert used_by_asset([_asset("answer", ["docs_mcp"])], {}) == {"answer": ["docs_mcp"]}
