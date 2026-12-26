"""Which resources each asset of a Dagster+ deployment uses.

An asset's own `requiredResources` isn't enough. When two code locations define the same asset, Dagster+ answers with one of the two,
and the page a search server adds about itself doesn't say which resource it describes. The list of resources knows both."""
import json
from typing import Any

RESOURCES_QUERY = """
query DagsterPlusResources {
  repositoriesOrError { ... on RepositoryConnection { nodes {
    allTopLevelResourceDetails { name resourceType configuredValues { key value } assetKeysUsing { path } nestedResources { name } }
  } } }
}
"""

# The tag on a search server's page -> (its setting, the variable its MCP server gets), both holding the tag's value.
_ABOUT = {
    "dagster-community/knowledge-search": ("knowledge_base", "KNOWLEDGE_SEARCH_KNOWLEDGE_BASE"),
    "dagster-community/knowledge-graph-search": ("graph_name", "KNOWLEDGE_GRAPH_SEARCH_GRAPH_NAME"),
    "dagster-community/hybrid-knowledge-search": ("knowledge_base", "HYBRID_KG_SEARCH_KNOWLEDGE_BASE"),
    "dagster-community/knowledge-graph-capture": ("graph_name", "KNOWLEDGE_GRAPH_CAPTURE_GRAPH_NAME"),
}


def _value(raw: Any) -> Any:
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return raw


def _described(asset: dict[str, Any], resources: list[dict[str, Any]]) -> set[str]:
    """The server a search tools page is about: the MCP server agents call, or the search itself when there is none."""
    for tag in asset.get("tags") or []:
        if tag.get("key") not in _ABOUT:
            continue
        setting, variable = _ABOUT[tag["key"]]
        servers, searches = set(), set()
        for r in resources:
            says = {v["key"]: _value(v["value"]) for v in r.get("configuredValues") or []}
            env = says.get("env")
            if isinstance(env, dict) and env.get(variable) == tag["value"]:
                servers.add(r["name"])
            elif says.get(setting) == tag["value"] or r["name"] == tag["value"]:
                searches.add(r["name"])
        return servers or searches
    return set()


def _all(data: dict[str, Any]) -> list[dict[str, Any]]:
    return [r for repo in (data.get("repositoriesOrError") or {}).get("nodes") or [] for r in repo.get("allTopLevelResourceDetails") or []]


def reaches(data: dict[str, Any]) -> dict[str, list[str]]:
    """{resource: what it uses in turn}: other resources, and for a search server the knowledge base or graph it looks in."""
    out: dict[str, set[str]] = {}
    for r in _all(data):
        env = next((_value(v["value"]) for v in r.get("configuredValues") or [] if v["key"] == "env"), None)
        found = {n["name"] for n in r.get("nestedResources") or []}
        if isinstance(env, dict):
            found |= {str(env[variable]) for _, variable in _ABOUT.values() if env.get(variable)}
        if found - {r["name"]}:
            out.setdefault(r["name"], set()).update(found - {r["name"]})
    return {name: sorted(found) for name, found in out.items()}


def tools(data: dict[str, Any]) -> set[str]:
    """The resources an agent calls as tools: MCP servers and skills. The rest are logins and settings."""
    return {r["name"] for r in _all(data) if any(w in (r.get("resourceType") or "").rsplit(".", 1)[-1].lower() for w in ("mcp", "skill"))}


def used_by_asset(assets: list[dict[str, Any]], data: dict[str, Any]) -> dict[str, list[str]]:
    """{asset key: the names of what it uses}. "io_manager" is on nearly every asset and says nothing."""
    resources = _all(data)
    found: dict[str, set[str]] = {}
    for r in resources:
        for key in r.get("assetKeysUsing") or []:
            found.setdefault("/".join(key["path"]), set()).add(r["name"])
    out = {}
    for asset in assets:
        key = "/".join((asset.get("assetKey") or {}).get("path") or [])
        own = {r["resourceKey"] for r in asset.get("requiredResources") or []} | found.get(key, set())
        out[key] = sorted((own or _described(asset, resources)) - {"io_manager"})
    return out
