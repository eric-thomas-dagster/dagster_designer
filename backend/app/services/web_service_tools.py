"""Reading a web service's description (OpenAPI), so an agent can be given some of what it can do.

Whatever address people have works: the description itself, or a documentation page that shows it. What is saved is the
library's `openapi_tool_server`, with only the chosen operations.
"""
import asyncio
import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx
import yaml

from . import library_versions
from .connections import LookupProblem

COMPONENT = "openapi_tool_server"
METHODS = ("get", "head", "post", "put", "patch", "delete")
LOOKS = {"get", "head"}
# Earlier versions put "Bearer" in front of every key an agent sends.
PLAIN_KEY_SINCE = "0.10.333"
TOO_BIG = 20_000_000
# Where services usually keep it, for an address that is only the service's own.
_USUAL = ("openapi.json", "openapi.yaml", "swagger.json", "swagger/v1/swagger.json", "v3/api-docs", "api/openapi.json", "docs/openapi.json", "api-docs", "api/v3/openapi.json")
_NAMED = re.compile(r"""["']([^"'\s<>]*(?:openapi|swagger|api-docs)[^"'\s<>]*|[^"'\s<>]+\.(?:json|ya?ml))["']""", re.I)
_SCRIPT = re.compile(r"""<script[^>]+src=["']([^"']*(?:initializer|index|config)[^"']*\.js)["']""", re.I)
_NOT_ONE = re.compile(r"\.(css|js|png|svg|ico|html?|map)(\?|$)", re.I)


def _parsed(text: str) -> dict[str, Any] | None:
    """The description in `text`, or None when it is something else, such as a web page."""
    if text.lstrip()[:1] == "<":
        return None
    try:
        found = json.loads(text)
    except ValueError:
        try:
            found = yaml.load(text, Loader=getattr(yaml, "CSafeLoader", yaml.SafeLoader))
        except (yaml.YAMLError, ValueError):
            return None
    return found if isinstance(found, dict) and (found.get("openapi") or found.get("swagger")) else None


async def _get(client: httpx.AsyncClient, url: str) -> tuple[str, str]:
    """(where it ended up, the text)"""
    r = await client.get(url)
    r.raise_for_status()
    if len(r.content) > TOO_BIG:
        raise LookupProblem("That description is too big to read.")
    return str(r.url), r.text


async def _first(client: httpx.AsyncClient, urls: list[str]) -> tuple[str, dict[str, Any]] | None:
    async def one(url: str) -> tuple[str, dict[str, Any]] | None:
        try:
            _where, text = await _get(client, url)
        except (httpx.HTTPError, httpx.InvalidURL, LookupProblem):
            return None
        found = _parsed(text)
        return (url, found) if found else None
    return _newest([f for f in await asyncio.gather(*(one(u) for u in urls)) if f])


def _newest(found: list[tuple[str, dict[str, Any]]]) -> tuple[str, dict[str, Any]] | None:
    """The first one agents can use. A page can name an older description too, or only an example's."""
    return next((f for f in found if f[1].get("openapi")), None) or next(iter(found), None)


async def _inside(client: httpx.AsyncClient, page: str, text: str) -> tuple[str, dict[str, Any]] | None:
    """The description a documentation page shows."""
    async def script(url: str) -> str:
        try:
            return (await _get(client, url))[1]
        except (httpx.HTTPError, httpx.InvalidURL, LookupProblem):
            return ""
    texts = [text, *await asyncio.gather(*(script(urljoin(page, s)) for s in _SCRIPT.findall(text)[:4]))]
    named = [urljoin(page, u) for t in texts for u in _NAMED.findall(t) if not _NOT_ONE.search(u)]
    base, top = page if page.endswith("/") else page + "/", urljoin(page, "/")
    usual = [urljoin(b, u) for b in dict.fromkeys((base, top)) for u in _USUAL]
    urls = [u for u in dict.fromkeys(named) if u.startswith(("https://", "http://"))][:12]
    shown = await _first(client, urls)
    if shown and shown[1].get("openapi"):
        return shown
    kept = await _first(client, [u for u in dict.fromkeys(usual) if u not in urls])
    return _newest([f for f in (shown, kept) if f])


