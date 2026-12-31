import asyncio

import httpx
import pytest

from app.services import web_service_tools as w
from app.services.connections import LookupProblem

SPEC = {"openapi": "3.0.1", "info": {"title": "Parcel API"}, "servers": [{"url": "/v2"}],
        "components": {"securitySchemes": {"token": {"type": "http", "scheme": "bearer"}}}, "security": [{"token": []}],
        "paths": {"/parcels/{id}": {"get": {"operationId": "getParcel", "summary": "Find a parcel. By its number."}, "delete": {"operationId": "dropParcel"}},
                  "/health": {"get": {"summary": "No name"}}}}


@pytest.fixture
def site(monkeypatch):
    pages, asked = {}, []

    def answer(request):
        asked.append(str(request.url))
        found = pages.get(str(request.url))
        return httpx.Response(404) if found is None else found if isinstance(found, httpx.Response) else httpx.Response(200, **({"json": found} if isinstance(found, dict) else {"text": found}))
    real = httpx.AsyncClient
    monkeypatch.setattr(w.httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(answer), **k))
    return pages, asked


def look(address):
    return asyncio.run(w.look(address))


def test_what_it_can_do_and_how_it_wants_its_key(site):
    site[0]["https://parcels.test/openapi.json"] = SPEC
    found = look("parcels.test/openapi.json")
    assert found["title"] == "Parcel API" and found["address"] is None
    assert found["can"] == [{"id": "getParcel", "text": "Find a parcel.", "looks": True, "old": False}, {"id": "dropParcel", "text": "DELETE /parcels/{id}", "looks": False, "old": False}]
    assert found["key"] == {"needed": True, "header": "Authorization", "prefix": "Bearer", "kind": "key"}


def test_the_documentation_page_will_do(site):
    pages, _ = site
    pages["https://parcels.test/docs/"] = '<html><script src="./swagger-initializer.js"></script></html>'
    pages["https://parcels.test/docs/swagger-initializer.js"] = 'SwaggerUIBundle({url: "../v2/openapi.yaml"})'
    pages["https://parcels.test/v2/openapi.yaml"] = "openapi: 3.1.0\ninfo: {title: P}\npaths: {/a: {get: {operationId: a}}}\n"
    found = look("https://parcels.test/docs/")
    assert found["url"] == "https://parcels.test/v2/openapi.yaml" and found["address"] == "https://parcels.test"
    assert not found["key"]["needed"]


def test_only_the_services_own_address_will_do(site):
    site[0]["https://parcels.test"] = "<html>Welcome</html>"
    site[0]["https://parcels.test/swagger.json"] = SPEC
    assert look("https://parcels.test")["url"] == "https://parcels.test/swagger.json"


def test_a_newer_description_wins_from_the_one_a_page_names(site):
    site[0]["https://parcels.test/"] = '<script>show("https://example.test/v2/swagger.json")</script>'
    site[0]["https://example.test/v2/swagger.json"] = {"swagger": "2.0"}
    site[0]["https://parcels.test/api/v3/openapi.json"] = SPEC
    assert look("https://parcels.test/")["url"] == "https://parcels.test/api/v3/openapi.json"


def test_saying_who_you_are_is_no_key():
    schemes = {"ua": {"type": "apiKey", "in": "header", "name": "User-Agent"}, "k": {"type": "apiKey", "in": "header", "name": "X-Key"}}
    assert not w.key_way({"components": {"securitySchemes": schemes}, "security": [{"ua": []}, {"k": []}]})["needed"]
    assert w.key_way({"components": {"securitySchemes": schemes}, "security": [{"k": []}]})["needed"]
    assert not w.key_way({"components": {"securitySchemes": schemes}, "security": [{}, {"k": []}]})["needed"]


@pytest.mark.parametrize("change, said", [
    ({"openapi": None, "swagger": "2.0"}, "older form"),
    ({"paths": {"/a": {"get": {}}}}, "nothing to choose"),
    ({"servers": [{"url": "https://{shop}.parcels.test"}]}, "different for every customer"),
    ({"components": {"securitySchemes": {"token": {"type": "apiKey", "in": "query", "name": "k"}}}}, "in the web address"),
])
def test_what_agents_cant_use_is_said(change, said):
    with pytest.raises(LookupProblem, match=said):
        w.about("https://parcels.test/openapi.json", {**SPEC, **change})


def test_nothing_there(site):
    with pytest.raises(LookupProblem, match="nothing at that address"):
        look("https://parcels.test/nope")
    site[0]["https://parcels.test/in"] = httpx.Response(401)
    with pytest.raises(LookupProblem, match="signed in"):
        look("https://parcels.test/in")
    site[0]["https://parcels.test/page"] = "<html></html>"
    with pytest.raises(LookupProblem, match="no description"):
        look("https://parcels.test/page")


def _settings(found, values, now=None, installed="0.10.333"):
    kept = {}
    def keep(name, value, old):
        kept[old or name] = value
        return old or name
    return w.settings(found, values, "parcels", now, installed, keep), kept


