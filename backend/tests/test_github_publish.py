import asyncio
import base64
import json
import tomllib
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from git import Repo

from app.services import agent_steps, dagster_plus_client, github_publish as gp, mcp_tools, promotion_config, serverless_publish_service

PYPROJECT = '[project]\nname = "demo"\ndependencies = [ "dagster==1.13.35", "dagster-cloud-cli",]\n\n[tool.dg.project]\nroot_module = "demo"\n'


def test_the_project_gets_what_dagster_plus_needs_once(tmp_path):
    path = tmp_path / "pyproject.toml"
    path.write_text(PYPROJECT, encoding="utf-8")
    gp.prepare_pyproject(tmp_path, "my-demo")
    gp.prepare_pyproject(tmp_path, "my-demo")
    now = tomllib.loads(path.read_text(encoding="utf-8"))
    assert now["project"]["dependencies"] == ["protobuf<7", "dagster-cloud[serverless]", "dagster==1.13.35", "dagster-cloud-cli"]
    assert now["tool"]["dg"]["project"] == {"code_location_name": "my-demo", "root_module": "demo"}


def test_a_search_model_comes_without_graphics_card_software(tmp_path):
    path = tmp_path / "pyproject.toml"
    path.write_text(PYPROJECT.replace('"dagster==1.13.35"', '"dagster==1.13.35", "sentence-transformers>=6"') + '\n[tool.uv.sources.other]\npath = "x"\n', encoding="utf-8")
    assert gp.pack_again(tmp_path) and not gp.pack_again(tmp_path)
    now = tomllib.loads(path.read_text(encoding="utf-8"))
    assert "torch" in now["project"]["dependencies"]
    assert now["tool"]["uv"]["sources"]["torch"] == {"index": "pytorch-cpu", "marker": "sys_platform == 'linux'"} and "other" in now["tool"]["uv"]["sources"]
    assert now["tool"]["uv"]["index"] == [{"name": "pytorch-cpu", "url": "https://download.pytorch.org/whl/cpu", "explicit": True}]


@pytest.mark.parametrize("extra", ['\n[tool.uv.sources]\ntorch = { path = "mine" }\n', '\n[tool.uv]\nindex = [{ name = "a", url = "https://example.com" }]\n', None])
def test_who_chose_where_torch_comes_from_keeps_it(tmp_path, extra):
    path = tmp_path / "pyproject.toml"
    text = PYPROJECT.replace('"dagster==1.13.35"', '"dagster==1.13.35", "torch"') + extra if extra else PYPROJECT  # without it, there's nothing to do
    path.write_text(text, encoding="utf-8")
    assert not gp.pack_again(tmp_path) and path.read_text(encoding="utf-8") == text


def test_publishing_straight_from_windows_says_what_to_do(monkeypatch, tmp_path):
    monkeypatch.setattr(gp, "can_deploy_from_here", lambda: False)
    with pytest.raises(RuntimeError, match="through GitHub"):
        serverless_publish_service.run_serverless_deploy(tmp_path, "m", "o", "t", "prod", "x")


