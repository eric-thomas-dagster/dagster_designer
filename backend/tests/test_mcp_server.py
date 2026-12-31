"""The MCP endpoint: both protocol eras, who may connect, and what the tools let through."""
import asyncio
import json
import subprocess
import sys
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.api import mcp_server
from app.main import app
from app.services import mcp_tools, project_watcher, sample_data
from app.services.mcp_protocol import MODERN

URL = "/api/v1/mcp"
META = {"_meta": {"io.modelcontextprotocol/protocolVersion": MODERN}}


@pytest.fixture
def client():
    return TestClient(app, base_url="http://127.0.0.1:8000")


def rpc(client, method, params=None, headers=None, **extra):
    return client.post(URL, json={"jsonrpc": "2.0", "id": 7, "method": method, "params": params or {}, **extra}, headers=headers or {})


def modern(method, name=None):
    return {"MCP-Protocol-Version": MODERN, "Mcp-Method": method, **({"Mcp-Name": name} if name else {})}


def test_earlier_clients_start_with_initialize(client):
    r = rpc(client, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}).json()
    assert r["id"] == 7 and r["result"]["protocolVersion"] == "2025-06-18"
    assert client.post(URL, json={"jsonrpc": "2.0", "method": "notifications/initialized"}).status_code == 202
    tools = rpc(client, "tools/list").json()["result"]["tools"]
    assert {"add_steps", "run_project", "make_test_data"} <= {t["name"] for t in tools}
    assert client.get(URL).status_code == 405


def test_current_clients_need_no_handshake(client):
    found = rpc(client, "server/discover", META, modern("server/discover")).json()["result"]
    assert found["resultType"] == "complete" and MODERN in found["supportedVersions"] and found["ttlMs"] and found["cacheScope"]
    listed = rpc(client, "tools/list", META, modern("tools/list")).json()["result"]
    assert listed["resultType"] == "complete" and listed["tools"]


@pytest.mark.parametrize("headers, version, status, code", [
    ({}, MODERN, 400, -32020),
    (modern("ping"), MODERN, 400, -32020),
    ({"MCP-Protocol-Version": "1900-01-01"}, "1900-01-01", 400, -32022),
])
def test_current_clients_with_wrong_headers_are_refused(client, headers, version, status, code):
    r = rpc(client, "tools/list", {"_meta": {"io.modelcontextprotocol/protocolVersion": version}}, headers)
    assert r.status_code == status and r.json()["error"]["code"] == code


def test_web_pages_cannot_connect(client):
    assert rpc(client, "ping", headers={"Origin": "https://evil.example"}).status_code == 403
    assert rpc(client, "ping", headers={"Host": "evil.example:8000"}).status_code == 403
    assert client.post(URL + "/connect-claude-desktop", headers={"Origin": "https://evil.example"}).status_code == 403
    assert rpc(client, "ping", headers={"Origin": "http://localhost:5173"}).status_code == 200


def test_a_wrong_argument_comes_back_as_something_to_fix(client):
    r = rpc(client, "tools/call", {"name": "get_component", "arguments": {"component": "x"}}).json()["result"]
    assert r["isError"] and "'component_id' is required" in r["content"][0]["text"]


def test_a_list_with_the_wrong_things_in_it_comes_back_as_something_to_fix(client):
    for tool, args, says in [("run_project", {"project": "x", "assets": [{"asset": "orders"}]}, "'assets' must be a list of strings"),
                             ("bring_claude_tasks", {"tasks": ["Morning note"]}, "'tasks' must be a list of objects")]:
        r = rpc(client, "tools/call", {"name": tool, "arguments": args}).json()["result"]
        assert r["isError"] and says in r["content"][0]["text"]


def test_the_rarer_word_decides_the_search():
    items = [{"id": "salesforce_ingestion", "name": "Salesforce Ingestion", "description": "Load data"},
             {"id": "load_data", "name": "Load Data", "description": "Load data from anywhere"},
             *({"id": f"load_{i}", "name": f"Load {i}", "description": "data"} for i in range(20))]
    assert mcp_tools.rank(items, "load data from salesforce")[0]["id"] == "salesforce_ingestion"
    assert mcp_tools.rank(items, "zzz") == []


