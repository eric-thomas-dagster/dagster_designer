"""install-batch: a whole AI plan's adds with one CLI call, one save and one definitions load."""
import asyncio
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

from app.api import projects as P
from app.api import templates_registry as T

MANIFEST = {"components": [
    {"id": "polars_pipeline", "component_type": "dagster_community_components.PolarsPipelineComponent"},
    {"id": "cron_schedule", "component_type": "dagster_community_components.CronScheduleComponent",
     "dependencies": {"brew": []}},
]}

POLARS_SCHEMA = {"attributes": {"asset_name": {"type": "string"}, "steps": {"type": "array"},
                                "sinks": {"type": "array"}, "upstream_asset_key": {"type": "string"}}}
CRON_SCHEDULE = {"attributes": {"schedule_name": {"type": "string"}, "cron_expression": {"type": "string"},
                                "asset_keys": {"type": "array"}}}


@pytest.fixture
def project(tmp_path, monkeypatch):
    pdir = tmp_path / "proj"
    (pdir / "src" / "proj" / "defs").mkdir(parents=True)
    pkg = pdir / ".venv" / "Lib" / "site-packages" / "dagster_community_components"
    (pkg / "assets" / "transforms" / "polars_pipeline").mkdir(parents=True)
    (pkg / "assets" / "transforms" / "polars_pipeline" / "schema.json").write_text(json.dumps(POLARS_SCHEMA))
    (pkg / "schedules" / "cron_schedule").mkdir(parents=True)
    (pkg / "schedules" / "cron_schedule" / "schema.json").write_text(json.dumps(CRON_SCHEDULE))

    state = SimpleNamespace(components=[], saves=0, cli_calls=[], loads=0, fail_load=None)
    proj = SimpleNamespace(id="p1", components=state.components, component_install_mode="as_package")

    def get_project(pid):
        proj.components = list(state.components)
        return proj

    def update_project(pid, upd):
        state.saves += 1
        state.components = list(upd.components)
        return proj

    monkeypatch.setattr(T.project_service, "get_project", get_project)
    monkeypatch.setattr(T.project_service, "update_project", update_project)
    monkeypatch.setattr(T.project_service, "_get_project_dir", lambda p: pdir)
    monkeypatch.setattr(T.project_service, "get_project_root_module", lambda p: "proj")

    async def fake_manifest():
        return MANIFEST
    monkeypatch.setattr(T, "fetch_manifest", fake_manifest)
    monkeypatch.setattr(T.offline_bundle, "refresh_network_mode", lambda: False)

    import app.services.component_dependencies as CD
    monkeypatch.setattr(CD, "ensure_package_provides", lambda *a, **k: {"upgraded": False, "blocked": None, "failed": None})
    monkeypatch.setattr(CD, "package_provides", lambda *a, **k: True)
    monkeypatch.setattr(CD, "ensure_dependencies", lambda d, ids, configs=None: {"checked": sorted(ids), "installed": [], "failed": None})
    import app.services.component_type_resolver as CTR
    monkeypatch.setattr(CTR, "resolve_component_type", lambda d, cid, t: t)
    monkeypatch.setattr(T, "find_uv_binary", lambda name: name)

    async def fake_refresh(p, recalculate_layout=False):
        state.loads += 1
        if state.fail_load:
            raise RuntimeError(state.fail_load)
        return {"id": "p1", "graph": {"nodes": ["refreshed"]}}
    monkeypatch.setattr(P, "refresh_project_assets", fake_refresh)
    monkeypatch.setattr("app.services.asset_introspection_service.invalidate_project_caches", lambda pid: None)

    T._install_locks.clear()
    T._install_endpoint_locks.clear()
    T._cli_add_features_cache.clear()
    state.dir = pdir
    return state


def _fake_cli(state, features: str, write_plan=True):
    def run(cmd, **kwargs):
        args = cmd[cmd.index("dagster-component") + 1:]
        state.cli_calls.append(args)
        if args[:2] == ["add", "--help"]:
            return subprocess.CompletedProcess(cmd, 0, stdout=features, stderr="")
        if "--from-plan" in args:
            plan = json.loads(Path(args[args.index("--from-plan") + 1]).read_text())
            for c in plan["components"]:
                d = state.dir / c["target_dir"]
                d.mkdir(parents=True)
                (d / "defs.yaml").write_text(f"# yaml-language-server: $schema=x\ntype: {c['type']}\n")
            return subprocess.CompletedProcess(cmd, 0, stdout="{}", stderr="")
        d = state.dir / args[args.index("--target-dir") + 1]
        d.mkdir(parents=True, exist_ok=True)
        (d / "defs.yaml").write_text(f"type: dagster_community_components.{args[1]}\n")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
    return run


PLAN = [
    {"component_id": "polars_pipeline", "instance_name": "revenue_by_region",
     "attributes": {"asset_name": "revenue_by_region", "steps": [{"id": "s"}], "bogus": 1,
                    "upstream_asset_keys": ["sales"]}},
    {"component_id": "cron_schedule", "instance_name": "revenue_by_region_schedule",
     "attributes": {"schedule_name": "morning", "cron_expression": "0 7 * * *", "asset_keys": "revenue_by_region"}},
]


def _go(**kw):
    req = T.BatchInstallRequest(project_id="p1", items=[T.BatchInstallItem(**i) for i in PLAN], **kw)
    return asyncio.run(asyncio.wait_for(T.install_components_batch(req), timeout=20))