@pytest.fixture
def world(monkeypatch, tmp_path):
    """A project, a GitHub that only answers what a real one would, and a Dagster+ that makes tokens."""
    from nacl.public import PrivateKey, SealedBox
    root, remote = tmp_path / "p", tmp_path / "remote.git"
    root.mkdir()
    Repo.init(remote, bare=True)
    repo = Repo.init(root, initial_branch="main")
    with repo.config_writer() as cw:
        cw.set_value("user", "name", "t")
        cw.set_value("user", "email", "t@example.com")
    repo.create_remote("origin", str(remote))
    (root / "pyproject.toml").write_text(PYPROJECT, encoding="utf-8")
    (root / ".env").write_text("KEY=hidden\n", encoding="utf-8")
    (root / "pyproject.toml").touch()
    repo.index.add(["pyproject.toml"])
    repo.index.commit("first")
    key = PrivateKey.generate()
    w = SimpleNamespace(root=root, repo=repo, remote=Repo(remote), scopes="repo, workflow", secret=None, there=[], admin=True, asked=[])

    def github(request: httpx.Request) -> httpx.Response:
        w.asked.append((request.method, request.url.path))
        path = request.url.path
        if path == "/user":
            return httpx.Response(200, json={"login": "me"}, headers={"X-OAuth-Scopes": w.scopes})
        if path.endswith("/public-key"):
            return httpx.Response(200, json={"key": base64.b64encode(bytes(key.public_key)).decode(), "key_id": "1"})
        if path.endswith(gp.SECRET):
            if request.method == "GET":
                return httpx.Response(200 if w.secret else 404, json={})
            w.secret = SealedBox(key).decrypt(base64.b64decode(json.loads(request.content)["encrypted_value"])).decode()
            return httpx.Response(201)
        return httpx.Response(404)

    real = httpx.AsyncClient
    monkeypatch.setattr(gp.httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(github)))
    monkeypatch.setattr(gp, "_repo_of", lambda url: "me/demo")
    monkeypatch.setattr(promotion_config, "get_github_token", lambda: "gho_x")
    monkeypatch.setattr(mcp_tools.project_service, "_get_project_dir", lambda p: root)

    async def query(org, deployment, token, q, variables=None, region=None, **k):
        if q == gp.CREATE_TOKEN:
            if not w.admin:
                raise dagster_plus_client.DagsterPlusError("no")
            return {"createAgentToken": {"token": "made-for-ci"}}
        return {"repositoriesOrError": {"nodes": [{"location": {"name": n}} for n in w.there]}}
    monkeypatch.setattr(dagster_plus_client, "query", query)

    def configure(cmd, cwd, **k):
        out = Path(cwd) / gp.WORKFLOW
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text('on:\n  push:\n    branches:\n      - "main"\nenv:\n  DAGSTER_CLOUD_ORGANIZATION: "acme"\n  PYTHON_VERSION: "3.11"\n  deployment: "prod"\n', encoding="utf-8")
        return SimpleNamespace(returncode=0, stdout="", stderr="")
    monkeypatch.setattr(gp.subprocess, "run", configure)
    dg = tmp_path / "dg"
    dg.touch()
    monkeypatch.setattr(gp, "venv_bin_path", lambda *a: dg)
    w.publish = lambda **k: asyncio.run(gp.publish(SimpleNamespace(id="p", name="My Demo", components=[]), "acme", "us", "mine", "prod", "my-demo", **k))
    return w


def test_publishing_sends_the_workflow_and_a_token_of_its_own(world):
    out = world.publish()
    sent = world.remote.git.ls_tree("-r", "--name-only", "main").splitlines()
    assert gp.WORKFLOW.as_posix() in sent and ".env" not in sent
    assert "dagster-cloud[serverless]" in world.remote.git.show("main:pyproject.toml")
    assert 'PYTHON_VERSION: "3.12"' in world.remote.git.show(f"main:{gp.WORKFLOW.as_posix()}")
    assert world.secret == "made-for-ci" and out["commit"] == world.remote.commit("main").hexsha
    # Later: the same secret, and no question about the name, which is this project's own by now.
    world.secret, world.there = "kept", ["my-demo"]
    (world.root / "new.txt").write_text("x", encoding="utf-8")
    world.publish()
    assert world.secret == "kept" and "new.txt" in world.remote.git.ls_tree("-r", "--name-only", "main")


def test_keys_go_before_the_push_that_starts_the_deploy(world, monkeypatch):
    seen = []

    async def send(*a, wanted, **k):
        seen.append((wanted, bool(world.remote.heads)))
        return {"sent": ["K"]}
    monkeypatch.setattr("app.services.plus_keys.send", send)
    assert world.publish(send_keys=True)["keys"] == {"sent": ["K"]} and seen == [(True, False)]


def test_somebody_who_may_not_make_tokens_uses_their_own(world):
    world.admin = False
    world.publish()
    assert world.secret == "mine"


def test_a_name_in_use_is_not_replaced_unasked(world):
    world.there = ["my-demo"]
    with pytest.raises(gp.LocationTaken):
        world.publish()
    assert not world.remote.heads
    world.publish(replace=True)
    assert world.remote.heads


def test_a_sign_in_that_may_not_add_workflows_is_told_first(world):
    world.scopes = "repo"
    with pytest.raises(gp.PublishError, match="GitHub CLI"):
        world.publish()
    assert not world.secret and not (world.root / gp.WORKFLOW).exists()


def test_when_github_refuses_the_project_is_as_it_was(world):
    first = world.repo.head.commit.hexsha
    world.repo.remote("origin").set_url(str(world.root / "nowhere"))
    with pytest.raises(mcp_tools.ToolError, match="didn't take it"):
        world.publish()
    assert world.repo.head.commit.hexsha == first and not (world.root / gp.WORKFLOW).exists()
    assert (world.root / "pyproject.toml").read_text(encoding="utf-8") == PYPROJECT


def _node(key, meta, name="triage"):
    return {"assetKey": {"path": [key]}, "repository": {"location": {"name": "loc"}}, "tags": [{"key": "dagster-community/agentic-pipeline", "value": name}],
            "metadataEntries": [{"label": k, "text": v} if isinstance(v, str) else {"label": k, "jsonString": json.dumps(v)} for k, v in meta.items()]}


