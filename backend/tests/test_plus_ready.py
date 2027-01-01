import subprocess
from types import SimpleNamespace

import pytest
import yaml
from fastapi.testclient import TestClient

from app.api import projects, templates_registry
from app.main import app
from app.services import plus_ready


@pytest.fixture
def root(tmp_path):
    (tmp_path / "p" / "data").mkdir(parents=True)
    return tmp_path / "p"


def step(root, name, _type="x.Y", **attributes):
    folder = root / "src" / "demo" / "defs" / name
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "defs.yaml").write_text(yaml.safe_dump({"type": _type, "attributes": attributes}), encoding="utf-8")


def kinds(root):
    return [(f["kind"], f["step"], f["sure"]) for f in plus_ready.check(root)]


def test_a_file_outside_the_project_is_found_and_copied_in(root, tmp_path):
    (tmp_path / "orders.csv").write_text("a\n1\n", encoding="utf-8")
    (root / "data" / "orders.csv").write_text("another one", encoding="utf-8")
    step(root, "orders", file_path=str(tmp_path / "orders.csv"))
    [found] = plus_ready.check(root)
    assert (found["kind"], found["sure"], found["fix"]) == ("outside", True, "Copy it into the project")
    name, settings, now_at = plus_ready.fix(root, found["id"])
    assert (name, settings, now_at) == ("orders", {"file_path": "{{ project_root }}/data/orders-2.csv"}, "data/orders-2.csv")
    assert (root / "data" / "orders-2.csv").read_text(encoding="utf-8") == "a\n1\n"
    assert (root / "data" / "orders.csv").read_text(encoding="utf-8") == "another one"
    step(root, "orders", **settings)
    assert plus_ready.check(root) == []
    with pytest.raises(LookupError):
        plus_ready.fix(root, found["id"])


def test_a_folder_deep_in_an_agent_keeps_its_other_settings_and_leaves_secrets_behind(root, tmp_path):
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "rules.md").write_text("be kind", encoding="utf-8")
    (tmp_path / "docs" / ".env").write_text("KEY=1", encoding="utf-8")
    steps = [{"id": "a", "op": "llm_call", "prompt": f"look in {tmp_path}"}, {"id": "b", "op": "tool_use_loop", "working_directory": str(tmp_path / "docs")}]
    step(root, "agent", steps=steps)
    [found] = plus_ready.check(root)
    _, settings, _ = plus_ready.fix(root, found["id"])
    assert settings == {"steps": [steps[0], {**steps[1], "working_directory": "data/docs"}]}
    assert sorted(f.name for f in (root / "data" / "docs").iterdir()) == ["rules.md"]


def test_the_projects_folder_isnt_filled_in_inside_an_agent(root):
    (root / "data" / "docs").mkdir(parents=True, exist_ok=True)
    steps = [{"id": "a", "op": "claude_code", "working_directory": "{{ project_root }}/data/docs"}]
    step(root, "helper", steps=steps, source={"kind": "file", "path": "{{ project_root }}/data"})
    [found] = [f for f in plus_ready.check(root) if f["kind"] not in ("program",)]
    assert (found["kind"], found["at"], found["sure"]) == ("unfilled", ["steps", 0, "working_directory"], True)
    assert plus_ready.fix(root, found["id"])[1] == {"steps": [{**steps[0], "working_directory": "data/docs"}]}


def test_what_goes_along_or_is_online_is_fine(root):
    (root / "data" / "a.csv").write_text("a", encoding="utf-8")
    step(root, "a", file_path="data/a.csv", other="{{ project_root }}/data/a.csv", bucket="s3://b/tmp/x.csv", api="https://example.com/users/", database="md:shop",
         description="Reads /Users/me/a.csv from localhost", receipts="{{ env.DESIGNER_RECEIPTS }}")
    assert plus_ready.check(root) == []


def test_a_project_file_written_as_this_computer_sees_it_is_pointed_to_in_the_project(root):
    (root / "data" / "a.csv").write_text("a", encoding="utf-8")
    step(root, "a", file_path=str(root / "data" / "a.csv"))
    [found] = plus_ready.check(root)
    assert found["kind"] == "written_here"
    assert plus_ready.fix(root, found["id"])[1] == {"file_path": "{{ project_root }}/data/a.csv"}