async def _fetch(address: str) -> tuple[str, dict[str, Any]]:
    async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
        try:
            where, text = await _get(client, address)
        except httpx.HTTPStatusError as e:
            code = e.response.status_code
            if code == 404:
                found = await _inside(client, address, "")
                if found:
                    return found
            raise LookupProblem("There is nothing at that address." if code == 404 else
                                f"{urlsplit(address).hostname} didn't show it ({code})." + (" It may only be there for people who are signed in." if code in (401, 403) else "")) from e
        except (httpx.HTTPError, httpx.InvalidURL) as e:
            raise LookupProblem(f"{urlsplit(address).hostname or 'That address'} didn't answer. Check the address.") from e
        spec = _parsed(text)
        if spec:
            return address, spec
        found = await _inside(client, where, text)
    if not found:
        raise LookupProblem("There is no description of a web service there. Look for “OpenAPI” or “Swagger” in the service's help pages, and use the address of that file.")
    return found


def _schemes(spec: dict[str, Any]) -> tuple[list[dict[str, Any]], bool]:
    """(how it can be told who is asking, the ones it asks for everywhere first; whether every request needs one)"""
    all_of = {n: s for n, s in ((spec.get("components") or {}).get("securitySchemes") or {}).items()
              if isinstance(s, dict) and str(s.get("name")).lower() != "user-agent"}  # that only says which program is asking
    ways = [n for n in spec.get("security") or [] if isinstance(n, dict)]
    first = [name for way in ways for name in way]
    return [all_of[n] for n in dict.fromkeys([*first, *all_of]) if n in all_of], bool(ways) and all(any(n in all_of for n in way) for way in ways)


def key_way(spec: dict[str, Any]) -> dict[str, Any]:
    """{needed, header, prefix, kind}: how the key is sent. `needed` is whether every request asks for one."""
    schemes, needed = _schemes(spec)
    for s in schemes:
        kind, how = s.get("type"), str(s.get("scheme") or "").lower()
        if kind == "http" and how == "basic":
            return {"needed": needed, "header": "Authorization", "prefix": "Basic", "kind": "password"}
        if kind in ("oauth2", "openIdConnect") or (kind == "http" and how == "bearer"):
            return {"needed": needed, "header": "Authorization", "prefix": "Bearer", "kind": "key"}
        if kind == "apiKey" and s.get("in") == "header":
            return {"needed": needed, "header": str(s.get("name")), "prefix": "", "kind": "key"}
    if schemes:
        return {"needed": needed, "header": None, "prefix": None, "kind": "unsupported"}
    return {"needed": False, "header": "Authorization", "prefix": "Bearer", "kind": "key"}


def _words(op: dict[str, Any], method: str, path: str) -> str:
    said = str(op.get("summary") or op.get("description") or "").strip()
    first = re.split(r"(?<=[.!?])\s|\n", said)[0].strip()
    return first[:200] or f"{method.upper()} {path}"


def operations(spec: dict[str, Any]) -> list[dict[str, Any]]:
    """What it can do. Without an operationId there is no way to allow one and not the others, so those are left out."""
    out: dict[str, dict[str, Any]] = {}
    for path, item in (spec.get("paths") or {}).items():
        for method in METHODS if isinstance(item, dict) else ():
            op = item.get(method)
            if isinstance(op, dict) and op.get("operationId"):
                name = str(op["operationId"])
                out.setdefault(name, {"id": name, "text": _words(op, method, path), "looks": method in LOOKS, "old": bool(op.get("deprecated"))})
    return list(out.values())


def about(url: str, spec: dict[str, Any]) -> dict[str, Any]:
    """What the form shows of a description. Says why when the library's part can't work with it."""
    if not str(spec.get("openapi") or "").startswith("3"):
        raise LookupProblem("Its description is in an older form (Swagger 2) that agents can't use. Look for one that says OpenAPI 3.")
    can = operations(spec)
    if not can:
        raise LookupProblem("Its description doesn't give names to what it can do, so there is nothing to choose from.")
    server = next((str(s["url"]) for s in spec.get("servers") or [] if isinstance(s, dict) and s.get("url")), "")
    if "{" in server:
        raise LookupProblem(f"Its address is different for every customer ({server}), and its description doesn't say yours. That can't be filled in here yet.")
    key = key_way(spec)
    if key["kind"] == "unsupported" and key["needed"]:
        raise LookupProblem("It wants its key in the web address, which agents can't do safely.")
    return {"url": url, "title": str((spec.get("info") or {}).get("title") or urlsplit(url).hostname), "host": urlsplit(urljoin(url, server or "/")).hostname,
            "address": None if server else urljoin(url, "/").rstrip("/"), "can": can, "key": key}


