"""Editing the steps after a file nobody has read yet shows the file's rows, without a run."""
import asyncio
from types import SimpleNamespace

import pytest

from app.api import assets as api

PANDAS = "dagster_community_components.PandasPipelineComponent"
RAW = {"asset_name": "raw", "source": {"kind": "file", "path": "a.csv"}, "operations": [{"op": "drop_nulls"}]}
CLEAN = {"asset_name": "clean", "steps": [{"id": "s", "source": {"kind": "upstream", "upstream_asset_key": "raw"}, "operations": []}]}


@pytest.fixture
def project(tmp_path, monkeypatch):
    import yaml
    for cid, attributes in (("raw", RAW), ("clean", CLEAN)):
        (tmp_path / f"{cid}.yaml").write_text(yaml.safe_dump({"type": PANDAS, "attributes": attributes}), encoding="utf-8")
    monkeypatch.setattr(api, "_pipeline_defs_yaml", lambda p, cid: tmp_path / f"{cid}.yaml")
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda p: tmp_path)
    return SimpleNamespace(id="p", components=[SimpleNamespace(id=c, component_type=PANDAS, attributes=a) for c, a in (("raw", RAW), ("clean", CLEAN))])


def _preview(project, monkeypatch):
    ran, asked = [], []

    async def script(p, payload):
        ran.append(payload)
        return {"success": True, "data": [{"a": 1}], "columns": ["a"], "dtypes": {"a": "int64"}}

    async def stored(pid, key, sample_limit):
        asked.append(key)
        return SimpleNamespace(success=True, data=[{"a": 2}], columns=["a"], dtypes={})
    monkeypatch.setattr(api, "_run_pipeline_ops_script", script)
    monkeypatch.setattr(api, "preview_asset_data", stored)
    out = asyncio.run(api._preview_pipeline_step("p", project, api.PipelineOpsPreviewRequest(componentId="clean")))
    assert out["success"]
    return ran, asked


def test_a_file_not_read_yet_is_read_with_its_own_steps(project, monkeypatch):
    ran, asked = _preview(project, monkeypatch)
    assert not asked and [r["operations"] for r in ran] == [[{"op": "drop_nulls"}], []]
    assert ran[1]["pipeline"]["upstreams"]["raw"]["rows"] == [{"a": 1}]


def test_once_it_has_run_its_result_is_used(project, monkeypatch, tmp_path):
    (tmp_path / ".designer_dagster_home" / "storage").mkdir(parents=True)
    (tmp_path / ".designer_dagster_home" / "storage" / "raw").write_bytes(b"x")
    ran, asked = _preview(project, monkeypatch)
    assert asked == ["raw"] and len(ran) == 1