def test_what_only_works_on_this_computer(root, monkeypatch):
    monkeypatch.delenv("SHOP_URL", raising=False)
    (root / ".env").write_text("SHOP_URL=postgres://me:hidden@localhost:5432/shop\n", encoding="utf-8")
    step(root, "db", database="data/shop.duckdb")
    step(root, "server", host="localhost", url="{{ env.SHOP_URL }}")
    step(root, "agent", steps=[{"id": "a", "op": "claude_code"}, {"id": "b", "op": "approve", "approval_dir": "data/approvals"}, {"id": "c", "op": "approve", "approval_dir": "s3://b/a"}])
    assert sorted(kinds(root)) == [("approval", "agent", True), ("database", "db", False), ("key", "server", True), ("program", "agent", True), ("server", "server", True)]
    assert kinds(root)[-1][2] is False
    assert "hidden" not in str(plus_ready.check(root))


def test_approvals_in_slack_teams_or_email_need_cloud_storage_too(root):
    step(root, "slack", target="agentic_pipeline", approval_dir="data/approvals", slack_channel="#ok")
    step(root, "teams", approval_dir="{{ project_root }}/approvals")
    step(root, "email", approval_dir="gs://b/approvals")
    step(root, "starts_a_run", target="run_request", approval_dir="data/approvals")
    assert sorted(kinds(root)) == [("approval", "slack", True), ("approval", "teams", True)]
    said = {f["step"]: f["text"] for f in plus_ready.check(root)}
    assert "run_request" in said["teams"] and "run_request" not in said["slack"]


def test_a_path_in_somebodys_own_code(root, tmp_path):
    (tmp_path / "rates.json").write_text("{}", encoding="utf-8")
    code = root / "src" / "demo" / "defs" / "mine.py"
    code.parent.mkdir(parents=True)
    code.write_text(f'NOTE = "/Users/nobody/not-there.csv"\nRATES = open("{(tmp_path / "rates.json").as_posix()}")\n', encoding="utf-8")
    found = [f for f in plus_ready.check(root) if f["kind"] == "code"]
    if plus_ready.is_local((tmp_path / "rates.json").as_posix()):
        assert [f["at"] for f in found] == [["src/demo/defs/mine.py", 2]]


def test_a_file_git_skips_only_matters_through_github(root):
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    (root / ".gitignore").write_text("*.csv\n", encoding="utf-8")
    (root / "data" / "a.csv").write_text("a", encoding="utf-8")
    step(root, "a", file_path="data/a.csv")
    assert [(f["kind"], f["step"], f["only"]) for f in plus_ready.check(root)] == [("skipped", "a", "github")]


def test_the_routes(root, tmp_path, monkeypatch):
    (tmp_path / "orders.csv").write_text("a\n", encoding="utf-8")
    step(root, "orders", file_path=str(tmp_path / "orders.csv"))
    monkeypatch.setattr(projects.project_service, "get_project", lambda pid: SimpleNamespace(id=pid) if pid == "p" else None)
    monkeypatch.setattr(projects.project_service, "_get_project_dir", lambda p: root)
    saved = []

    async def update(name, request):
        saved.append((name, request.project_id, request.attributes))
    monkeypatch.setattr(templates_registry, "update_component_instance_attributes", update)
    client = TestClient(app)
    [found] = client.get("/api/v1/projects/p/ready-for-plus").json()["findings"]
    assert client.post("/api/v1/projects/p/ready-for-plus/fix", json={"id": found["id"]}).json() == {"step": "orders", "now_at": "data/orders.csv"}
    assert saved == [("orders", "p", {"file_path": "{{ project_root }}/data/orders.csv"})]
    assert client.post("/api/v1/projects/p/ready-for-plus/fix", json={"id": "gone"}).status_code == 409
    assert client.get("/api/v1/projects/none/ready-for-plus").status_code == 404


