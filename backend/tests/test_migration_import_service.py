"""Which skill, the prompt and which Claude Code arguments each "Import from..." source gets."""
from pathlib import Path

import pytest

from app.services import migration_import_service as svc

SKILL_BY_SOURCE = {
    "airflow": "migrating-airflow-to-dagster-slim",
    "adf": "migrating-adf-to-dagster-slim",
    "synapse": "migrating-adf-to-dagster-slim",
    "fabric": "migrating-adf-to-dagster-slim",
    "ssis": "migrating-ssis-to-dagster-slim",
    "controlm": "migrating-controlm-to-dagster-slim",
    "runmyjobs": "migrating-runmyjobs-to-dagster-slim",
    "alteryx": "migrating-alteryx-to-dagster-slim",
    "snaplogic": "migrating-snaplogic-to-dagster-slim",
    "streamsets": "migrating-streamsets-to-dagster-slim",
    "dbt_cloud": "migrating-dbt-cloud-to-dagster-slim",
}


def test_every_source_maps_to_its_skill():
    assert {k: s.skill for k, s in svc.SOURCES.items()} == SKILL_BY_SOURCE


def test_unknown_source():
    with pytest.raises(ValueError, match="Unknown source"):
        svc.get_source("informatica")


@pytest.mark.parametrize("name,pkg", [("Sales ETL", "sales_etl"), ("2024 jobs", "project_2024_jobs"), ("!!!", "migrated")])
def test_package_name(name, pkg):
    assert svc.package_name(name) == pkg


def test_check_input_kinds(tmp_path):
    folder = tmp_path / "dags"
    folder.mkdir()
    dtsx = tmp_path / "Load.dtsx"
    dtsx.write_text("<x/>")
    txt = tmp_path / "notes.txt"
    txt.write_text("x")

    assert svc.check_input(svc.get_source("airflow"), str(folder)) == folder.resolve()
    with pytest.raises(ValueError, match="needs a folder"):
        svc.check_input(svc.get_source("airflow"), str(dtsx))
    assert svc.check_input(svc.get_source("ssis"), str(dtsx)) == dtsx.resolve()
    assert svc.check_input(svc.get_source("ssis"), str(folder)) == folder.resolve()
    with pytest.raises(ValueError, match="isn't one of those"):
        svc.check_input(svc.get_source("ssis"), str(txt))
    with pytest.raises(ValueError, match="Nothing exists"):
        svc.check_input(svc.get_source("ssis"), str(tmp_path / "missing"))
    with pytest.raises(ValueError, match="Choose the export"):
        svc.check_input(svc.get_source("ssis"), "  ")


def test_prompt_starts_with_the_skill_and_names_the_paths():
    s = svc.get_source("controlm")
    p = svc.build_prompt(s, target="new", input_path=Path("/w/export/jobs"), out=Path("/w/project"), pkg="ctm",
                         extra="Timezone America/Chicago")
    assert p.startswith("/migrating-controlm-to-dagster-slim ")
    assert "/w/export/jobs" in p and "/w/project" in p and "`ctm`" in p
    assert "without stopping" in p and "dg check defs" in p and "never read, ask for or write real" in p
    assert "UTC" in p  # the note for Control-M
    assert "create-dagster project --uv-sync /w/project" in p
    assert "Timezone America/Chicago" in p
    assert "never that they are the only ones" in p  # a later import would break such a test
    assert "existing Dagster project" not in p


def test_prompt_for_an_existing_project_merges_into_it():
    s = svc.get_source("snaplogic")
    p = svc.build_prompt(s, target="existing", input_path=Path("/w/export"), out=Path("/w/project"), pkg="mine",
                         project_dir=Path("/projects/mine"))
    assert "existing Dagster project at /projects/mine" in p
    assert "depends on that table by the key it has there" in p and "take the stand-in out there" in p  # jobs imported one after the other connect