def test_deployed_agents_are_drawn_from_what_dagster_plus_says():
    outline = {"version": 1, "source": {"kind": "literal"}, "steps": [{"id": "hidden", "op": "llm_call"}, {"id": "a", "op": "llm_call", "source": "hidden"}]}
    new = agent_steps.deployed_agents([{"assetKey": {"path": ["plain"]}, "tags": []}, _node("triage_a", {"pipeline": "triage", "step": "a", "agent_outline": outline}),
                                       _node("triage_b", {"pipeline": "triage", "step": "b", "op": "llm_call", "reads": "a"})])
    assert len(new) == 1 and new[0]["complete"] and [s["id"] for s in new[0]["steps"]] == ["hidden", "a"] and new[0]["assets"] == ["triage_a", "triage_b"]
    old = agent_steps.deployed_agents([_node("t_b", {"step": "b", "op": "decide", "reads": "a,gone"}), _node("t_a", {"step": "a", "op": "llm_call", "reads": "source"})])[0]
    assert not old["complete"] and [(s["id"], s["sources"]) for s in old["steps"]] == [("a", ["source"]), ("b", ["a", "source"])]


def test_only_the_assets_of_agents_are_looked_up(monkeypatch):
    from app.api import agents
    asked = []

    async def query(org, deployment, token, q, variables=None, region=None):
        asked.append(variables)
        nodes = [{"assetKey": {"path": ["plain"]}, "tags": [{"key": "x"}]}, _node("triage_a", {"step": "a", "reads": "source"})]
        return {"assetNodes": nodes if q == dagster_plus_client.ASSETS_THERE_QUERY else nodes[1:]}
    monkeypatch.setattr(dagster_plus_client, "query", query)
    monkeypatch.setattr(agents.project_service, "get_project", lambda pid: SimpleNamespace(
        is_dagster_plus=True, dagster_plus_org="o", dagster_plus_deployment="d", dagster_plus_region="us", dagster_plus_token="t"))
    assert [a["name"] for a in asyncio.run(agents.deployed("p"))["agents"]] == ["triage"]
    assert asked == [None, None, {"keys": [{"path": ["triage_a"]}]}]


def test_a_failed_deploy_says_what_dagster_plus_says(monkeypatch):
    message = ("Exception: Timed out after waiting 615s for server x:4000.\n\nCode server failed to start.\n\nLast 25 log lines for 'dagster':\n"
               "2026-12-26T04:21:42.111013586Z     raise VersionError(msg)\n"
               "2026-12-26T04:21:42.111056850Z google.protobuf.runtime_version.VersionError: Detected incompatible versions\n\n"
               "Warning events:\nBackOff\n\nMost recent connection error: dagster.X: no\nSome.OtherError: later")

    now = {"__typename": "PythonError", "message": message}

    async def query(*a, **k):
        return {"workspaceOrError": {"locationEntries": [{"name": "x", "displayMetadata": [{"key": "commit_hash", "value": "abc"}],
                                                          "locationOrLoadError": now}]}}
    monkeypatch.setattr(dagster_plus_client, "query", query)
    ask = lambda location, commit: asyncio.run(gp.on_dagster_plus("o", "us", "t", "d", location, commit))
    assert ask("x", "abc") == {"reason": "google.protobuf.runtime_version.VersionError: Detected incompatible versions"}
    assert ask("x", "older") == ask("y", "abc") == {}
    now["__typename"] = "RepositoryLocation"
    assert ask("x", "abc") == {"state": "done"}
    assert gp._short("Something is off\nmore") == "Something is off"


DOCKERFILE = "FROM uv AS builder\nRUN uv sync\n\nFROM python:3.12-slim-bookworm\nCOPY --from=builder /app /app\n"


@pytest.fixture
def needs_tesseract(world, monkeypatch):
    async def manifest():
        return {"components": [{"component_type": "lib.OcrExtractorComponent", "dependencies": {"brew": ["tesseract"]}}, {"component_type": "lib.Other", "dependencies": {"brew": ["ffmpeg"]}}]}
    monkeypatch.setattr("app.services.genie_service.fetch_manifest", manifest)
    quick = gp.subprocess.run

    def configure(cmd, cwd, **k):
        done = quick(cmd, cwd, **k)
        path = Path(cwd) / gp.WORKFLOW
        path.write_text(path.read_text(encoding="utf-8").replace("env:\n", 'env:\n  ENABLE_FAST_DEPLOYS: "true"\n'), encoding="utf-8")
        if "--no-pex-deploy" in cmd:
            (Path(cwd) / "Dockerfile").write_text(DOCKERFILE, encoding="utf-8")
        return done
    monkeypatch.setattr(gp.subprocess, "run", configure)
    project = SimpleNamespace(id="p", name="My Demo", components=[SimpleNamespace(id="ocr", component_type="lib.OcrExtractorComponent", attributes={})])
    return lambda: asyncio.run(gp.publish(project, "acme", "us", "mine", "prod", "my-demo", replace=True))