def test_claude_code_as_the_model_of_a_step(root):
    step(root, "felt", model="claude-code/claude-opus-5-6")
    step(root, "note", steps=[{"id": "a", "op": "extract", "model": "claude-code/claude-opus-5-6"}, {"id": "b", "op": "llm_call", "model": "claude-code/claude-opus-5-6"}])
    step(root, "other", model="gpt-5.4-mini", description="claude-code/ is only talked about here")
    assert sorted(kinds(root)) == [("program", "felt", True), ("program", "note", True)]


@pytest.mark.parametrize("kind", ["DataframeToExcelComponent", "DataframeToCsvComponent"])
def test_a_result_file_and_remembered_answers_would_be_gone(root, kind):
    step(root, "excel", _type=f"dagster_community_components.{kind}", file_path="replies.xlsx")
    step(root, "ask", remember_answers_in=".answers/a.json")
    step(root, "read", file_path="data/in.csv")
    assert sorted(kinds(root)) == [("forgotten", "ask", False), ("written", "excel", False)]
    assert "pay" in next(f for f in plus_ready.check(root) if f["kind"] == "forgotten")["text"]
    step(root, "excel", _type=f"dagster_community_components.{kind}", file_path="s3://shop/replies.xlsx")
    step(root, "ask", remember_answers_in="s3://shop/.answers/a.json")
    assert kinds(root) == []


def test_a_folder_read_with_a_pattern_can_be_copied(root, tmp_path_factory):
    photos = tmp_path_factory.mktemp("away") / "photos"
    photos.mkdir()
    (photos / "mug.jpg").write_bytes(b"x")
    step(root, "photos", path=f"{photos.as_posix()}/*.[jp][pn]g")
    found, = plus_ready.check(root)
    assert found["title"] == "The folder photos isn't in your project" and found["fix"]
    name, settings, within = plus_ready.fix(root, found["id"])
    assert (name, settings, within) == ("photos", {"path": "{{ project_root }}/data/photos/*.[jp][pn]g"}, "data/photos")
    assert (root / "data/photos/mug.jpg").exists()
    step(root, "photos", **settings)
    assert plus_ready.check(root) == []


def test_the_same_file_is_copied_once(root, tmp_path_factory):
    away = tmp_path_factory.mktemp("away")
    (away / "orders.csv").write_text("a", encoding="utf-8")
    for n in ("one", "two"):
        step(root, n, file_path=str(away / "orders.csv"))
    for f in plus_ready.check(root):
        name, settings, _ = plus_ready.fix(root, f["id"])
        step(root, name, **settings)
    assert [p.name for p in (root / "data").iterdir()] == ["orders.csv"] and plus_ready.check(root) == []
    (away / "orders.csv").write_text("b", encoding="utf-8")
    step(root, "three", file_path=str(away / "orders.csv"))
    assert plus_ready.fix(root, plus_ready.check(root)[0]["id"])[2] == "data/orders-2.csv"


def test_a_folder_that_goes_to_cloud_storage_is_kept(root):
    step(root, "pictures", output_dir="ideas_pictures")
    assert kinds(root) == [("written", "pictures", False)]
    step(root, "saved", _type="x.ObjectStoreCopyAssetComponent", source_url="ideas_pictures", dest_url="s3://shop/ideas_pictures")
    assert kinds(root) == []


PACKED = '[project]\nname = "p"\ndependencies = [ "dagster",]\n\n[tool.hatch.build.targets.wheel.force-include]\n"pyproject.toml" = "pyproject.toml"\n'


def test_files_read_through_the_project_folder_go_in_the_package(tmp_path):
    """Dagster+ installs the project, and `{{ project_root }}` is then where the package is, not where its files were."""
    import tomllib
    toml = tmp_path / "pyproject.toml"
    toml.write_text(PACKED, encoding="utf-8")
    for f in ("data/a.csv", "data/photos/1.jpg", "my files/b.csv", "src/p/defs/one/own.csv"):
        (tmp_path / f).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / f).write_text("x", encoding="utf-8")
    values = {"a": "{{ project_root }}/data/a.csv", "b": "{{ project_root }}/data/photos/*.jpg", "c": "{{ project_root }}/my files/b.csv",
              "d": "{{ project_root }}/src/p/defs/one/own.csv", "e": "{{ project_root }}/made/later.xlsx", "f": "s3://box/x.csv", "g": "{{ project_root }}"}
    (tmp_path / "src/p/defs/one/defs.yaml").write_text(yaml.safe_dump({"type": "x.Y", "attributes": values}), encoding="utf-8")
    included = lambda: tomllib.loads(toml.read_text(encoding="utf-8"))["tool"]["hatch"]["build"]["targets"]["wheel"]["force-include"]
    assert plus_ready.pack_files(tmp_path) == ["data", "my files", "src/p/defs/one/own.csv"]
    assert included() == {p: p for p in ("pyproject.toml", "data", "my files", "src/p/defs/one/own.csv")}
    assert plus_ready.pack_files(tmp_path) == []
    # Naming something that is gone would keep the project from being installed.
    (tmp_path / "my files/b.csv").unlink()
    (tmp_path / "my files").rmdir()
    assert plus_ready.pack_files(tmp_path) == [] and "my files" not in included()