def test_only_what_was_ticked_is_allowed():
    found = w.about("https://parcels.test/openapi.json", SPEC)
    out, kept = _settings(found, {"tools": ["getParcel", "made_up"], "key": "Bearer abc"})
    assert out["mode"] == "mcp_server" and out["operation_ids"] == ["getParcel"] and out["mcp_server_resource_key"] == "parcels"
    assert out["api_key_env_var"] == "PARCELS_KEY" and kept == {"PARCELS_KEY": "abc"} and out["auth_prefix"] == "Bearer"
    with pytest.raises(LookupProblem, match="at least one"):  # an empty list would allow everything
        _settings(found, {"tools": ["made_up"]})


def test_a_saved_key_stays_with_its_service():
    found = w.about("https://parcels.test/openapi.json", SPEC)
    before, _ = _settings(found, {"tools": ["getParcel"], "key": "abc"})
    again, kept = _settings(found, {"tools": ["dropParcel"]}, {**before, "group_name": "mine"})
    assert again["api_key_env_var"] == "PARCELS_KEY" and again["group_name"] == "mine" and kept == {}
    other, _ = _settings({**found, "url": "https://elsewhere.test/openapi.json"}, {"tools": ["getParcel"]}, before)
    assert "api_key_env_var" not in other


def test_a_key_in_its_own_header_waits_for_the_library():
    spec = {**SPEC, "components": {"securitySchemes": {"ua": {"type": "apiKey", "in": "header", "name": "User-Agent"}, "k": {"type": "apiKey", "in": "header", "name": "X-Key"}}}, "security": []}
    found = w.about("https://parcels.test/openapi.json", spec)
    assert (found["key"]["header"], found["key"]["prefix"]) == ("X-Key", "")
    with pytest.raises(LookupProblem, match="0.10.333"):
        _settings(found, {"tools": ["getParcel"], "key": "abc"}, installed="0.10.332")
    out, _ = _settings(found, {"tools": ["getParcel"], "key": "abc"})
    assert (out["auth_header"], out["auth_prefix"]) == ("X-Key", "")
    assert "api_key_env_var" not in _settings(found, {"tools": ["getParcel"]}, installed="0.10.332")[0]


def test_a_user_name_and_password():
    assert w.secret("ann:secret", {"prefix": "Basic", "kind": "password"}) == "YW5uOnNlY3JldA=="


def test_in_words():
    said = w.in_words({"mcp_server_resource_key": "parcel_office", "spec_url": "https://parcels.test/a.json", "operation_ids": ["getParcel", "list_all", "a", "b"]})
    assert said == {"service": "Parcel office", "about": "parcels.test: get parcel, list all, a and 1 more"}


def test_where_the_description_is_kept_survives_saving():
    from app.api.templates_registry import merge_plan_attributes
    kept = {"defs_state": {"management_type": "LEGACY_CODE_SERVER_SNAPSHOTS"}}
    assert merge_plan_attributes("openapi_tool_server", kept, {"defs_state"}, {"defs_state": {"type": "string"}}) == (kept, [])


def test_a_key_that_is_here_already_is_used_by_its_name(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace as Some
    from app.api import connections as page, templates_registry
    from app.services.warehouse_recipe_service import read_env_file
    found = w.about("https://parcels.test/openapi.json", SPEC)
    step, saved = Some(id="parcels", component_type="x.OpenApiToolServerComponent", attributes={"mcp_server_resource_key": "parcels", "mode": "mcp_server"}), []
    async def give(value):
        return value
    monkeypatch.setattr(page, "_project", lambda _id: Some(id="p", components=[step]))
    monkeypatch.setattr(page, "_schema", lambda _c: give(({"category": "ai", "component_type": step.component_type}, {"attributes": {}})))
    monkeypatch.setattr(page, "_server", lambda *_a: give(step))
    monkeypatch.setattr(page.connections, "learn_default_keys", lambda _p: give(None))
    monkeypatch.setattr(page.project_service, "_get_project_dir", lambda _p: tmp_path)
    monkeypatch.setattr(page.library_versions, "installed_version", lambda _f: "0.10.333")
    monkeypatch.setattr(page.web_service_tools, "look", lambda _u: give(found))
    monkeypatch.setattr(templates_registry, "update_component_instance_attributes", lambda _i, r: give(saved.append(r.attributes)))
    save = lambda name: asyncio.run(page.save_connection("p", page.SaveRequest(component_id="web_service", step="parcels", values={
        "resource_key": "parcels", "url": found["url"], "tools": ["getParcel"], "key": {"variable": name}})))
    (tmp_path / ".env").write_text("PARCELS_KEY=abc\nOWN='Bearer abc'\n")
    save("PARCELS_KEY")
    assert saved[-1]["api_key_env_var"] == "PARCELS_KEY" and read_env_file(tmp_path)["PARCELS_KEY"] == "abc"
    save("OWN")  # "Bearer" is sent in front of it, so it can't be in the key as well
    assert saved[-1]["api_key_env_var"] == "PARCELS_KEY" and read_env_file(tmp_path)["OWN"] == "Bearer abc"
    with pytest.raises(page.HTTPException, match="GONE isn't saved"):
        save("GONE")