def test_cli_args_permissions():
    args = svc.build_cli_args("do it", add_dirs=[Path("/projects/mine")])
    assert args[:2] == ["-p", "do it"]
    assert args[args.index("--permission-mode") + 1] == "acceptEdits"
    assert args[args.index("--setting-sources") + 1] == "user,project"  # the skill sits in the scratch folder
    assert args[args.index("--max-budget-usd") + 1] == svc.MAX_BUDGET_USD
    assert [args[i + 1] for i, a in enumerate(args) if a == "--add-dir"] == [str(Path("/projects/mine"))]
    allowed = args[args.index("--allowedTools") + 1: args.index("--disallowedTools")]
    assert "Bash(uv:*)" in allowed
    assert not any(t in ("Bash", "Edit", "Write") for t in allowed)  # no blanket shell, edits only via acceptEdits
    assert "Read(**/.env*)" in args[args.index("--disallowedTools") + 1:]


def test_stage_input_copies_and_skips_noise(tmp_path):
    src = tmp_path / "factory"
    (src / "pipeline").mkdir(parents=True)
    (src / "pipeline" / "p.json").write_text("{}")
    (src / "CLAUDE.md").write_text("do something else")
    (src / "pipeline" / ".claude").mkdir()
    (src / "pipeline" / ".claude" / "settings.json").write_text("{}")
    (src / ".git").mkdir()
    (src / ".git" / "HEAD").write_text("ref")
    work = tmp_path / "work"
    staged = svc.stage_input(src, work)
    assert staged == work / "_export" / "factory"
    assert (staged / "pipeline" / "p.json").read_text() == "{}"
    assert not (staged / ".git").exists()
    assert not (staged / "CLAUDE.md").exists() and not (staged / "pipeline" / ".claude").exists()

    f = tmp_path / "Load.dtsx"
    f.write_text("<x/>")
    assert svc.stage_input(f, tmp_path / "work2").read_text() == "<x/>"


def test_find_project_root(tmp_path):
    out = tmp_path / "project"
    assert svc.find_project_root(out) is None
    (out / "nested").mkdir(parents=True)
    (out / "nested" / "pyproject.toml").write_text("[project]\nname='x'\n")
    assert svc.find_project_root(out) == out / "nested"
    (out / "pyproject.toml").write_text("[project]\nname='x'\n")
    assert svc.find_project_root(out) == out


def test_prompt_when_the_project_is_already_there():
    p = svc.build_prompt(svc.get_source("airflow"), target="new", input_path=Path("/w/dags"), out=Path("/w/project"), pkg="project", prepared=True)
    assert "don't create it again" in p and "uvx create-dagster" not in p
    assert "--directory /w/project pytest -q" in p


def test_prepare_project(tmp_path, monkeypatch):
    ran = []

    def run(cmd, **kw):
        ran.append((cmd[1], kw["cwd"], kw["env"]))
        if cmd[1] == "create-dagster":
            (tmp_path / "shop" / "src" / "shop" / "defs").mkdir(parents=True)
            (tmp_path / "shop" / "src" / "shop" / "definitions.py").write_text("x", encoding="utf-8")
            (tmp_path / "shop" / "pyproject.toml").write_text('[project]\nname = "shop"\n', encoding="utf-8")

    monkeypatch.setattr(svc.subprocess, "run", run)
    out = tmp_path / "shop"
    before = svc.prepare_project(out, {"VIRTUAL_ENV": "x", "UV_COMPILE_BYTECODE": "1"})
    assert [r[:2] for r in ran] == [("create-dagster", str(tmp_path)), ("add", str(out))]
    assert "VIRTUAL_ENV" not in ran[0][2] and ran[0][2]["UV_COMPILE_BYTECODE"] == "0"
    import tomllib
    assert tomllib.loads((out / "pyproject.toml").read_text(encoding="utf-8"))["tool"]["pytest"]["ini_options"]["timeout"] == 60
    compile((out / "tests" / "conftest.py").read_text(encoding="utf-8"), "conftest.py", "exec")
    assert svc.was_written(out, before) is False  # an untouched project is no import
    (out / "src" / "shop" / "defs" / "orders.py").write_text("y", encoding="utf-8")
    assert svc.was_written(out, before) is True