def test_secrets_stay_here_but_their_names_are_shown():
    shown = mcp_tools.without_secrets({
        "api_key": "abc", "password": "p", "api_key_env_var": "MY_KEY", "token": "{{ env.T }}", "primary_key": "order_id",
        "upstream_asset_key": "orders", "url": "postgresql://bob:pw@h/db", "nested": {"client_secret": "s"}, "max_tokens": 5})
    assert shown == {
        "api_key": "(hidden)", "password": "(hidden)", "api_key_env_var": "MY_KEY", "token": "{{ env.T }}", "primary_key": "order_id",
        "upstream_asset_key": "orders", "url": "postgresql://bob:(hidden)@h/db", "nested": {"client_secret": "(hidden)"}, "max_tokens": 5}
    assert mcp_tools.env_names({"api_key_env_var": "A", "u": "{{ env.B }}/${C}", "v": ["{{ env('D') }}"]}) == {"A", "B", "C", "D"}


def test_settings_are_checked_before_anything_is_touched():
    schema = {"attributes": {"asset_name": {"type": "string", "required": True}, "nrows": {"type": "integer"}}}
    bad = "\n".join(mcp_tools.setting_problems("c", schema, {"nrow": 1, "nrows": "x"}))
    assert "needs asset_name" in bad and "no setting called nrow" in bad and "nrows" in bad
    assert not mcp_tools.setting_problems("c", schema, {"asset_name": "a", "nrows": "{{ env.N }}"})
    assert not mcp_tools.setting_problems("c", schema, {"nrows": 3}, partial=True)


def test_a_slow_job_can_be_picked_up_again(monkeypatch):
    monkeypatch.setattr(mcp_tools, "WAIT_SECONDS", 0.05)

    async def go():
        async def slow():
            await asyncio.sleep(0.12)
            return {"ok": True}
        first = await mcp_tools._wait(mcp_tools._start("Running", "p1", slow()))
        assert first["status"] == "still working" and not project_watcher.is_quiet("other") and project_watcher.is_quiet("p1")
        while (r := await mcp_tools.check_job(first["job_id"])).get("status"):
            pass
        assert r == {"ok": True}
    asyncio.run(go())


def test_sample_rows_repeat_and_follow_the_request():
    cols = [{"name": "id", "kind": "id"}, {"name": "status", "kind": "choice", "values": ["a", "b"]},
            {"name": "day", "kind": "date", "start": "2025-03-01", "end": "2025-03-05"}, {"name": "note", "kind": "text", "blank_percent": 100}]
    rows = sample_data.make_rows(cols, 50)
    assert rows == sample_data.make_rows(cols, 50) and [r["id"] for r in rows] == list(range(1, 51))
    assert {r["status"] for r in rows} == {"a", "b"} and all("2025-03-01" <= r["day"] <= "2025-03-05" and r["note"] is None for r in rows)
    with pytest.raises(ValueError, match="list of values"):
        sample_data.make_rows([{"name": "x", "kind": "choice"}], 5)


def test_test_data_stays_in_the_project(monkeypatch, tmp_path):
    monkeypatch.setattr(mcp_tools, "_project", lambda ref: SimpleNamespace(id="p"))
    monkeypatch.setattr(mcp_tools.project_service, "_get_project_dir", lambda p: tmp_path)
    cols = [{"name": "n", "kind": "name"}]
    for bad in ("../x.csv", "a/b.csv", "x.py", "..csv"):
        with pytest.raises(mcp_tools.ToolError):
            asyncio.run(mcp_tools.make_test_data("p", bad, cols))
    asyncio.run(mcp_tools.make_test_data("p", "x.csv", cols, 3))
    assert len((tmp_path / "data/x.csv").read_text(encoding="utf-8").splitlines()) == 4
    with pytest.raises(mcp_tools.ToolError, match="already exists"):
        asyncio.run(mcp_tools.make_test_data("p", "x.csv", cols, 3))


def test_connecting_claude_desktop_keeps_its_other_settings(client, monkeypatch, tmp_path):
    monkeypatch.setattr(mcp_server, "claude_desktop_folders", lambda: [tmp_path])
    monkeypatch.setattr(mcp_server.settings, "data_dir", tmp_path)
    config = tmp_path / "claude_desktop_config.json"
    config.write_text('{"theme": "dark", "mcpServers": {"other": {"command": "x"}}}', encoding="utf-8")
    assert client.post(URL + "/connect-claude-desktop").status_code == 200
    now = json.loads(config.read_text(encoding="utf-8"))
    assert now["theme"] == "dark" and set(now["mcpServers"]) == {"other", "dagster-designer"}
    assert client.get(URL + "/connection").json()["claude_desktop_connected"]
    config.write_text("{ not json", encoding="utf-8")
    assert client.post(URL + "/connect-claude-desktop").status_code == 409
    assert config.read_text(encoding="utf-8") == "{ not json"


