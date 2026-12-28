import io
import tarfile

from app.services.community_skill_service import extract_skill


def _tar(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def test_extracts_only_the_skill_folder(tmp_path):
    data = _tar({
        "repo-main/skills/dagster-community-components/SKILL.md": b"# skill",
        "repo-main/skills/dagster-community-components/reference/cli.md": b"cli",
        "repo-main/skills/migrating-airflow-to-dagster/SKILL.md": b"other",
        "repo-main/README.md": b"readme",
    })
    assert extract_skill(data, tmp_path) == 2
    assert (tmp_path / "SKILL.md").read_text() == "# skill"
    assert (tmp_path / "reference" / "cli.md").exists()
    assert not (tmp_path / "README.md").exists()


def test_refuses_paths_that_escape(tmp_path):
    data = _tar({"repo-main/skills/dagster-community-components/../../evil.txt": b"x"})
    assert extract_skill(data, tmp_path) == 0
    assert not (tmp_path.parent / "evil.txt").exists()


def test_planner_guidance_uses_the_installed_skill(tmp_path):
    from app.services.community_skill_service import planner_guidance
    d = tmp_path / "dagster-community-components"
    (d / "reference").mkdir(parents=True)
    (d / "SKILL.md").write_text("---\nname: x\n---\n# T\nintro\n\n## Hard rules\n\n1. Never invent ids.\n\n## Reference index\n\nbig table\n")
    (d / "reference" / "writing-yaml.md").write_text("# Writing YAML\nUse schema fields only.")
    g = planner_guidance(tmp_path)
    assert "Never invent ids" in g and "Use schema fields only" in g
    assert "big table" not in g and "name: x" not in g
    assert "never run" in g


def test_planner_guidance_is_empty_when_not_installed(tmp_path):
    from app.services.community_skill_service import planner_guidance
    assert planner_guidance(tmp_path) == ""


def test_extracts_a_named_migration_skill(tmp_path):
    data = _tar({
        "repo-main/skills/dagster-community-components/SKILL.md": b"# main",
        "repo-main/skills/migrating-ssis-to-dagster/SKILL.md": b"# ssis",
        "repo-main/skills/migrating-ssis-to-dagster/src/ssis_to_dagster/cli.py": b"x",
    })
    assert extract_skill(data, tmp_path, "migrating-ssis-to-dagster") == 2
    assert (tmp_path / "SKILL.md").read_text() == "# ssis"
    assert (tmp_path / "src" / "ssis_to_dagster" / "cli.py").exists()


def test_extracts_a_slim_skill_from_its_plugin(tmp_path):
    name = "migrating-ssis-to-dagster-slim"
    data = _tar({
        "repo-main/skills/migrating-ssis-to-dagster/SKILL.md": b"# full",
        f"repo-main/plugins/{name}/README.md": b"readme",
        f"repo-main/plugins/{name}/skills/{name}/SKILL.md": b"# slim",
        f"repo-main/plugins/{name}/skills/{name}/references/mapping.md": b"map",
    })
    assert extract_skill(data, tmp_path, name) == 2
    assert (tmp_path / "SKILL.md").read_text() == "# slim"
    assert (tmp_path / "references" / "mapping.md").exists()
