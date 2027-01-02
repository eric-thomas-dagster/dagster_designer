"""Changing what is live on Dagster+ through a pull request: GitHub and Dagster+ are played by small fakes."""
import asyncio
import base64
from types import SimpleNamespace

import pytest
import yaml

from app.services import dagster_plus_preview_service, genie_service, mcp_tools, plus_change, plus_live, promotion_service
from app.services.drafts_service import Draft
from app.services.mcp_protocol import ToolError
from app.services.promotion_config import RepoMapping

HOME = RepoMapping(org="acme", location="shop", owner_repo="acme/shop", default_branch="main", defs_subdir="src/shop/defs")
PROJECT = SimpleNamespace(id="p", name="Shop", is_dagster_plus=True, dagster_plus_org="acme", dagster_plus_deployment="prod", dagster_plus_region="us")
CATALOG = {"components": [
    {"id": "maker", "component_type": "dagster_community_components.MakerComponent", "agent_hints": {"requires_pip": ["litellm>=1.30.0", "pandas"]}},
    {"id": "community_component_installer", "component_type": "dagster_community_components.CommunityComponentInstallerComponent"}]}
TOML = '[project]\nname = "shop"\ndependencies = [ "dagster", "pandas>=2", ]\n'


class Hub:
    """One repository, in memory."""

    def __init__(self, files):
        self.repo, self.kept, self.commits = "acme/shop", dict(files), []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def files(self, ref):
        return list(self.kept)

    async def read(self, path, ref):
        return self.kept.get(path)

    async def commit(self, branch, start, files, message):
        self.commits.append((branch, start, files))
        return "c" * 40

    async def call(self, method, path, **kw):
        if method == "POST" and path == "/pulls":
            return {"html_url": "https://github.com/acme/shop/pull/7", "number": 7}
        if path == "/pulls/7":
            return {"state": "open", "html_url": "https://github.com/acme/shop/pull/7", "head": {"ref": "designer/x", "sha": "c" * 40, "repo": {"full_name": "acme/shop"}}}
        if path == "/actions/runs":
            if self.runs is None:
                raise plus_change.ChangeError("may not")
            return {"workflow_runs": self.runs}


@pytest.fixture
def hub(monkeypatch):
    made = Hub({"pyproject.toml": TOML, "src/shop/defs/orders/defs.yaml": "type: dagster_community_components.MakerComponent\nattributes:\n  asset_name: orders\n  rows: 1\n"})

    async def manifest():
        return CATALOG

    async def component(cid):
        return CATALOG["components"][0], {"attributes": {"asset_name": {"type": "string"}, "rows": {"type": "integer"}, "note": {"type": "string"}}}

    async def home(*_a, **_k):
        return HOME

    async def catalog():
        return {c["id"]: c for c in CATALOG["components"]}

    monkeypatch.setattr(genie_service, "fetch_manifest", manifest)
    monkeypatch.setattr(mcp_tools, "_component", component)
    monkeypatch.setattr(mcp_tools, "_catalog", catalog)
    monkeypatch.setattr(plus_change, "home_of", home)
    monkeypatch.setattr(plus_change, "GitHub", lambda repo: made)
    return made


def suggest(**kw):
    return asyncio.run(plus_live.suggest(PROJECT, "shop", kw.get("add", []), kw.get("update", []), kw.get("remove", []), "", kw.get("pull_request")))


def test_a_new_step_brings_the_library_and_what_it_runs_on(hub):
    out = suggest(add=[{"component_id": "maker", "name": "Café list", "settings": {"rows": 3, "note": "Crème — ok"}}])
    branch, start, files = hub.commits[0]
    assert start == "main" and branch.startswith("designer/") and out["number"] == 7
    step = files["src/shop/defs/café_list/defs.yaml"]
    assert "Crème — ok" in step and yaml.safe_load(step)["type"] == "dagster_community_components.MakerComponent"
    assert '"dagster-community-components",' in files["pyproject.toml"] and '"litellm>=1.30.0",' in files["pyproject.toml"]
    assert files["pyproject.toml"].count("pandas") == 1 and len(files) == 2  # no copy of the library's code


def test_a_project_with_the_installer_lists_the_component_there(hub):
    hub.kept["src/shop/defs/community_component_installer/defs.yaml"] = "type: x\nattributes:\n  components: [other]\n"
    suggest(add=[{"component_id": "maker", "name": "new", "settings": {}}])
    files = hub.commits[0][2]
    assert yaml.safe_load(files["src/shop/defs/community_component_installer/defs.yaml"])["attributes"]["components"] == ["other", "maker"]
    assert "pyproject.toml" not in files


def test_changing_and_removing_a_step(hub):
    suggest(update=[{"step": "orders", "settings": {"rows": 5}}])
    assert yaml.safe_load(hub.commits[0][2]["src/shop/defs/orders/defs.yaml"])["attributes"] == {"asset_name": "orders", "rows": 5}
    suggest(remove=["orders"], pull_request=7)
    assert hub.commits[1] == ("designer/x", None, {"src/shop/defs/orders/defs.yaml": None})