def test_the_bridge_says_so_when_designer_is_closed():
    from app.services import mcp_bridge
    out = subprocess.run([sys.executable, mcp_bridge.__file__, "http://127.0.0.1:9/mcp"], input='{"jsonrpc":"2.0","id":3,"method":"ping"}\n',
                         capture_output=True, text=True, encoding="utf-8", timeout=30).stdout
    assert json.loads(out)["id"] == 3 and "isn't running" in out


def _repo(tmp_path, monkeypatch, attributes=None):
    from git import Repo

    from app.services import promotion_config
    root, remote = tmp_path / "p", tmp_path / "remote.git"
    root.mkdir()
    Repo.init(remote, bare=True)
    repo = Repo.init(root)
    with repo.config_writer() as cw:
        cw.set_value("user", "name", "t")
        cw.set_value("user", "email", "t@example.com")
    repo.create_remote("origin", str(remote))
    (root / ".gitignore").write_text(".venv\n", encoding="utf-8")
    (root / ".env").write_text("KEY=secret\n", encoding="utf-8")
    (root / "a.txt").write_text("hi", encoding="utf-8")
    project = SimpleNamespace(id="p", name="My Demo", components=[SimpleNamespace(id="s", attributes=attributes or {})])
    monkeypatch.setattr(mcp_tools, "_project", lambda ref: project)
    monkeypatch.setattr(mcp_tools.project_service, "_get_project_dir", lambda p: root)
    monkeypatch.setattr(promotion_config, "get_github_token", lambda: "tok")
    return repo, Repo(remote)


def test_saving_to_github_leaves_secrets_behind(monkeypatch, tmp_path):
    repo, remote = _repo(tmp_path, monkeypatch)
    out = asyncio.run(mcp_tools.save_to_github("p", "First version"))
    sent = remote.git.ls_tree("-r", "--name-only", out["branch"]).splitlines()
    assert "a.txt" in sent and ".env" not in sent
    assert "tok" not in (tmp_path / "p/.git/config").read_text(encoding="utf-8").replace("token", "")


def test_a_project_with_a_typed_in_key_is_not_sent(monkeypatch, tmp_path):
    _repo(tmp_path, monkeypatch, {"api_key": "sk-1"})
    with pytest.raises(mcp_tools.ToolError, match="typed straight into"):
        asyncio.run(mcp_tools.save_to_github("p", "x"))


def test_a_project_that_already_tracks_its_env_file_is_not_sent(monkeypatch, tmp_path):
    repo, remote = _repo(tmp_path, monkeypatch)
    repo.git.add(".env", force=True)
    repo.index.commit("oops")
    with pytest.raises(mcp_tools.ToolError, match="holds its secrets"):
        asyncio.run(mcp_tools.save_to_github("p", "x"))
    assert not remote.heads


def test_deploying_never_replaces_something_by_surprise(monkeypatch):
    from app.api import dagster_plus_auth
    from app.services import dagster_plus_client
    monkeypatch.setattr(mcp_tools, "_project", lambda ref: SimpleNamespace(id="p", name="My Demo", components=[]))
    monkeypatch.setattr(dagster_plus_auth, "signed_in_account", lambda: {"organization": "o", "region": "us", "token": "tok"})

    async def query(*a, **k):
        return {"repositoriesOrError": {"nodes": [{"name": "r", "location": {"name": "my-demo"}}]}}
    monkeypatch.setattr(dagster_plus_client, "query", query)
    with pytest.raises(mcp_tools.ToolError, match="already has a code location called 'my-demo'"):
        asyncio.run(mcp_tools.deploy_to_dagster_plus("p", "prod"))


