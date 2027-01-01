"""dbt projects that use each other's models: which ones, what dbt is told, and whose models are whose."""
import json
from types import SimpleNamespace as NS

import pytest
from jinja2 import Environment

from app.services import dbt_edit, dbt_mesh, dbt_on_dagster
from app.services.project_service import project_service


def dbt(root, name, sql="select 1", **files):
    d = root / name
    (d / "models").mkdir(parents=True)
    (d / "dbt_project.yml").write_text(f"name: {name}\n")
    (d / "models" / "m.sql").write_text(sql)
    for file, text in files.items():
        (d / file.replace("__", ".")).write_text(text)
    return d


@pytest.fixture
def two(tmp_path):
    return dbt(tmp_path, "shop"), dbt(tmp_path, "marketing", "select * from {{ ref('shop', 'best') }} join {{ ref(\"utils\", 'days') }} join {{ ref('m', v=2) }}")


def test_whose_models_a_project_uses(tmp_path, two):
    shop, marketing = two
    assert dbt_mesh.uses(tmp_path, shop) == ([], [], [])
    assert dbt_mesh.uses(tmp_path, marketing) == (["shop"], [], ["utils"])  # nobody knows where utils is
    dbt(marketing / "dbt_packages", "utils")
    assert dbt_mesh.uses(tmp_path, marketing) == (["shop"], [], [])  # an installed package


def test_projects_named_in_dbts_own_files(tmp_path):
    a = dbt(tmp_path, "a", "select * from {{ ref('far', 'x') }}", dependencies__yml="projects:\n  - name: b\n  - name: not_here\n")
    dbt(tmp_path, "b")
    assert dbt_mesh.uses(tmp_path, a) == (["b"], [], ["far"])
    (a / "dbt_loom.config.yml").write_text("manifests:\n  - {name: far, type: s3, config: {bucket_name: x}}\n")
    assert dbt_mesh.uses(tmp_path, a) == (["b"], ["far"], [])  # the person's own settings bring it


def test_dbt_is_told_where_the_other_project_is(tmp_path, two, monkeypatch):
    shop, marketing = two
    read = []

    def parse(root, dbt_root, *args, **_):
        read.append((dbt_root.name, args))
        (dbt_root / "target").mkdir()
        (dbt_root / "target" / "manifest.json").write_text(json.dumps({"nodes": {
            "model.shop.best": {"resource_type": "model", "package_name": "shop", "group": "g", "config": {"group": "g", "schema": "marts"}},
            "model.utils.days": {"resource_type": "model", "package_name": "utils"}, "test.shop.t": {"resource_type": "test", "package_name": "shop"}}}))
    monkeypatch.setattr(dbt_edit, "run_dbt", parse)
    assert dbt_mesh.settings_for(tmp_path, shop) == {}
    for _ in range(2):
        config = json.loads(open(dbt_mesh.settings_for(tmp_path, marketing)["DBT_LOOM_CONFIG"]).read())
    assert read == [("shop", ("parse",))]  # read once
    [m] = config["manifests"]
    nodes = json.loads(open(m["config"]["path"]).read())["nodes"]
    assert m["name"] == "shop" and nodes == {"model.shop.best": {"resource_type": "model", "package_name": "shop", "group": None, "config": {"schema": "marts"}}}


def test_borrowed_models_are_not_the_projects_own():
    own = {"resource_type": "model", "original_file_path": "models/a.sql"}
    m = {"nodes": {"model.me.a": own, "model.shop.best": {"resource_type": "model", "original_file_path": ""}}}
    assert dbt_mesh.without_borrowed(m)["nodes"] == {"model.me.a": own} and list(dbt_mesh.without_borrowed(m)["borrowed"]) == ["model.shop.best"]
    old = {"nodes": {"model.me.a": {"resource_type": "model"}}}
    assert dbt_mesh.without_borrowed(old) is old


def key(rule, kind, package, name):
    return Environment().from_string(rule).render(node={"resource_type": kind, "package_name": package}, spec=NS(key=NS(to_user_string=lambda: name)))


def test_the_two_projects_meet_on_the_same_asset():
    rule = dbt_on_dagster.key_rule("marketing/", {"shop": "wh/"})
    assert key(rule, "model", "marketing", "a") == "marketing/a" and key(rule, "model", "shop", "marts/best") == "wh/marts/best"
    assert key(rule, "source", "marketing", "app/raw") == "app/raw"
    assert key(dbt_on_dagster.key_rule("m/", kind_first=True), "seed", "m", "s") == "m/seeds/s"


def test_what_a_project_already_has_in_front_of_its_keys():
    manifest = {"nodes": {"model.shop.best": {"resource_type": "model", "name": "best", "config": {"schema": "marts"}}}}
    node = NS(node_kind="asset", data={"asset_key": "shop/marts/best", "kinds": ["dbt"], "component_attributes": {"project": "{{ project_root }}/shop"}})
    assert dbt_on_dagster.front_of(manifest, [node], "shop") == "shop/"
    node.data["asset_key"] = "marts/best"
    assert dbt_on_dagster.front_of(manifest, [node], "shop") == ""


def test_dbt_projects_that_come_in_together_know_each_other(tmp_path, two):
    (tmp_path / "marketing" / "models" / "m.sql").write_text("select * from {{ ref('shop', 'best') }}")
    alone = project_service._enriched_dbt_attributes("shop", tmp_path, [two[0]])
    assert alone["translation"]["key_prefix"] == "{{ node['resource_type'] }}s" and "upstream_projects" not in alone
    groups = [Environment().from_string(alone["translation"]["group_name"]).render(spec=NS(group_name=g)) for g in (None, "finance")]
    assert groups == ["shop", "finance"]  # never "default", and dbt's own groups stay
    shop, marketing = (project_service._enriched_dbt_attributes(n, tmp_path, list(two)) for n in ("shop", "marketing"))
    assert marketing["upstream_projects"] == [{"name": "shop", "project_dir": "{{ project_root }}/shop"}] and "upstream_projects" not in shop
    assert key(shop["translation"]["key"], "model", "shop", "best") == key(marketing["translation"]["key"], "model", "shop", "best") == "shop/models/best"


def test_the_installers_example_does_not_stay(tmp_path, monkeypatch):
    """It is for a dbt project that doesn't exist, so with it here nothing loads. One that was here before is somebody's own."""
    import subprocess

    from app.services import project_service as module
    example = tmp_path / "src" / "p" / "defs" / "enriched_dbt_project"

    def install(cmd, **_):
        example.mkdir(parents=True, exist_ok=True)
        return subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(module.subprocess, "run", install)
    project_service._install_enriched_dbt_project_component(tmp_path)
    assert not example.exists()
    example.mkdir()
    project_service._install_enriched_dbt_project_component(tmp_path)
    assert example.exists()