async def look(address: str) -> dict[str, Any]:
    address = address.strip()
    if address and "://" not in address:
        address = f"https://{address}"
    if not re.match(r"https?://[^\s/]+", address):
        raise LookupProblem("The web address has to start with https:// or http://.")
    url, spec = await _fetch(address)
    return await asyncio.to_thread(about, url, spec)


def settings(found: dict[str, Any], values: dict[str, Any], key: str, now: dict[str, Any] | None, installed: str | None, keep: Any) -> dict[str, Any]:
    """The library part's settings. `keep(name, value, old name)` saves a value in `.env` and returns the name it got."""
    there = {o["id"] for o in found["can"]}
    chosen = [t for t in values.get("tools") or [] if t in there]
    if not chosen:
        raise LookupProblem("Choose at least one thing agents may do.")
    now, way = now or {}, found["key"]
    typed = " ".join(str(values.get("key") or "").split())
    same = now.get("spec_url") == found["url"]  # a key is only for the service it was given for
    has_key = bool(typed or (same and now.get("api_key_env_var")))
    if has_key and way["kind"] == "unsupported":
        raise LookupProblem("It wants its key in the web address, which agents can't do safely.")
    if has_key and way["prefix"] == "" and library_versions.is_newer(PLAIN_KEY_SINCE, installed):
        raise LookupProblem(f"The key of this service needs dagster-community-components {PLAIN_KEY_SINCE} or later. Upgrade it first, under Packages.")
    ours = {"mode", "spec_url", "spec_path", "operation_ids", "server_name", "resource_key", "inspection_asset_name", "mcp_server_resource_key", "validate_output",
            "api_key_env_var", "auth_header", "auth_prefix", "api_base_url_env_var", "defs_state"}
    out = {k: v for k, v in now.items() if k not in ours}
    out.update(mode="mcp_server", spec_url=found["url"], operation_ids=chosen, server_name=key, resource_key=f"{key}_service", inspection_asset_name=f"{key}_tools",
               mcp_server_resource_key=key, validate_output=False,  # answers often differ a little from what was promised
               # Read again whenever the project starts, also on Dagster+, so nothing has to be prepared before publishing.
               defs_state=now.get("defs_state") or {"management_type": "LEGACY_CODE_SERVER_SNAPSHOTS"})
    if found["address"]:
        out["api_base_url_env_var"] = keep(f"{key}_address".upper(), found["address"], now.get("api_base_url_env_var") if same else None)
    if has_key:
        old = now.get("api_key_env_var") if same else None
        out["api_key_env_var"] = keep(f"{key}_key".upper(), secret(typed, way), old) if typed else old
        out.update(auth_header=way["header"], auth_prefix=way["prefix"])
    return out


def secret(typed: str, way: dict[str, Any]) -> str:
    """What goes behind the prefix. A user name and password are sent together, encoded."""
    import base64
    if way["prefix"] and typed.lower().startswith(way["prefix"].lower() + " "):
        typed = typed.split(" ", 1)[1]
    if way["kind"] == "password" and ":" in typed:
        return base64.b64encode(typed.encode()).decode()
    return typed


def in_words(attributes: dict[str, Any]) -> dict[str, str]:
    """What to call it in lists, and one line on what it may do."""
    name = str(attributes.get("mcp_server_resource_key") or "").replace("_", " ").strip()
    can = [re.sub(r"(?<=[a-z0-9])(?=[A-Z])|[_\-./]+", " ", str(o)).strip().lower() for o in attributes.get("operation_ids") or []]
    where = urlsplit(str(attributes.get("spec_url") or "")).hostname or Path(str(attributes.get("spec_path") or "")).name
    more = f" and {len(can) - 3} more" if len(can) > 3 else ""
    return {"service": name.capitalize() or "Web service", "about": f"{where}: {', '.join(can[:3])}{more}" if can else f"Everything {where} can do"}