@pytest.mark.parametrize("names, last, goes", [(["prod", "team"], "team", "team"), (["team"], None, "team"), (["prod", "team"], "gone", None), (["prod", "team"], None, None)])
def test_deploying_goes_where_it_went_or_asks(monkeypatch, tmp_path, names, last, goes):
    from app.services import dagster_plus_client, github_publish

    async def query(*a, **k):
        return {"fullDeployments": [{"deploymentName": n} for n in names]}
    monkeypatch.setattr(dagster_plus_client, "query", query)
    monkeypatch.setattr(github_publish, "last_published", lambda root, org: last)
    where = mcp_tools._where_to_deploy(tmp_path, {"organization": "o", "region": "us", "token": "tok"})
    if goes:
        assert asyncio.run(where) == goes
    else:
        with pytest.raises(mcp_tools.ToolError, match="which deployment.*prod, team"):
            asyncio.run(where)


def test_a_long_guide_is_read_a_section_at_a_time(monkeypatch):
    monkeypatch.setitem(mcp_tools._guides, f"{mcp_tools._SKILL}/reference/playbooks.md", "# T\n\n## One\nabc\n\n## Two things\n" + "x" * 13_000)
    assert asyncio.run(mcp_tools.read_guide("playbooks"))["sections"] == ["One", "Two things"]
    assert asyncio.run(mcp_tools.read_guide("playbooks", "one")) == "## One\n\nabc"


def test_a_preview_hands_every_step_its_input():
    from scripts.preview_asset import _add_declared_inputs
    key = SimpleNamespace(path=["orders"])
    kwargs = {}
    _add_declared_inputs(SimpleNamespace(keys_by_input_name={"upstream": key}), {"orders": 1, "other": 2}, kwargs)
    assert kwargs == {"upstream": 1}


def test_examples_are_found_by_what_they_do(monkeypatch):
    index = "| Demo | Why |\n|---|---|\n| **[Ticket bot](ticket_bot.md)** | Answers support tickets. | $0 |\n| [Wine](wine_ml/README.md) | Predicts wine quality |\n"
    monkeypatch.setitem(mcp_tools._guides, "examples/README.md", index)
    monkeypatch.setitem(mcp_tools._guides, "examples/wine_ml/README.md", "the wine one")
    assert [e["example"] for e in asyncio.run(mcp_tools.find_examples("support tickets"))["examples"]] == ["ticket_bot"]
    assert asyncio.run(mcp_tools.get_example("wine_ml")) == "the wine one"
    with pytest.raises(mcp_tools.ToolError, match="no example"):
        asyncio.run(mcp_tools.get_example("../secrets"))


# --- Connections ------------------------------------------------------------------------------------------------------

_KEY = {"type": "string"}
_LIBRARY = {
    "slack_resource": ("SlackResourceComponent", "resource", {"resource_key": {**_KEY, "default": "slack_resource"}, "token_env_var": _KEY}),
    "sqs_resource": ("SQSResourceComponent", "resource", {"resource_key": _KEY}),
    "knowledge_search_server": ("KnowledgeSearchServerComponent", "ai", {"resource_key": {**_KEY, "default": "knowledge_search"}}),
    "service_login_resource": ("ServiceLoginResourceComponent", "resource", {"resource_key": _KEY, "service": _KEY}),
    "zoom_calls": ("ZoomCallsComponent", "ingestion", {"asset_name": _KEY, "resource_key": {
        **_KEY, "x-dagster-resource-type": ["ServiceLoginResource"], "x-dagster-resource-service": "Zoom"}}),
    "slack_post": ("SlackPostComponent", "sink", {"asset_name": _KEY, "resource_key": {**_KEY, "x-dagster-resource-type": ["SlackResource"]}}),
}


