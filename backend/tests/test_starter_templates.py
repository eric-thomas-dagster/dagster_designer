"""Outcome-based starter projects: every starter must be deployable to Dagster+ (no local paths for its data) and must
schedule in the person's own time zone."""

from pathlib import Path

import pytest
import yaml

from app.services import starter_templates_service as starters

SCAFFOLDED = '''[project]
name = "x"
requires-python = ">=3.11,<3.15"
dependencies = [
    "dagster==1.13.35",
]

[tool.dg]
directory_type = "project"

[tool.dg.project]
root_module = "x"
'''


def _walk(value):
    if isinstance(value, dict):
        for v in value.values():
            yield from _walk(v)
    elif isinstance(value, list):
        for v in value:
            yield from _walk(v)
    else:
        yield value


@pytest.mark.parametrize("starter_id", list(starters.STARTERS))
def test_starter_reads_data_from_a_url_and_needs_no_local_paths(tmp_path: Path, starter_id: str):
    folders = starters.add_starter_files(tmp_path, starter_id, "America/Chicago")
    assert folders
    sources = 0
    for folder in folders:
        doc = yaml.safe_load((folder / "defs.yaml").read_text(encoding="utf-8"))
        assert doc["type"].startswith("dagster_community_components.")
        attrs = doc["attributes"]
        assert not any(k.startswith("_") for k in attrs)
        for step in [attrs] + attrs.get("steps", []):
            src = step.get("source") or {}
            if src.get("kind") in ("file", "url"):
                sources += 1
                assert src["kind"] == "url" and src["url"].startswith("https://")
        # File sinks need a folder that exists where the run happens, which Dagster+ doesn't promise.
        assert "sinks" not in attrs
        for v in _walk(attrs):
            if isinstance(v, str):
                assert not v.startswith(("/", "C:\\", "D:\\", "file:")), v
        if doc["type"] == starters.CRON_SCHEDULE:
            assert attrs["execution_timezone"] == "America/Chicago"
            assert attrs["default_status"] == "STOPPED"
    assert sources >= 1


def test_unknown_time_zone_falls_back_to_utc(tmp_path: Path):
    folders = starters.add_starter_files(tmp_path, "daily_sales_summary", "Mars/Olympus_Mons")
    sched = next(f for f in folders if f.name == "daily_sales_refresh")
    assert yaml.safe_load((sched / "defs.yaml").read_text())["attributes"]["execution_timezone"] == "UTC"
    assert starters.safe_timezone(None) == "UTC"


def test_add_packages_extends_dependencies_once_and_keeps_tool_dg(tmp_path: Path):
    pyproject = tmp_path / "pyproject.toml"
    pyproject.write_text(SCAFFOLDED)
    assert starters.add_packages(pyproject) == starters.PACKAGES
    assert starters.add_packages(pyproject) == []
    text = pyproject.read_text()
    import tomllib
    data = tomllib.loads(text)
    assert data["project"]["dependencies"][0] == "dagster==1.13.35"
    assert set(starters.PACKAGES) <= set(data["project"]["dependencies"])
    assert data["tool"]["dg"]["project"]["root_module"] == "x"


def test_list_starters_matches_registry():
    ids = [s["id"] for s in starters.list_starters()]
    assert ids == list(starters.STARTERS)
    assert {"daily_sales_summary", "clean_spreadsheet", "weekly_report", "combine_files"} <= set(ids)