def test_nothing_is_sent_when_something_is_wrong(hub):
    with pytest.raises(ToolError) as e:
        suggest(add=[{"component_id": "maker", "name": "orders", "settings": {}}, {"component_id": "maker", "name": "b", "settings": {"rowz": 1}}], remove=["gone"])
    assert "already a step called 'orders'" in str(e.value) and "rowz" in str(e.value) and "no step 'gone'" in str(e.value)
    assert not hub.commits


@pytest.mark.parametrize("change", [{"add": [{"component_id": "maker", "name": "b", "settings": {"note": "(hidden)"}}]}, {"update": [{"step": "orders", "settings": {"note": "(hidden)"}}]}])
def test_what_stands_for_a_secret_is_not_sent(hub, change):
    with pytest.raises(ToolError, match="stands for a secret"):
        suggest(**change)
    assert not hub.commits


def test_where_a_code_location_lives():
    assert plus_change.github_repo("https://github.com/acme/shop/tree/abc/sub") == "acme/shop"
    assert plus_change.github_repo("https://gitlab.com/acme/shop") is None
    paths = ["a/src/one/defs/x/defs.yaml", "b/src/two/defs/y/defs.yaml", "b/src/two/defs/deep/defs/z.yaml", "defs/readme.md"]
    assert plus_change.defs_folder(paths, "two") == "b/src/two/defs"
    assert plus_change.defs_folder(paths, "three") is None


def test_dependencies_keep_their_file_as_it_is():
    assert plus_change.with_requirements(TOML, ["Pandas"]) == TOML
    has = '[project]\nname = "x"\ndependencies = [\n    %s,  # ours\n    "pandas",\n]\n'
    for now, after in (("'lib-x'", "'lib-x>=1.2.3'"), ('"lib-x[a,b]>=1.0,<2"', '"lib-x[a,b]>=1.2.3"'), ('"lib_x==1.2.2"', '"lib_x>=1.2.3"'), ('"lib-x==1.2.4"', None), ('"lib-x>=1.2.3"', None),
                       ('"lib-x @ https://example.com/a.zip"', None)):
        assert plus_change.with_requirements(has % now, ["lib-x>=1.2.3"]) == has % (after or now)
    assert plus_change.with_requirements(has % "'lib-x'", ["lib-x"]) == has % "'lib-x'"
    both = plus_change.with_requirements(TOML, ["requests", "requests>=2.28.0"])
    assert both.count("requests") == 1 and '"requests>=2.28.0"' in both
    with pytest.raises(plus_change.ChangeError):
        plus_change.with_requirements('[project]\nname = "x"\n', ["pandas"])


def test_dagster_plus_has_the_last_word_on_a_pull_request(hub, monkeypatch):
    sent = "c" * 40
    here = {"commit": "older", "loaded": False, "problem": None}

    async def ask(*_a, **_k):
        return {"branchDeployments": {"nodes": [{"deploymentName": "bd1", "branchDeploymentGitMetadata": {"pullRequestUrl": "https://github.com/acme/shop/pull/7"}}]}}

    async def locations(*_a, **_k):
        return {"shop": here}

    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(plus_change, "locations", locations)
    now = lambda: asyncio.run(plus_change.progress(PROJECT, "shop", "acme/shop", 7))  # noqa: E731
    hub.runs = []
    assert now()["state"] == "waiting"
    hub.runs = None  # a sign-in that may not see builds
    assert now()["state"] == "building" and now()["details"].endswith("/pull/7/checks")
    hub.runs = [{"status": "in_progress", "conclusion": None, "html_url": "run"}]
    assert now()["state"] == "building"
    hub.runs = [{"status": "completed", "conclusion": "failure", "html_url": "run"}]
    assert now()["state"] == "failed" and now()["details"] == "run"
    here["commit"] = sent  # Built and sent. GitHub stopped waiting for a copy that only has no server yet.
    assert now()["state"] == "starting" and now()["deployment"] == "bd1"
    here.update(loaded=True)
    assert now()["state"] == "ready" and now()["deployment"] == "bd1"
    here.update(loaded=False, problem="ImportError: no")
    assert now()["reason"] == "ImportError: no"