@pytest.fixture
def connected(monkeypatch, tmp_path):
    from app.api import connections as api
    from app.api import templates_registry
    from app.services import connections

    async def manifest():
        return {"components": [{"id": i, "component_type": f"lib.{c}", "category": g, "schema_url": i} for i, (c, g, _a) in _LIBRARY.items()]}

    async def schema(url):
        return {} if url.endswith("field_index.json") else {"attributes": _LIBRARY[url][2]}

    async def unreleased(project):
        return {"sqs_resource"}

    async def install(request):
        installed.extend(request.items)
        return {"ok": True, "valid": True, "results": [{"ok": True, "instance_name": i.instance_name} for i in request.items]}

    installed = []
    here, other = (SimpleNamespace(id=n, name=n, components=[], graph=SimpleNamespace(nodes=[], edges=[])) for n in ("here", "other"))
    here.components = [SimpleNamespace(id="team", component_type="lib.SlackResourceComponent", attributes={"resource_key": "team_slack", "token_env_var": "T"}),
                       SimpleNamespace(id="search", component_type="lib.KnowledgeSearchServerComponent", attributes={})]
    other.components = [SimpleNamespace(id="ops", component_type="lib.SlackResourceComponent", attributes={"resource_key": "ops_slack", "token_env_var": "OPS"})]
    both = {"here": here, "other": other}
    for name in both:
        (tmp_path / name).mkdir()
    (tmp_path / "other/.env").write_text("OPS=xoxb-very-secret\n", encoding="utf-8")
    monkeypatch.setattr("app.services.genie_service.fetch_manifest", manifest)
    monkeypatch.setattr("app.services.genie_service._fetch_schema", schema)
    monkeypatch.setattr(connections, "_default_keys", {})
    monkeypatch.setattr(mcp_tools, "_unreleased", unreleased)
    monkeypatch.setattr(templates_registry, "install_components_batch", install)
    service = mcp_tools.project_service
    monkeypatch.setattr(service, "get_project", lambda pid: both.get(pid))
    monkeypatch.setattr(service, "list_projects_summary", lambda: [{"id": n, "name": n} for n in both])
    monkeypatch.setattr(service, "_get_project_dir", lambda p: tmp_path / p.id)
    monkeypatch.delenv("T", raising=False)
    monkeypatch.delenv("OPS", raising=False)
    assert api.project_service is service
    return SimpleNamespace(installed=installed, folder=tmp_path)


def _add(*steps):
    return asyncio.run(mcp_tools.add_steps("here", [{"component_id": c, "name": n, "settings": s} for c, n, s in steps]))


def test_a_setting_says_which_connections_it_takes(connected):
    found = asyncio.run(mcp_tools.get_component("slack_post"))
    by_name = {s["name"]: s for s in found["optional_settings"]}
    assert by_name["resource_key"]["connects_through"] == ["slack_resource"] and "connects_through" not in by_name["asset_name"]


def test_the_kinds_of_step_in_a_component_are_described_one_at_a_time(monkeypatch):
    kinds = [{"required": ["id", "op", "model", "api_key_env_var", "labels"], "properties": {"op": {"const": "classify"}, "labels": {"description": "long " * 500}}},
             {"required": ["id", "op"], "properties": {"op": {"const": "plan"}}}]

    async def component(_id):
        return {"name": "Agent", "agent_hints": {"when_to_use": "often", "steps_schemas": {"oneOf": kinds}}}, {"attributes": {"steps": {"type": "array"}}}

    async def catalog():
        return {}
    monkeypatch.setattr(mcp_tools, "_component", component)
    monkeypatch.setattr(mcp_tools, "_catalog", catalog)
    notes = asyncio.run(mcp_tools.get_component("agent"))["notes"]
    assert notes["kinds_of_step"] == {"classify": "needs model, labels", "plan": ""} and notes["when_to_use"] == "often" and "long" not in str(notes)
    assert asyncio.run(mcp_tools.get_component("agent", kind="classify"))["settings"] == kinds[0]
    with pytest.raises(mcp_tools.ToolError, match="It has classify, plan"):
        asyncio.run(mcp_tools.get_component("agent", kind="nope"))


def test_a_step_can_only_use_a_connection_that_fits(connected):
    with pytest.raises(mcp_tools.ToolError, match="'knowledge_search', which is a KnowledgeSearchServer. It takes: SlackResource"):
        _add(("slack_post", "post", {"resource_key": "knowledge_search"}))
    with pytest.raises(mcp_tools.ToolError, match="already a connection called 'team_slack'"):
        _add(("slack_resource", "again", {"resource_key": "team_slack"}))
    with pytest.raises(mcp_tools.ToolError, match="next update"):
        _add(("sqs_resource", "queue", {}))
    assert not connected.installed
    assert "warnings" not in _add(("slack_post", "post", {"resource_key": "team_slack"}))
    # Added in the same call, after the step that uses it, and under the component's own name for it.
    assert "warnings" not in _add(("slack_post", "post2", {"resource_key": "slack_resource"}), ("slack_resource", "slack", {}))
    assert "no connection here has that name" in _add(("slack_post", "post3", {"resource_key": "nope"}))["warnings"][0]