def test_steps_that_need_a_program_are_sent_as_an_image_with_it(world, needs_tesseract):
    needs_tesseract()
    show = lambda f: world.remote.git.show(f"main:{f}")
    assert 'ENABLE_FAST_DEPLOYS: "false"' in show(gp.WORKFLOW.as_posix()) and ".venv" in show(".dockerignore").splitlines()
    ran = show("Dockerfile").split("FROM python")[1]
    assert "apt-get install -y --no-install-recommends tesseract-ocr" in ran and "ffmpeg" not in ran
    (world.root / "new.txt").write_text("x", encoding="utf-8")
    needs_tesseract()
    assert show("Dockerfile").count("tesseract-ocr") == 1


def test_a_project_that_was_sent_the_quick_way_before_keeps_its_own_workflow(world, needs_tesseract):
    world.publish()
    path = world.root / gp.WORKFLOW
    path.write_text(path.read_text(encoding="utf-8") + "# mine\n", encoding="utf-8")
    needs_tesseract()
    now = path.read_text(encoding="utf-8")
    assert "# mine" in now and 'ENABLE_FAST_DEPLOYS: "false"' in now and (world.root / "Dockerfile").exists()


def test_a_hybrid_deployment_is_not_sent_the_quick_way(world, monkeypatch):
    before = dagster_plus_client.query

    async def query(org, deployment, token, q, *a, **k):
        return {"currentDeployment": {"agentType": "HYBRID"}} if q == gp._AGENT else await before(org, deployment, token, q, *a, **k)
    monkeypatch.setattr(dagster_plus_client, "query", query)
    with pytest.raises(gp.PublishError, match="Hybrid"):
        world.publish()
    assert not world.remote.heads


def test_without_docker_a_deployment_that_needs_it_points_to_github(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from app.services import github_publish, serverless_publish_service as direct
    monkeypatch.setattr(github_publish, "can_deploy_from_here", lambda: True)
    monkeypatch.setattr(github_publish, "prepare_pyproject", lambda folder: None)
    monkeypatch.setattr(direct.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=1, stdout="", stderr="Error: Docker must be installed locally to deploy to Dagster Cloud Serverless\n/bin/sh: docker: command not found"))
    with pytest.raises(RuntimeError, match="Publish through GitHub instead") as problem:
        direct.run_serverless_deploy(tmp_path, "shop.definitions", "org", "not-a-token", "serverless", "shop", log=lambda line: None)
    assert "command not found" not in str(problem.value)


def test_the_build_machine_gets_room_first():
    import yaml
    text = "on: push\njobs:\n  go:\n    runs-on: ubuntu-latest\n    steps:\n      # First\n      - name: Checkout\n        uses: actions/checkout@v5\n"
    out = gp.with_room(text)
    assert [s["name"] for s in yaml.safe_load(out)["jobs"]["go"]["steps"]] == ["Make room on the disk", "Checkout"]
    assert gp.with_room(out) == out and gp.with_room("name: other\n") == "name: other\n"


def test_the_page_starts_with_where_the_project_was_published_last(tmp_path, monkeypatch):
    from app.api import connections

    async def query(*a, **k):
        return {"fullDeployments": [{"deploymentName": "prod"}, {"deploymentName": "staging"}]}
    monkeypatch.setattr(dagster_plus_client, "query", query)
    monkeypatch.setattr(connections, "_project", lambda pid: SimpleNamespace(dagster_plus_deployment=None))
    monkeypatch.setattr(connections.project_service, "_get_project_dir", lambda p: tmp_path)
    monkeypatch.setattr(connections.cloud_sign_in, "account", lambda p: {"organization": "acme", "region": "us", "token": "t"})
    last = lambda: asyncio.run(connections.deployments("p"))["last_published"]
    assert last() is None
    workflow = tmp_path / gp.WORKFLOW
    workflow.parent.mkdir(parents=True)
    text = 'env:\n  DAGSTER_CLOUD_ORGANIZATION: "acme"\njobs:\n  x:\n    with:\n      deployment: "%s"\n'
    workflow.write_text(text % "staging", encoding="utf-8")
    assert last() == "staging"
    workflow.write_text(text % "gone", encoding="utf-8")
    assert last() is None
    workflow.write_text((text % "staging").replace("acme", "another"), encoding="utf-8")
    assert last() is None