def test_a_project_packed_another_way_is_left_alone(tmp_path):
    (tmp_path / "pyproject.toml").write_text('[project]\nname = "p"\n', encoding="utf-8")
    assert plus_ready.pack_files(tmp_path) == [] and (tmp_path / "pyproject.toml").read_text(encoding="utf-8") == '[project]\nname = "p"\n'


def test_a_folder_that_is_there_already_is_used_again(tmp_path):
    for d, text in (("out/photos", "x"), ("p/photos", "x"), ("q/photos", "y")):
        (tmp_path / d / "sub").mkdir(parents=True)
        (tmp_path / d / "sub/1.jpg").write_text(text, encoding="utf-8")
    assert plus_ready._free_name(tmp_path / "p", tmp_path / "out/photos") == tmp_path / "p/photos"
    assert plus_ready._free_name(tmp_path / "q", tmp_path / "out/photos") == tmp_path / "q/photos-2"


@pytest.mark.parametrize("loads", [True, False])
def test_everything_is_copied_with_one_check_or_nothing_is_changed(root, tmp_path, monkeypatch, loads):
    from app.services.asset_introspection_service import asset_introspection_service
    (tmp_path / "orders.csv").write_text("a\n", encoding="utf-8")
    (tmp_path / "bills.csv").write_text("b\n", encoding="utf-8")
    for name, file in (("orders", "orders"), ("again", "orders"), ("bills", "bills")):
        step(root, name, file_path=str(tmp_path / f"{file}.csv"))
    old = {p: p.read_text(encoding="utf-8") for p in root.glob("**/defs.yaml")}
    project = SimpleNamespace(id="p", components=[], custom_lineage=[], asset_field_overrides={})
    checks, saved = [], []
    for service in (projects.project_service, templates_registry.project_service):
        monkeypatch.setattr(service, "get_project", lambda pid: project)
        monkeypatch.setattr(service, "_get_project_dir", lambda p: root)
        monkeypatch.setattr(service, "update_project", lambda pid, u: saved.append(u))

    async def validate(p):
        checks.append(p)
        return loads, None if loads else "no such file"
    monkeypatch.setattr(asset_introspection_service, "validate_project_defs_async", validate)
    r = TestClient(app).post("/api/v1/projects/p/ready-for-plus/fix-all")
    assert len(checks) == 1
    if loads:
        assert sorted(r.json()["steps"]) == ["again", "bills", "orders"]
        assert plus_ready.check(root) == []
        assert sorted(f.name for f in (root / "data").iterdir()) == ["bills.csv", "orders.csv"]
    else:
        assert r.status_code == 400 and {p: p.read_text(encoding="utf-8") for p in old} == old


