"""A second sign-in for Dagster+: stored in the deployment, forgotten here, and renewed there."""
import asyncio
import json
import sys
import time
from types import SimpleNamespace as NS

import pytest
from fastapi import HTTPException

from app.api import connections as api
from app.services import cloud_sign_in, library_versions, server_sign_in
from app.services.connections import LookupProblem

LIB = "dagster_community_components."
TO = {"organization": "acme", "region": None, "token": "tok-secret"}

# Stands in for dg's uploader, which is only in a project's own environment.
FAKE_DG = {
    "dagster_dg_cli/utils/plus/defs_state_storage.py": """
import json, os
class DagsterPlusCliDefsStateStorage:
    def __init__(self, graphql_client, **to):
        self.to = to
    def upload_state_from_path(self, key, version, path):
        if os.environ.get("REFUSE"):
            raise RuntimeError("no: " + self.to["api_token"])
        with open("uploaded.json", "w", encoding="utf-8") as f:
            json.dump({"key": key, "to": self.to, "blob": json.loads(open(path, encoding="utf-8").read())}, f)
""",
    "dagster_rest_resources/gql_client.py": "class DagsterPlusGraphQLClient:\n    def __init__(self, **to):\n        pass\n",
}


@pytest.fixture
def signed_in(monkeypatch, tmp_path):
    for path, text in FAKE_DG.items():
        file = tmp_path / "lib" / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")
    monkeypatch.setattr(cloud_sign_in, "project_subprocess_env", lambda folder: {**__import__("os").environ, "PYTHONPATH": str(tmp_path / "lib")})
    folder = tmp_path / "sign-in"
    folder.mkdir()
    (folder / "client_info.json").write_text(json.dumps({"client_id": "c1"}), encoding="utf-8")
    tokens = {"access_token": "a1", "refresh_token": "r1", "expires_at": time.time() + 3600}
    (folder / "tokens.json").write_text(json.dumps(tokens), encoding="utf-8")
    monkeypatch.setattr(server_sign_in, "folder_of", lambda job: str(folder))
    return folder


def keep(tmp_path):
    return cloud_sign_in.keep(sys.executable, tmp_path, {"id": "j", "url": "https://x.test/mcp"}, TO, "prod", "k")


def test_it_is_stored_there_and_forgotten_here(signed_in, tmp_path):
    assert keep(tmp_path) == ("*/30 * * * *", "every 30 minutes")
    sent = json.loads((tmp_path / "uploaded.json").read_text(encoding="utf-8"))
    assert sent["key"] == "k" and sent["to"]["url"] == "https://acme.dagster.cloud" and sent["to"]["deployment"] == "prod"
    assert {"client_id", "refresh_token", "mcp_url"} <= set(sent["blob"])
    assert not signed_in.exists()


def test_a_refused_upload_keeps_the_sign_in_and_hides_the_token(signed_in, tmp_path, monkeypatch):
    monkeypatch.setenv("REFUSE", "1")
    with pytest.raises(LookupProblem) as e:
        keep(tmp_path)
    assert "tok-secret" not in str(e.value) and signed_in.exists()


def test_a_sign_in_that_cannot_be_renewed_is_refused(signed_in, tmp_path):
    (signed_in / "tokens.json").write_text(json.dumps({"access_token": "a"}), encoding="utf-8")
    with pytest.raises(LookupProblem, match="can't be renewed"):
        keep(tmp_path)


@pytest.mark.parametrize("hours, words", [(48, "once a day"), (24, "twice a day"), (8, "every 3 hours"), (1, "every 30 minutes"), (0.2, "every 15 minutes")])
def test_it_is_renewed_as_rarely_as_it_can_be(hours, words):
    assert cloud_sign_in.how_often(hours * 3600)[1] == words


def test_whether_a_project_can_do_it(monkeypatch, tmp_path):
    monkeypatch.setattr(library_versions, "installed_version", lambda f: "0.10.291")
    assert cloud_sign_in.state_of({"state_key": "k"}, tmp_path, None) == "kept"
    assert cloud_sign_in.state_of({}, tmp_path, "0.10.291") == "next_update"
    assert cloud_sign_in.state_of({}, tmp_path, cloud_sign_in.SINCE) == "possible"


@pytest.fixture
def project(monkeypatch, tmp_path):
    from app.api import templates_registry as registry
    p = NS(id="p", directory_name="sales", components=[NS(id="wiki", component_type=LIB + "HostedMcpServerComponent", attributes={"resource_key": "wiki"})])

    async def server(project, step):
        return p.components[0]

    async def form(component):
        return {"sign_in": "https://x.test/mcp"}

    async def update(id, request):
        next(c for c in p.components if c.id == id).attributes = request.attributes

    async def install(request):
        for i in request.items:
            p.components.append(NS(id=i.instance_name, component_type=LIB + "McpTokenRefresherComponent", attributes=i.attributes))
        return {"ok": True}
    monkeypatch.setattr(api, "_project", lambda id: p)
    monkeypatch.setattr(api, "_server", server)
    monkeypatch.setattr(api.agent_tools, "sign_in_form", form)
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(api.project_service, "_get_project_python_path", lambda p: sys.executable)
    monkeypatch.setattr(server_sign_in, "finished", lambda job, url: {"id": job, "url": url} if job == "done" else None)
    monkeypatch.setattr(cloud_sign_in, "account", lambda p: TO)
    monkeypatch.setattr(cloud_sign_in, "keep", lambda *a: ("0 */6 * * *", "every 6 hours"))
    monkeypatch.setattr(registry, "update_component_instance_attributes", update)
    monkeypatch.setattr(registry, "install_components_batch", install)
    return p


def use(job="done"):
    return asyncio.run(api.use_on_dagster_plus("p", "wiki", api.KeepRequest(sign_in=job, deployment="prod")))


def test_the_server_reads_it_and_one_job_renews_it(project, monkeypatch):
    told = []

    async def changed(project_id):
        told.append(project_id)

    monkeypatch.setattr("app.api.branding.sign_in_changed", changed)
    assert use() == {"deployment": "prod", "renewed": "every 6 hours"}
    use()  # signing in again renews the same one
    server, *renewers = project.components
    assert server.attributes == {"resource_key": "wiki", "state_key": "sales_wiki_sign_in"}
    assert [(r.id, r.attributes["state_key"], r.attributes["only_in_dagster_plus"]) for r in renewers] == [("renew_wiki_sign_in", "sales_wiki_sign_in", True)]
    assert told == ["p"]  # a branding with files from there reads the same sign-in


def test_nothing_changes_without_a_finished_sign_in(project):
    with pytest.raises(HTTPException):
        use("other")
    assert len(project.components) == 1 and "state_key" not in project.components[0].attributes
