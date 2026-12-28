"""Which resources each asset of a Dagster+ deployment uses.

An asset's own `requiredResources` isn't enough. When two code locations define the same asset, Dagster+ answers with one of the two,
and the page a search server adds about itself doesn't say which resource it describes. The list of resources knows both."""
import json
import re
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


CONNECTIONS_QUERY = """
query DagsterPlusConnections {
  repositoriesOrError { __typename
    ... on RepositoryConnection { nodes { location { name }
      allTopLevelResourceDetails { name resourceType description configuredValues { key value type } nestedResources { name }
        assetKeysUsing { path } jobsOpsUsing { jobName } schedulesUsing sensorsUsing }
    } }
    ... on PythonError { message }
  }
}
"""


def _squashed(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", re.sub(r"\b(resource|connection)\b", "", text.lower()))


def service_names(catalog: dict[str, Any]) -> dict[str, str]:
    """{"duckdb": "DuckDB"}, from the connections in the library."""
    return {_squashed(c["name"]): re.sub(r"\s*(API\s+)?(Resource|Connection)$", "", c["name"])
            for c in catalog.get("components", []) if c.get("category") == "resource" and c.get("name")}


def _service(resource_type: str, names: dict[str, str]) -> str:
    """Whose it is, for people to read: "DuckDB" for dagster_duckdb.resource.DuckDBResource. "" when its class says nothing."""
    cls = resource_type.rsplit(".", 1)[-1]
    if "<" in cls or cls.startswith("_"):
        return ""
    bare = re.sub(r"Resource$", "", cls) or cls
    package = (re.search(r"components\.(?:[a-z_]+\.)*?([a-z0-9_]+)_resource\.component", resource_type) or [None, ""])[1]
    known = names.get(_squashed(bare)) or names.get(_squashed(package.replace("_", "")))
    return known or re.sub(r"(?<=[a-z0-9])(?=[A-Z][a-z])", " ", bare).replace("_", " ").strip()


def _keys(resource: dict[str, Any]) -> set[str]:
    """The names it reads its secrets from. What is typed into the code instead never leaves here: it can be a password."""
    out: set[str] = set()
    for v in resource.get("configuredValues") or []:
        value = _value(v["value"])
        if v.get("type") == "ENV_VAR" or v["key"].endswith("_env_var"):
            out |= {value} if isinstance(value, str) else set()
        elif v["key"] == "live_env_passthrough":
            out |= {x for x in value if isinstance(x, str)} if isinstance(value, list) else set()
    return {k for k in out if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k)}


def connections(data: dict[str, Any], secrets: list[dict[str, Any]] | None, names: dict[str, str]) -> list[dict[str, Any]]:
    """Every login, server and tool the deployment has loaded, with who uses it. IO managers are left out: they are where results
    go, not something a person connects. `secrets` are the saved keys, None when Dagster+ wouldn't tell; `names` are the
    library's names for services."""
    out = []
    for repo in (data.get("repositoriesOrError") or {}).get("nodes") or []:
        location = (repo.get("location") or {}).get("name") or ""
        saved = None if secrets is None else {s["secretName"] for s in secrets if not s.get("locationNames") or location in s["locationNames"]}
        inside: dict[str, set[str]] = {}
        for outer, inner in reaches({"repositoriesOrError": {"nodes": [repo]}}).items():
            for name in inner:
                inside.setdefault(name, set()).add(outer)
        here = {r["name"]: r for r in repo.get("allTopLevelResourceDetails") or []}
        for r in here.values():
            # A server an agent calls names what it searches in its settings, or the library named it after the lookup it is for.
            says = {v["key"]: _value(v["value"]) for v in r.get("configuredValues") or []}
            env = says.get("env") if isinstance(says.get("env"), dict) else {}
            asked = {(setting, env[variable]) for setting, variable in _ABOUT.values() if env.get(variable)}
            for other, o in here.items():
                its = {(v["key"], str(_value(v["value"]))) for v in o.get("configuredValues") or []}
                if other != r["name"] and (asked & its or r["name"] in (f"{other}_mcp", other.removesuffix("_search") if other.endswith("_search") else None)):
                    inside.setdefault(other, set()).add(r["name"])
        agents = tools({"repositoriesOrError": {"nodes": [repo]}})
        for r in repo.get("allTopLevelResourceDetails") or []:
            kind = r.get("resourceType") or ""
            if "iomanager" in kind.lower().replace("_", ""):
                continue
            out.append({
                "name": r["name"], "service": _service(kind, names), "about": "" if kind.rsplit(".", 1)[-1].startswith("_") else (r.get("description") or "").strip(), "code_location": location,
                "for_agents": r["name"] in agents,
                "keys": [{"name": k, "saved": None if saved is None else k in saved} for k in sorted(_keys(r))],
                "steps": sorted("/".join(k["path"]) for k in r.get("assetKeysUsing") or []),
                "pipelines": sorted({j["jobName"] for j in r.get("jobsOpsUsing") or [] if not j["jobName"].startswith("__")}),
                "automations": sorted({*(r.get("schedulesUsing") or []), *(r.get("sensorsUsing") or [])}),
                "inside": sorted(inside.get(r["name"], set())),
            })
    return sorted(out, key=lambda c: (c["code_location"].lower(), c["name"].lower()))