def test_a_general_login_only_fits_steps_for_its_service(connected):
    found = asyncio.run(mcp_tools.get_component("zoom_calls"))
    setting = next(s for s in found["optional_settings"] if s["name"] == "resource_key")
    assert (setting["connects_through"], setting["connects_to_service"]) == (["service_login_resource"], "Zoom")
    login = ("service_login_resource", "pay", {"resource_key": "pay", "service": "PayPal"})
    with pytest.raises(mcp_tools.ToolError, match="'pay', which is a login for PayPal. It takes one for Zoom"):
        _add(("zoom_calls", "calls", {"resource_key": "pay"}), login)
    assert "warnings" not in _add(("zoom_calls", "calls", {"resource_key": "zoom"}), ("service_login_resource", "zoom", {"resource_key": "zoom", "service": "Zoom"}))


def test_connections_are_listed_without_their_keys(connected):
    found = asyncio.run(mcp_tools.list_connections("here"))
    assert found["connections"] == [{"connection": "team_slack", "step": "team", "component_id": "slack_resource", "still_to_fill_in": ["T"], "can_test": True}]
    assert found["in_other_projects"] == [{"connection": "ops_slack", "service": "Slack", "from_project": "other"}]
    assert "saved_keys" not in found and found["keys_still_empty"] == ["T"]


def test_what_agents_can_look_things_up_with_is_listed(connected, monkeypatch):
    here = mcp_tools.project_service.get_project("here")
    here.components.append(SimpleNamespace(id="help", component_type="x.HelpSearchComponent", attributes={"resource_key": "help_search", "mcp_server_resource_key": "help_center"}))

    async def types(): return {"MCPServerResource"}
    async def tools_of(*a): return {"name": "help_center", "tools": [{"name": "search", "description": "Search the help pages"}]}
    monkeypatch.setattr(mcp_tools.agent_tools, "server_types", types)
    monkeypatch.setattr(mcp_tools.agent_tools, "tools_of", tools_of)
    monkeypatch.setattr(mcp_tools.project_service, "_get_project_python_path", lambda p: None)
    found = asyncio.run(mcp_tools.list_connections("here"))
    assert found["tools_for_agents"] == [{"name": "help_center", "step": "help", "can": {"search": "Search the help pages"}}] and "mcp_servers" in found["how_agents_use_tools"]
    names = asyncio.run(mcp_tools._connections_here(here))
    assert mcp_tools.connection_problems({}, {"server_resource_key": "help_center"}, names, False) == ([], [])
    assert mcp_tools.connection_problems({}, {"mcp_server_resource_key": "new_one"}, names, True) == ([], [])


def test_a_connection_is_copied_with_its_key_but_never_shows_it(connected):
    out = asyncio.run(mcp_tools.copy_connection("here", "ops_slack", "other"))
    assert out["copied"] == "ops_slack" and "very-secret" not in json.dumps(out)
    assert [i.instance_name for i in connected.installed] == ["ops"]
    assert "xoxb-very-secret" in (connected.folder / "here/.env").read_text(encoding="utf-8")
    with pytest.raises(mcp_tools.ToolError, match="There is no connection 'nope' in other. Connections: ops_slack"):
        asyncio.run(mcp_tools.copy_connection("here", "nope", "other"))


def test_testing_an_empty_connection_says_what_is_missing(connected):
    out = asyncio.run(mcp_tools.test_connection("here", "team_slack"))
    assert out["ok"] is False and "T is still empty" in out["message"]


def test_a_components_example_is_shown(monkeypatch):
    monkeypatch.setitem(mcp_tools._example_files, "u", "type: x")
    assert asyncio.run(mcp_tools._example("u")) == "type: x"


def test_the_reason_a_project_stops_loading_comes_first():
    trace = "\n".join(f'  File "x{i}.py", line {i}' for i in range(900))
    said = mcp_tools._why_not(f"{trace}\ndagster.CheckError: Selected assets must have the same partitions definitions\n\nThe above\n{trace}\nInvalidError: Failed to resolve job")
    assert said.splitlines()[:2] == ["dagster.CheckError: Selected assets must have the same partitions definitions", "InvalidError: Failed to resolve job"]
    assert len(said) < 3000 and mcp_tools._why_not("no names here") == "no names here"