def test_knowledge_kept_in_a_folder_is_pointed_out_and_the_projects_database_named(root):
    def base(name, write=None, **more):
        step(root, name, "x.ContextEngineeringPipelineComponent", steps=[{"op": "chunk"}, {"op": "write_vector_store", **(write or {})}], **more)
    base("plain")
    base("lance", {"provider": "lancedb"})
    base("local", {"provider": "chromadb"}, vector_store_resource_key="here")
    base("served", {"provider": "chromadb"}, vector_store_resource_key="there")  # a server, so it stays
    base("pg", {"provider": "pgvector"}, vector_store_resource_key="main_db")
    base("bucket", {"provider": "lancedb", "connection_string": "s3://b/kb"})
    step(root, "graph", "x.KnowledgeGraphBuilderComponent", steps=[{"op": "write_graph", "provider": "networkx", "path": "./g.json"}])
    step(root, "neo", "x.KnowledgeGraphBuilderComponent", graph_resource_key="n", steps=[{"op": "write_graph"}])
    step(root, "here", "x.ChromaResourceComponent", resource_key="here")
    step(root, "there", "x.ChromaResourceComponent", resource_key="there", host="https://chroma.example.com")
    found = {f["step"]: f["text"] for f in plus_ready.check(root)}
    assert set(found) == {"plain", "lance", "local", "graph"}
    assert "choose there under Keep it in" in found["plain"] and "connect a database" in found["graph"]
    step(root, "main_db", "x.PostgresResourceComponent", resource_key="main_db", host="db.example.com")
    assert "choose main_db under Keep it in" in {f["step"]: f["text"] for f in plus_ready.check(root)}["graph"]
    step(root, "main_db", "x.PostgresResourceComponent", resource_key="main_db", host="localhost")  # Dagster+ can't reach that one
    assert "connect a database" in {f["step"]: f["text"] for f in plus_ready.check(root) if f["kind"] == "database"}["graph"]


def test_hermes_on_a_server_is_there_on_dagster_plus_too(root):
    step(root, "here", steps=[{"id": "a", "op": "hermes"}])
    step(root, "there", steps=[{"id": "a", "op": "hermes", "server_url_env_var": "HERMES_SERVER_URL", "server_key_env_var": "HERMES_SERVER_KEY"}])
    assert [k for k in kinds(root) if k[0] == "program"] == [("program", "here", True)]


@pytest.mark.parametrize("name, setting", [("a.json", "credentials_path"), ("service-account.json", "file_path"), ("id_rsa", "path"), ("plain.json", "file_path"), ("store.pem", "file_path")])
def test_a_key_is_never_offered_to_be_copied(root, tmp_path, name, setting):
    (tmp_path / name).write_text('{"private_key": "x"}', encoding="utf-8")
    step(root, "events", **{setting: str(tmp_path / name)})
    [found] = plus_ready.check(root)
    assert (found["kind"], found["fix"], found["sure"]) == ("key_file", None, True)
    with pytest.raises(LookupError):
        plus_ready.fix(root, found["id"])


def test_a_watched_folder_is_not_copied_since_nothing_new_would_come(root, tmp_path):
    (tmp_path / "in").mkdir()
    step(root, "new", directory_path=str(tmp_path / "in"))
    step(root, "video", path=f"{tmp_path / 'in'}/{{partition_key}}")
    found = plus_ready.check(root)
    assert [(f["kind"], f["fix"]) for f in found] == [("watched", None)] * 2 and all("in, on this computer" in f["title"] for f in found)
    step(root, "new", directory_path="s3://shop/in")
    step(root, "video", path="s3://shop/in/{partition_key}")
    assert plus_ready.check(root) == []


def test_a_folder_inside_one_that_is_saved_is_kept_too(root):
    step(root, "sound", output_dir="videos/sound")
    step(root, "saved", _type="x.ObjectStoreCopyAssetComponent", source_url="videos", dest_url="s3://shop/videos")
    assert kinds(root) == []


def test_a_site_that_is_put_online_is_kept_there_but_a_blog_needs_its_posts_again(root):
    step(root, "page", _type="x.StaticSiteComponent", asset_name="page", output_dir="site", site_type="dashboard")
    assert kinds(root) == [("written", "page", False)]
    step(root, "host", _type="x.StaticSitePublishComponent", asset_name="host", upstream_asset_key="page", target="vercel")
    assert kinds(root) == []
    step(root, "page", _type="x.StaticSiteComponent", asset_name="page", output_dir="site", site_type="blog")
    assert kinds(root) == [("written", "page", False)]