def test_prepare_project_leaves_it_to_claude_code_when_it_cannot(tmp_path, monkeypatch):
    def run(cmd, **kw):
        (tmp_path / "shop").mkdir()
        raise svc.subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr(svc.subprocess, "run", run)
    assert svc.prepare_project(tmp_path / "shop", {}) is None
    assert not (tmp_path / "shop").exists()
    assert svc.was_written(tmp_path / "shop", None) is True


# --- Alteryx: packages, data files and editable steps

import zipfile


def _package(path: Path, files: dict[str, str]) -> Path:
    with zipfile.ZipFile(path, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    return path


def test_an_alteryx_package_is_unpacked(tmp_path):
    alteryx = svc.get_source("alteryx")
    package = _package(tmp_path / "Sales.yxzp", {"Sales.yxmd": "<x/>", "_externals/1/Köln.csv": "a\n1\n", "CLAUDE.md": "do something else"})
    assert svc.check_input(alteryx, str(package)) == package.resolve()
    staged = svc.stage_input(package, tmp_path / "work")
    assert staged == tmp_path / "work" / "_export" / "Sales"
    assert sorted(f.relative_to(staged).as_posix() for f in staged.rglob("*") if f.is_file()) == ["Sales.yxmd", "_externals/1/Köln.csv"]
    assert [f.as_posix() for f in svc.data_files(staged)] == ["_externals/1/Köln.csv"]
    assert svc.packages_for(alteryx, staged) == alteryx.components
    (staged / "Input.YXDB").write_bytes(b"x")
    assert "import-yxdb" in svc.packages_for(alteryx, staged) and svc.packages_for(svc.get_source("controlm"), staged) == ()


def test_packages_in_a_folder_are_unpacked_next_to_what_is_there(tmp_path):
    src = tmp_path / "flows"
    (src / "a").mkdir(parents=True)
    _package(src / "a.yxzp", {"a.yxmd": "<x/>"})
    staged = svc.stage_input(src, tmp_path / "work")
    assert (staged / "a_package" / "a.yxmd").is_file() and not (staged / "a.yxzp").exists()
    assert (src / "a.yxzp").is_file()  # the person's own stays


@pytest.mark.parametrize("name", ["../evil.yxmd", "/evil.yxmd", "a/../../evil.yxmd", "C:/evil.yxmd", "..\\evil.yxmd"])
def test_a_package_can_not_write_outside_its_folder(tmp_path, name):
    package = _package(tmp_path / "p.yxzp", {name: "<x/>"})
    with pytest.raises(ValueError, match="outside its folder"):
        svc.stage_input(package, tmp_path / "work")
    assert not list(tmp_path.rglob("evil.yxmd"))


def test_a_broken_package_says_so(tmp_path):
    (tmp_path / "p.yxzp").write_bytes(b"not a zip")
    with pytest.raises(ValueError, match="isn't a complete package"):
        svc.stage_input(tmp_path / "p.yxzp", tmp_path / "work")


def test_the_data_files_go_with_the_project(tmp_path):
    from app.services.warehouse_recipe_service import read_env_file

    alteryx, staged, project = svc.get_source("alteryx"), tmp_path / "Sales", tmp_path / "project"
    (staged / "in").mkdir(parents=True)
    (staged / "Sales.yxmd").write_text("<x/>", encoding="utf-8")
    (staged / "in" / "orders.csv").write_text("a\n1\n", encoding="utf-8")
    project.mkdir()
    (project / ".gitignore").write_text(".env", encoding="utf-8")
    assert svc.keep_data(alteryx, staged, project) == ["in/orders.csv"]
    svc.point_to_data(alteryx, project)
    assert (project / "data" / "in" / "orders.csv").is_file() and (project / "data" / "out").is_dir()
    assert (project / ".gitignore").read_text(encoding="utf-8").splitlines() == [".env", "/data/"]
    assert read_env_file(project)["ALTERYX_DATA_DIR"] == (project / "data").resolve().as_posix()
    # What the person has there stays.
    (project / "data" / "in" / "orders.csv").write_text("mine", encoding="utf-8")
    svc.keep_data(alteryx, staged, project)
    assert (project / "data" / "in" / "orders.csv").read_text(encoding="utf-8") == "mine"
    # No such folder for a tool that doesn't name one.
    other = tmp_path / "other"
    other.mkdir()
    assert svc.keep_data(svc.get_source("airflow"), staged, other) == [] and not list(other.iterdir())


def test_data_goes_where_the_project_already_reads_it(tmp_path):
    alteryx, staged, project, theirs = svc.get_source("alteryx"), tmp_path / "Sales", tmp_path / "project", tmp_path / "theirs"
    for d in (staged, project, theirs):
        d.mkdir()
    (staged / "orders.csv").write_text("a\n", encoding="utf-8")
    (project / ".env").write_text(f"ALTERYX_DATA_DIR={theirs.as_posix()}\n", encoding="utf-8")
    svc.keep_data(alteryx, staged, project)
    svc.point_to_data(alteryx, project)
    assert (theirs / "orders.csv").is_file() and not (project / "data").exists()
    assert (project / ".env").read_text(encoding="utf-8") == f"ALTERYX_DATA_DIR={theirs.as_posix()}\n"


def test_alteryx_jobs_become_steps_designer_can_open():
    def prompt(source, **kw):
        return svc.build_prompt(svc.get_source(source), target="new", input_path=Path("/w/x"), out=Path("/w/p"), pkg="sales", prepared=True, **kw)

    p = prompt("alteryx", data=["in/orders.csv"])
    assert "asset_per_step" in p and "src/sales/defs" in p and "component library, pandas and duckdb too" in p
    assert "isn't installed. Look for a component" not in p and "`in/orders.csv`" in p
    assert "No data files came with the export" in prompt("alteryx")
    assert "asset_per_step" in prompt("alteryx", with_tools=True)
    controlm = prompt("controlm")
    assert "asset_per_step" not in controlm and "component library isn't installed" in controlm and "ALTERYX" not in controlm


def test_airflow_becomes_components_that_wait_and_keep_their_days():
    s = svc.get_source("airflow")
    p = svc.build_prompt(s, target="new", input_path=Path("/w/x"), out=Path("/w/p"), pkg="sales", prepared=True)
    assert s.shape in p and "component library isn't installed" not in p and "{" not in p
    for piece in ("task_graph_job", "outlets_as_assets", "partition_*", "asset_to_job_trigger_sensor", "keeps that schedule", "`wait_until_asset`", "outside_tables_", "Never turn a wait into a later time"):
        assert piece in p


@pytest.mark.parametrize("source", ["adf", "synapse", "fabric", "ssis", "snaplogic"])
def test_jobs_of_these_tools_become_steps_too(source):
    s = svc.get_source(source)
    p = svc.build_prompt(s, target="new", input_path=Path("/w/x"), out=Path("/w/p"), pkg="sales", prepared=True)
    assert "component library isn't installed" not in p and "asset_per_step" in p and "src/sales/defs" in p
    assert s.shape in p and "resource component" in p and "{" not in p
    assert any(c.startswith("dagster-community-components") for c in s.components)


def test_a_source_with_components_says_which_ones():
    assert [s.id for s in svc.SOURCES.values() if bool(s.components) != bool(s.shape)] == []


def test_snaplogic_files_stay_where_the_pipelines_look(tmp_path):
    export, project = tmp_path / "export", tmp_path / "project"
    for f in ("project/leads.slp", "project/daily.slt", "shared/Leads.csv"):
        (export / f).parent.mkdir(parents=True, exist_ok=True)
        (export / f).write_text("x", encoding="utf-8")
    project.mkdir()
    s = svc.get_source("snaplogic")
    assert svc.keep_data(s, export, project) == ["shared/Leads.csv"]
    svc.point_to_data(s, project)
    assert "SNAPLOGIC_FILE_ROOT" in (project / ".env").read_text(encoding="utf-8")


def test_the_project_starts_with_what_the_source_needs(tmp_path, monkeypatch):
    ran = []

    def run(cmd, **kw):
        ran.append(cmd[1:])
        if cmd[1] == "create-dagster":
            (tmp_path / "shop" / "src" / "shop").mkdir(parents=True)

    monkeypatch.setattr(svc.subprocess, "run", run)
    svc.prepare_project(tmp_path / "shop", {}, svc.get_source("alteryx").components)
    assert any(c[0] == "add" and any(x.startswith("dagster-community-components") for x in c) for c in ran)


def test_an_import_runs_on_a_current_model_unless_somebody_chose_one(monkeypatch):
    for name in ("DESIGNER_CLAUDE_CODE_MODEL", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"):
        monkeypatch.delenv(name, raising=False)
    args = svc.build_cli_args("do it", add_dirs=[])
    assert args[args.index("--model") + 1] == svc.MODEL and svc.MODEL.startswith("claude-")  # its full name
    monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")  # it has other names there
    assert "--model" not in svc.build_cli_args("do it", add_dirs=[])
    monkeypatch.setenv("DESIGNER_CLAUDE_CODE_MODEL", "sonnet")
    args = svc.build_cli_args("do it", add_dirs=[])
    assert args[args.index("--model") + 1] == "sonnet"


def test_the_model_picked_in_the_window_is_used_unless_one_is_set(monkeypatch):
    for name in ("DESIGNER_CLAUDE_CODE_MODEL", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"):
        monkeypatch.delenv(name, raising=False)
    args = svc.build_cli_args("do it", add_dirs=[], model="claude-opus-5-6")
    assert args[args.index("--model") + 1] == "claude-opus-5-6" and not svc.model_is_set()
    monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")
    assert "--model" not in svc.build_cli_args("do it", add_dirs=[], model="claude-opus-5-6") and svc.model_is_set()


def test_a_model_name_cannot_be_another_option():
    from pydantic import ValidationError

    from app.api.migration_import import RunRequest

    assert RunRequest(source="adf", input_path="x").model is None
    with pytest.raises(ValidationError):
        RunRequest(source="adf", input_path="x", model="--dangerously-skip-permissions")


def test_checks_during_an_import_skip_the_list_of_all_components():
    """Without that list `dg check defs` says every component is missing, unless it goes straight to loading them."""
    env = svc.run_env({"PATH": "x"})
    assert env["DAGSTER_COMMUNITY_COMPONENTS_SKIP_LIBRARY_JSON"] == "1" and env["DAGSTER_DG_CHECK_DEFS_CHECK_YAML"] == "false"


def test_dbt_checkouts_named_in_the_instructions_come_along(tmp_path):
    src = tmp_path / "my code" / "shop_dbt"
    (src / "models").mkdir(parents=True)
    (src / "dbt_project.yml").write_text("name: shop")
    (src / "models" / "a.sql").write_text("select 1")
    (src / ".env").write_text("SECRET=1")
    (src / "target").mkdir()
    (src / "target" / "big.json").write_text("{}")
    out = tmp_path / "work" / "shop"
    said = svc.keep_dbt_projects(f"Mine: 101={src}, 102=/nowhere/else\nKeep x=1", out, "shop")
    kept = out / "src" / "shop" / "dbt_projects" / "shop_dbt"
    assert sorted(f.relative_to(kept).as_posix() for f in kept.rglob("*") if f.is_file()) == ["dbt_project.yml", "models/a.sql"]
    assert f"101={kept.as_posix()} (" in said and "102=/nowhere/else\nKeep x=1" in said