def test_the_files_in_the_data_folder_are_listed(tmp_path):
    (tmp_path / "data" / "reviews").mkdir(parents=True)
    for day in ("2026-01-01", "2026-01-02"):
        (tmp_path / "data" / "reviews" / f"{day}.csv").write_text("stars,review\n5,Fine\n", encoding="utf-8")
    assert mcp_tools._data_files(tmp_path) == ["data/reviews/2026-01-01.csv (columns: stars,review)", "data/reviews/2026-01-02.csv"]
    assert mcp_tools._data_files(tmp_path / "none") == []


def test_claude_is_told_where_the_project_is(connected, monkeypatch, tmp_path):
    monkeypatch.setattr(mcp_tools.project_service, "_get_project_dir", lambda p: tmp_path / p.id)
    here = mcp_tools.project_service.get_project("here")
    here.graph = SimpleNamespace(nodes=[], edges=[])
    assert mcp_tools.describe(here)["folder"] == (tmp_path / here.id).as_posix()


def test_an_agents_runs_say_what_each_cost_and_took(monkeypatch):
    from app.api import agents, runs
    agent = SimpleNamespace(id="note", label="Morning note", component_type="x.AgenticPipelineComponent",
                            attributes={"asset_name_prefix": "note", "steps": [{"id": "answer"}], "policy": {"budget": {"max_cost_usd": 0.05}}})
    monkeypatch.setattr(mcp_tools, "_project", lambda *a, **k: SimpleNamespace(id="p", is_dagster_plus=False, components=[agent]))

    async def history(project, asked):
        assert asked.agents == {"note": ["note_answer"]}
        return {"ready": True, "agents": {"note": {"more": False, "runs": [
            {"run_id": "b", "at": 100.0, "ok": False, "cost": None, "seconds": None, "tokens": None, "steps": {}},
            {"run_id": "a", "at": 50.0, "ok": True, "cost": 0.0007, "seconds": 1.6, "tokens": 476, "steps": {"answer": {"cost": 0.0007, "seconds": 1.6, "model": "m", "tools": []}}}]}}}

    async def query(project, params):
        return SimpleNamespace(runs=[runs.Run(run_id="a", status="SUCCESS", start_time=10, end_time=50.04, partition="2026-12-29")])

    async def ratings(project):
        return {"ratings": {"note_answer": {"a": {"good": False, "note": "Too long.", "at": ""}}}}
    monkeypatch.setattr(agents, "history", history)
    monkeypatch.setattr(agents, "ratings", ratings)
    monkeypatch.setattr(runs, "query_runs", query)
    said = asyncio.run(mcp_tools.list_runs("Shop", agent="morning note"))
    assert said["limits"] == {"budget": {"max_cost_usd": 0.05}}
    assert said["runs"][0].items() >= {"run_id": "b", "finished": False, "steps": {}}.items() and "cost_usd" not in said["runs"][0]
    assert said["runs"][1].items() >= {"for": "2026-12-29", "seconds_whole_run": 40.0, "seconds_agent": 1.6, "cost_usd": 0.0007}.items()
    assert said["runs"][1]["did_its_job"] is False and said["runs"][1]["what_was_wrong"] == "Too long." and "did_its_job" not in said["runs"][0]
    assert said["runs"][1]["steps"]["answer"] == {"cost": 0.0007, "seconds": 1.6, "model": "m"}
    with pytest.raises(mcp_tools.ToolError, match="Agents: note"):
        asyncio.run(mcp_tools.list_runs("Shop", agent="other"))


def test_a_steps_own_name_goes_before_another_steps_asset():
    a, b = SimpleNamespace(id="load", attributes={"asset_name": "orders"}), SimpleNamespace(id="orders", attributes={"asset_name": "clean"})
    project = SimpleNamespace(components=[a, b])
    assert mcp_tools._step(project, "orders") is b and mcp_tools._step(project, "clean") is b and mcp_tools._step(project, "load") is a


def test_a_connections_own_name_goes_before_another_connections_step(connected):
    here = mcp_tools.project_service.get_project("here")
    here.components = [SimpleNamespace(id="ops", component_type="lib.SlackResourceComponent", attributes={"resource_key": "team"}),
                       SimpleNamespace(id="team", component_type="lib.SlackResourceComponent", attributes={"resource_key": "ops"})]
    assert (mcp_tools._connection_step(here, "team"), mcp_tools._connection_step(here, "ops")) == ("ops", "team")


