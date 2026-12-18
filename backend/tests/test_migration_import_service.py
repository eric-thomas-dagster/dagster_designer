"""Which skill, which converter and which Claude Code arguments each "Import from..." source gets."""
from pathlib import Path

import pytest

from app.services import migration_import_service as svc

SKILL_BY_SOURCE = {
    "airflow": "migrating-airflow-to-dagster",
    "adf": "migrating-adf-to-dagster",
    "synapse": "migrating-adf-to-dagster",
    "fabric": "migrating-adf-to-dagster",
    "ssis": "migrating-ssis-to-dagster",
    "controlm": "migrating-controlm-to-dagster",
    "runmyjobs": "migrating-runmyjobs-to-dagster",
    "alteryx": "migrating-alteryx-to-dagster",
    "snaplogic": "migrating-snaplogic-to-dagster",
    "streamsets": "migrating-streamsets-to-dagster",
    "dbt_cloud": "migrating-dbt-cloud-to-dagster",
}


def test_every_source_maps_to_its_skill():
    assert {k: s.skill for k, s in svc.SOURCES.items()} == SKILL_BY_SOURCE


@pytest.mark.parametrize("source_id,cli", [
    ("adf", "adf-to-dagster"), ("ssis", "ssis-to-dagster"), ("controlm", "controlm-to-dagster"),
    ("runmyjobs", "runmyjobs-to-dagster"), ("alteryx", "alteryx-to-dagster"), ("snaplogic", "snaplogic-to-dagster"),
    ("streamsets", "streamsets-to-dagster"), ("dbt_cloud", "dbt-cloud-to-dagster"),
])
def test_converter_cli_is_used_and_allowed(source_id, cli):
    s = svc.get_source(source_id)
    assert s.cli == cli
    assert any(f"{cli} convert" in c for c in s.commands)
    assert f"Bash({cli}:*)" in svc.allowed_tools(s)


def test_airflow_runs_the_skill_scripts_statically():
    s = svc.get_source("airflow")
    cmds = svc.render_commands(s, skill_dir=Path("/sk"), input_path=Path("/in/dags"), out=Path("/w/project"), pkg="pkg")
    assert [c.split("/sk/scripts/")[1].split()[0] for c in cmds] == ["inventory.py", "static_ir.py", "convert_ir.py"]
    assert "/w/project/src/pkg/defs" in cmds[-1]
    assert not any("--execute" in c for c in cmds)
    assert s.cli is None


def test_render_commands_fills_placeholders():
    s = svc.get_source("ssis")
    cmds = svc.render_commands(s, skill_dir=Path("/sk"), input_path=Path("/in/pkg.ispac"), out=Path("/w/project"), pkg="my_pkg")
    assert cmds[-1] == "uv run --project /sk ssis-to-dagster convert /in/pkg.ispac --out-dir /w/project --pkg my_pkg"
    assert all("{" not in c for c in cmds)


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
                         skill_dir=Path("/home/.claude/skills/migrating-controlm-to-dagster"), extra="Timezone America/Chicago")
    assert p.startswith("/migrating-controlm-to-dagster ")
    assert "/w/export/jobs" in p and "/w/project" in p and "`ctm`" in p
    assert "controlm-to-dagster convert" in p
    assert "Timezone America/Chicago" in p
    assert "existing Dagster project" not in p


def test_prompt_for_an_existing_project_merges_into_it():
    s = svc.get_source("snaplogic")
    p = svc.build_prompt(s, target="existing", input_path=Path("/w/export"), out=Path("/w/project"), pkg="mine",
                         skill_dir=Path("/sk"), project_dir=Path("/projects/mine"))
    assert "existing Dagster project at /projects/mine" in p


def test_cli_args_permissions():
    s = svc.get_source("streamsets")
    args = svc.build_cli_args(s, "do it", add_dirs=[Path("/sk"), Path("/projects/mine")])
    assert args[:2] == ["-p", "do it"]
    assert args[args.index("--permission-mode") + 1] == "acceptEdits"
    assert args[args.index("--setting-sources") + 1] == "user"
    assert args[args.index("--max-budget-usd") + 1] == svc.MAX_BUDGET_USD
    assert [args[i + 1] for i, a in enumerate(args) if a == "--add-dir"] == [str(Path("/sk")), str(Path("/projects/mine"))]
    allowed = args[args.index("--allowedTools") + 1: args.index("--disallowedTools")]
    assert "Bash(streamsets-to-dagster:*)" in allowed and "Bash(uv:*)" in allowed
    assert not any(t in ("Bash", "Edit", "Write") for t in allowed)  # no blanket shell, edits only via acceptEdits
    assert "Read(**/.env*)" in args[args.index("--disallowedTools") + 1:]


def test_stage_input_copies_and_skips_noise(tmp_path):
    src = tmp_path / "factory"
    (src / "pipeline").mkdir(parents=True)
    (src / "pipeline" / "p.json").write_text("{}")
    (src / ".git").mkdir()
    (src / ".git" / "HEAD").write_text("ref")
    work = tmp_path / "work"
    staged = svc.stage_input(src, work)
    assert staged == work / "export" / "factory"
    assert (staged / "pipeline" / "p.json").read_text() == "{}"
    assert not (staged / ".git").exists()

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