def test_batch_uses_from_plan_once_and_loads_once(project, monkeypatch):
    monkeypatch.setattr(T.subprocess, "run", _fake_cli(project, "  --from-plan PATH\n  --json\n"))
    out = _go()
    assert out["ok"] and out["valid"] is True and out["project"]["graph"]["nodes"] == ["refreshed"]
    adds = [c for c in project.cli_calls if c[:2] != ["add", "--help"]]
    assert len(adds) == 1 and "--from-plan" in adds[0]
    assert project.loads == 1 and project.saves == 1
    assert [c.id for c in project.components] == ["revenue_by_region", "revenue_by_region_schedule"]

    rev = yaml.safe_load((project.dir / "src/proj/defs/revenue_by_region/defs.yaml").read_text())
    assert rev["type"] == "dagster_community_components.PolarsPipelineComponent"
    # checked against the installed schema.json: unknown key dropped, plural upstream aliased to the singular field
    assert rev["attributes"] == {"asset_name": "revenue_by_region", "steps": [{"id": "s"}], "upstream_asset_key": "sales"}
    assert out["results"][0]["dropped_attributes"] == ["bogus"]
    sched = yaml.safe_load((project.dir / "src/proj/defs/revenue_by_region_schedule/defs.yaml").read_text())
    assert sched["attributes"]["asset_keys"] == ["revenue_by_region"]  # reshaped to the schema's array type
    # no stub folder named after a component id
    assert not (project.dir / "src/proj/defs/polars_pipeline").exists()


def test_batch_falls_back_to_per_pick_with_released_cli(project, monkeypatch):
    monkeypatch.setattr(T.subprocess, "run", _fake_cli(project, "  --as-package\n  --no-stub-attributes\n"))
    out = _go()
    assert out["ok"] and out["valid"] is True
    adds = [c for c in project.cli_calls if c[:2] != ["add", "--help"]]
    assert len(adds) == 2
    assert all("--no-stub-attributes" in a and "--target-dir" in a for a in adds)
    # straight into the final folders
    assert {a[a.index("--target-dir") + 1] for a in adds} == {
        "src/proj/defs/revenue_by_region", "src/proj/defs/revenue_by_region_schedule"}
    assert project.loads == 1 and project.saves == 1
    sched = yaml.safe_load((project.dir / "src/proj/defs/revenue_by_region_schedule/defs.yaml").read_text())
    assert sched["attributes"]["cron_expression"] == "0 7 * * *"


def test_batch_rolls_back_on_confirmed_load_failure(project, monkeypatch):
    monkeypatch.setattr(T.subprocess, "run", _fake_cli(project, "--from-plan --json"))
    project.fail_load = "dg list defs failed with return code 1\nStderr: Error while loading component revenue_by_region"
    out = _go()
    assert out["ok"] is False and out["valid"] is False and out["rolled_back"] is True
    assert "revenue_by_region" in out["validation_error"]
    assert not (project.dir / "src/proj/defs/revenue_by_region").exists()
    assert not (project.dir / "src/proj/defs/revenue_by_region_schedule").exists()
    assert project.components == []
    assert project.loads == 1


def test_batch_keeps_changes_when_load_is_inconclusive(project, monkeypatch):
    monkeypatch.setattr(T.subprocess, "run", _fake_cli(project, "--from-plan --json"))
    project.fail_load = "dg list defs timed out after 180 seconds"
    out = _go()
    assert out["ok"] is True and out["valid"] is None and out["rolled_back"] is False
    assert (project.dir / "src/proj/defs/revenue_by_region/defs.yaml").exists()
    assert any("couldn't confirm" in w for w in out["warnings"])


def test_batch_suffixes_existing_instance_folder(project, monkeypatch):
    (project.dir / "src/proj/defs/revenue_by_region").mkdir()
    monkeypatch.setattr(T.subprocess, "run", _fake_cli(project, "--from-plan --json"))
    out = _go()
    assert out["results"][0]["instance_name"] == "revenue_by_region_2"
    assert (project.dir / "src/proj/defs/revenue_by_region_2/defs.yaml").exists()


def test_batch_unknown_component_is_reported_not_fatal(project, monkeypatch):
    monkeypatch.setattr(T.subprocess, "run", _fake_cli(project, "--from-plan --json"))
    req = T.BatchInstallRequest(project_id="p1", items=[
        T.BatchInstallItem(component_id="nope", instance_name="x"),
        T.BatchInstallItem(**PLAN[1]),
    ])
    out = asyncio.run(T.install_components_batch(req))
    assert out["ok"] and [r["ok"] for r in out["results"]] == [False, True]


def test_summarize_defs_json():
    data, listing = P.summarize_defs_json(json.dumps({"assets": [{"key": "sales"}, {"key": "rev"}],
                                                      "schedules": [{"name": "morning"}]}))
    assert data["assets"][0]["key"] == "sales"
    assert listing == "Assets (2): sales, rev\nSchedules (1): morning"
    assert P.summarize_defs_json("not json")[0] is None
    # A newer dg names an asset by its asset_key. It was listed as "None".
    assert P.summarize_defs_json(json.dumps({"assets": [{"asset_key": "sales"}]}))[1] == "Assets (1): sales"