def test_a_hidden_secret_is_never_written_over_the_real_one(connected, monkeypatch):
    from app.api import templates_registry
    saved = []

    async def update(name, request):
        saved.append(request.attributes)
        return {"attributes": request.attributes}
    monkeypatch.setattr(templates_registry, "update_component_instance_attributes", update)
    for settings in ({"resource_key": "(hidden)"}, {"resource_key": "postgresql://bob:(hidden)@h/db"}):
        with pytest.raises(mcp_tools.ToolError, match="stands for a secret"):
            asyncio.run(mcp_tools.update_step("here", "team", settings))
        with pytest.raises(mcp_tools.ToolError, match="stands for a secret"):
            _add(("slack_resource", "more", settings))
    mcp_tools.project_service.get_project("here").components.append(SimpleNamespace(id="own", component_type="mine.Own", attributes={}))  # not in the library
    with pytest.raises(mcp_tools.ToolError, match="stands for a secret"):
        asyncio.run(mcp_tools.update_step("here", "own", {"headers": [{"token": "(hidden)"}]}))
    assert not saved and not connected.installed


def test_projects_that_only_differ_in_case_can_both_be_opened(monkeypatch):
    rows = [{"id": "1", "name": "Sales"}, {"id": "2", "name": "sales"}, {"id": "3", "name": "Shop "}]
    monkeypatch.setattr(mcp_tools.project_service, "list_projects_summary", lambda: rows)
    monkeypatch.setattr(mcp_tools.project_service, "get_project", lambda pid: pid)
    assert [mcp_tools._project(n) for n in ("Sales", "sales", "shop", "Shop ")] == ["1", "2", "3", "3"]
    with pytest.raises(mcp_tools.ToolError, match="Use the id: 1, 2"):
        mcp_tools._project("SALES")
    with pytest.raises(mcp_tools.ToolError, match="needs a name"):
        asyncio.run(mcp_tools.create_project("  "))


def test_a_long_example_says_it_was_cut(monkeypatch):
    async def text(path):
        return "- [Long](long.yaml) - x" if path.endswith("README.md") else "a: 1\n" * 9000
    monkeypatch.setattr(mcp_tools, "_library_text", text)
    monkeypatch.setattr(mcp_tools, "_examples", lambda index: [{"id": "long", "path": "long.yaml"}])
    assert asyncio.run(mcp_tools.get_example("long")).endswith("(cut off here: the example goes on)")


def test_the_reason_a_long_run_failed_is_found(monkeypatch):
    from app.api import runs
    said = [runs.LogEvent(type_name="LogMessageEvent", message=f"row {i}", level="INFO", timestamp=1.0) for i in range(2500)]
    said.append(runs.LogEvent(type_name="ExecutionStepFailureEvent", message="No such table", level="ERROR", timestamp=2.0, step_key="load"))

    async def logs(project_id, run_id, cursor=None, limit=200):
        at = int(cursor or 0)
        return runs.RunLogsResponse(events=said[at:at + limit], cursor=str(at + limit), has_more=at + limit < len(said), source="local")
    monkeypatch.setattr(runs, "get_run_logs", logs)
    assert asyncio.run(mcp_tools._problems("p", "r")) == [{"step": "load", "message": "No such table"}]


def test_running_everything_only_names_what_the_project_makes(connected, monkeypatch):
    from app.api import projects
    asked = []

    async def run(project_id, request):
        asked.append(request.asset_keys)
        return SimpleNamespace(success=True, message="Done", stdout="", stderr="")

    async def dated(project, keys, first, last):
        return {"keys": keys}
    monkeypatch.setattr(projects, "materialize_assets", run)
    monkeypatch.setattr(mcp_tools.dated_runs, "run", dated)
    node = lambda name, **data: SimpleNamespace(id=name, node_kind="asset", data={"asset_key": name, **data})  # noqa: E731
    here = mcp_tools.project_service.get_project("here")
    here.graph = SimpleNamespace(nodes=[node("raw", is_external=True), node("clean", component_id="clean")], edges=[])
    assert asyncio.run(mcp_tools.run_project("here"))["ran"] == ["clean"] and asked == [None]
    assert asyncio.run(mcp_tools.run_project("here", first_date="2026-12-01")) == {"keys": ["clean"]}
    with pytest.raises(mcp_tools.ToolError, match="Nothing in this project makes raw"):
        asyncio.run(mcp_tools.run_project("here", ["raw"]))