@pytest.fixture
def project(root, monkeypatch):
    from app.models.project import ComponentInstance
    from app.services import component_dependencies
    step(root, "report", file_path="report.xlsx", _type="x.DataframeToExcelComponent")
    project = SimpleNamespace(id="p", components=[ComponentInstance(id="report", component_type="x.DataframeToExcelComponent", label="Report", attributes={"file_path": "report.xlsx"}, is_asset_factory=False)],
                              custom_lineage=[], asset_field_overrides={}, saved=[])
    for service in (projects.project_service, templates_registry.project_service):
        monkeypatch.setattr(service, "get_project", lambda pid: project)
        monkeypatch.setattr(service, "_get_project_dir", lambda p: root)
        monkeypatch.setattr(service, "update_project", lambda pid, u: project.saved.append(u))
    monkeypatch.setattr(component_dependencies, "ensure_package_provides", lambda *a, **k: {"upgraded": False, "blocked": None, "failed": None})

    async def latest(v=None):
        return v
    monkeypatch.setattr(templates_registry, "_latest_library_release", latest)
    return project


@pytest.mark.parametrize("loads", [True, False])
@pytest.mark.parametrize("adds", [True, False])
def test_what_it_makes_moves_to_cloud_storage_or_nothing_changes(root, project, monkeypatch, loads, adds):
    from app.services.asset_introspection_service import asset_introspection_service
    old, asked = (root / "src/demo/defs/report/defs.yaml").read_text(encoding="utf-8"), []

    async def validate(p):
        return loads, None if loads else "no such thing"

    async def install(request):
        asked.append([i.instance_name for i in request.items])
        return {"ok": loads, "rolled_back": not loads, "error": None, "validation_error": "no such thing", "results": [{"ok": True}]}
    monkeypatch.setattr(asset_introspection_service, "validate_project_defs_async", validate)
    monkeypatch.setattr(templates_registry, "install_components_batch", install)
    items = [{"component_id": "object_store_copy_asset", "instance_name": "saved", "attributes": {}}] if adds else []
    r = TestClient(app).post("/api/v1/projects/p/ready-for-plus/keep-online", json={
        "changes": {"report": {"file_path": "s3://shop/report.xlsx", "bucket_resource_key": "store"}}, "items": items, "needs_version": "0.10.336"})
    assert asked == ([["saved"]] if adds else [])
    now = (root / "src/demo/defs/report/defs.yaml").read_text(encoding="utf-8")
    if loads:
        assert r.status_code == 200 and "s3://shop/report.xlsx" in now and plus_ready.check(root) == []
    else:
        assert r.status_code == 400 and "no such thing" in r.json()["detail"] and now == old
        assert project.saved[-1].components == project.components


def test_moving_a_step_that_is_gone_says_so(project):
    r = TestClient(app).post("/api/v1/projects/p/ready-for-plus/keep-online", json={"changes": {"gone": {}}, "needs_version": "0.10.336"})
    assert r.status_code == 409


def test_only_the_steps_that_were_just_added_get_copies(root, project, tmp_path):
    (tmp_path / "a.csv").write_text("a", encoding="utf-8")
    step(root, "orders", file_path=str(tmp_path / "a.csv"))
    assert TestClient(app).post("/api/v1/projects/p/ready-for-plus/fix-all", json={"steps": ["other"]}).json() == {"steps": []}
    assert not (root / "data/a.csv").exists()


@pytest.mark.parametrize("written", ["{{ env.FILES }}/a.csv", "{{ env('FILES') }}/a.csv", "@{env('FILES')}/a.csv", "${FILES}/a.csv", None])
def test_a_folder_that_a_variable_names_is_found(root, written):
    (root / ".env").write_text(f"FILES={(root / 'data').as_posix()}\n", encoding="utf-8")
    step(root, "read", steps=[{"id": "a", "source": {"kind": "file", "path": written or "s3://b/a.csv"}}])
    if not written:
        assert kinds(root) == []  # nothing reads it
        (root / "src" / "demo" / "job.py").write_text("import os\np = os.path.join(os.environ['FILES'], 'a.csv')\n", encoding="utf-8")
    [found] = plus_ready.check(root)
    assert (found["kind"], found["step"], found["sure"]) == ("key", "read" if written else None, True)
    assert "FILES points to a folder" in found["title"]
    (root / ".env").write_text("FILES=s3://my-bucket/files\n", encoding="utf-8")
    assert kinds(root) == []