def test_a_copy_without_a_server_is_woken_until_it_starts(monkeypatch):
    asked, servers, clock = [], [], [100.0]

    async def ask(_project, gql, deployment=None, _variables=None):
        asked.append(gql.split()[0])
        return {"agents": [{"codeServerStates": servers}]}

    monkeypatch.setattr(plus_change, "_ask", ask)
    monkeypatch.setattr(plus_change, "_next_wake", {})
    monkeypatch.setattr(plus_change.time, "monotonic", lambda: clock[0])

    def at(seconds):
        clock[0] = 100.0 + seconds
        asked.clear()
        asyncio.run(plus_change._wake(PROJECT, "copy", "shop", "abc"))
        return list(asked)

    assert at(0) == [] and at(30) == []  # Just sent: it may start by itself.
    assert at(50) == ["{", "mutation"]
    assert at(60) == []
    assert at(115) == ["{", "mutation"]  # Not every agent acts on it, so it is asked again.
    servers.append({"locationName": "shop", "status": "STARTING"})
    assert at(400) == ["{"]  # Starting: a reload would make it start over.


def test_a_draft_never_takes_the_place_of_a_step_that_is_there(hub, monkeypatch):
    monkeypatch.setattr(promotion_service.project_service, "get_project", lambda _i: PROJECT)
    monkeypatch.setattr(promotion_service, "update_draft", lambda *_a, **_k: None)

    async def branch(*_a, **_k):
        return "main"

    monkeypatch.setattr(promotion_service, "_resolve_target_git_branch", branch)
    draft = Draft(project_id="p", location_name="shop", deployment_name="prod", component_id="MakerComponent[0]",
                  component_type="ds_1.components.maker.component.MakerComponent", attributes="type: x\nattributes: {asset_name: orders}\n")
    out = asyncio.run(promotion_service.promote_draft("p", draft, "acme", "t"))
    assert "src/shop/defs/orders_2/defs.yaml" in out["files_written"] and out["cleared_state"] is None


def test_opening_a_pull_request_deletes_nothing_from_the_live_deployment(monkeypatch):
    async def never(*_a, **_k):
        raise AssertionError("asked Dagster+ to delete something")

    monkeypatch.setattr(dagster_plus_preview_service, "dp_query", never)
    monkeypatch.setattr(dagster_plus_preview_service, "_remote_previews", {})
    assert asyncio.run(dagster_plus_preview_service.clear_preview_state_for_draft(PROJECT, "prod", "shop", "Job[0]")) is None


def test_a_live_project_is_only_for_the_tools_that_can_use_it(monkeypatch):
    rows = [{"id": "p", "name": "Shop", "is_dagster_plus": True}, {"id": "q", "name": "Mine"}]
    monkeypatch.setattr(mcp_tools.project_service, "list_projects_summary", lambda: rows)
    monkeypatch.setattr(mcp_tools.project_service, "get_project", lambda i: i)
    with pytest.raises(ToolError, match="suggest_change"):
        mcp_tools._project("Shop")
    assert mcp_tools._project("Shop", live=True) == "p" and mcp_tools._project("Mine", live=None) == "q"
    with pytest.raises(ToolError, match="add_steps"):
        mcp_tools._project("Mine", live=True)


def test_reading_a_file_from_github(monkeypatch):
    monkeypatch.setattr(plus_change.promotion_config, "get_github_token", lambda: "t")
    gh = plus_change.GitHub("acme/shop")

    async def call(*_a, **_k):
        return {"content": base64.b64encode("Crème".encode("utf-8")).decode()}

    gh.call = call
    assert asyncio.run(gh.read("a", "main")) == "Crème"


def test_settings_that_need_a_newer_library_ask_for_it(hub):
    steps = {"new": ("maker", {"rows": 1})}
    files = asyncio.run(plus_change.files_for_steps(hub, HOME, "main", steps, since=["0.10.99", "0.10.344"]))
    assert '"dagster-community-components>=0.10.344",' in files["pyproject.toml"]


def test_a_step_brings_every_package_it_says_it_needs():
    entry = {"dependencies": {"pip": ["dlt[duckdb]>=0.4.0", "pandas>=1.5.0", "dagster"]}, "agent_hints": {"requires_pip": ["dlt", "sklearn", "litellm>=1.30.0"]}}
    assert plus_change.packages_of(entry) == ["dlt[duckdb]>=0.4.0", "scikit-learn", "litellm>=1.30.0"]
    assert plus_change.packages_of({}) == []


def test_a_new_copy_is_looked_after_with_nobody_watching(monkeypatch):
    states, naps = [RuntimeError("gone for a moment"), "building", "ready"], []

    async def progress(_project, location, repo, number):
        assert (location, repo, number) == ("shop", "acme/shop", 7)
        if isinstance(now := states.pop(0), Exception):
            raise now
        return {"state": now}

    async def nap(seconds):
        naps.append(seconds)

    monkeypatch.setattr(plus_change, "progress", progress)

    async def run():
        plus_change.see_through(PROJECT, "shop", "https://github.com/acme/shop/pull/7")
        with monkeypatch.context() as m:
            m.setattr(plus_change.asyncio, "sleep", nap)
            await asyncio.gather(*plus_change._watched)

    asyncio.run(run())
    assert states == [] and len(naps) == 2 and not plus_change._watched
