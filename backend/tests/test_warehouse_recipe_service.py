"""Recipes on warehouse upstreams: reading/writing warehouse_pipeline ops, and where an upstream's table, dialect and
connection come from."""
from pathlib import Path

import pytest
import yaml

from app.services.pipeline_recipe_service import (
    connection_text,
    engine_for_type,
    new_warehouse_pipeline_attributes,
    read_recipe,
    steps_needed,
    write_recipe,
)
from app.services.warehouse_recipe_service import (
    DEFAULT_ENV_VAR,
    dialect_from_url,
    dialect_of_connection,
    ensure_env_var,
    output_table_for,
    read_env_file,
    resolve_warehouse_target,
    save_target_connection,
)

WAREHOUSE_FLAT = {
    "type": "dagster_community_components.WarehousePipelineComponent",
    "attributes": {
        "asset_name": "paid_orders",
        "dialect": "duckdb",
        "database_url_env_var": "WAREHOUSE_DATABASE_URL",
        "source": {"upstream_table": "main.orders"},
        "operations": [
            {"op": "filter", "predicate": "status = 'paid'"},
            {"op": "join", "right": "main.customers", "how": "left", "on_columns": ["customer_id"]},
        ],
        "output_table": "main.paid_orders",
        "mode": "replace",
        "deps": ["models/orders"],
    },
}


def test_engine_for_warehouse_type():
    assert engine_for_type("dagster_community_components.WarehousePipelineComponent") == "warehouse"
    assert engine_for_type("proj.components.warehouse_pipeline.WarehousePipelineComponent") == "warehouse"


def test_read_warehouse_flat_keeps_unknown_ops():
    info = read_recipe(WAREHOUSE_FLAT)
    assert info["editable"] and info["engine"] == "warehouse" and info["shape"] == "flat"
    assert info["upstream_table"] == "main.orders"
    assert info["upstream_asset_key"] == "models/orders"
    assert info["dialect"] == "duckdb" and info["database_url_env_var"] == "WAREHOUSE_DATABASE_URL"
    assert [o["op"] for o in info["operations"]] == ["filter", "join"]


def test_write_warehouse_flat_replaces_only_ops():
    new_ops = [{"op": "filter", "predicate": "amount > 10"}, WAREHOUSE_FLAT["attributes"]["operations"][1]]
    out = write_recipe(WAREHOUSE_FLAT, new_ops)
    assert out["attributes"]["operations"] == new_ops
    for k in ("source", "output_table", "deps", "dialect", "database_url_env_var", "mode"):
        assert out["attributes"][k] == WAREHOUSE_FLAT["attributes"][k]
    assert WAREHOUSE_FLAT["attributes"]["operations"][0]["predicate"] == "status = 'paid'"  # input untouched


def test_read_warehouse_steps_one_sink_and_kind_table():
    parsed = {"type": "x.WarehousePipelineComponent", "attributes": {
        "asset_name": "a", "dialect": "snowflake",
        "steps": [{"id": "s", "source": {"kind": "table", "table": "raw.orders"}, "operations": [{"op": "distinct"}]}],
        "sinks": [{"from": "s", "table": "mart.a"}],
    }}
    info = read_recipe(parsed)
    assert info["editable"] and info["shape"] == "steps" and info["upstream_table"] == "raw.orders"
    assert info["upstream_asset_key"] is None  # no deps: the editor falls back to the table name
    out = write_recipe(parsed, [{"op": "limit", "n": 5}])
    assert out["attributes"]["steps"][0]["operations"] == [{"op": "limit", "n": 5}]


WAREHOUSE = "dagster_community_components.WarehousePipelineComponent"
SEVERAL = """type: dagster_community_components.WarehousePipelineComponent
attributes:
  asset_name: by_region
  resource_key: shop      # the saved connection
  dialect: postgresql     # a guess
  steps:
    - id: orders          # read
      source: {kind: sql, sql: "select * from orders"}
      operations: []
    - id: managers
      source: {kind: table, table: managers}
    - id: total
      source: {kind: ref, ref: orders}
      operations:
        - {op: group_by, group_by: [region], aggregations: {n: {col: id, agg: count}}}
        - {op: join, right: {ref: managers}, how: left, on: [region]}
"""


def test_one_step_from_a_query_opens():
    info = read_recipe({"type": WAREHOUSE, "attributes": {"dialect": "duckdb", "source": {"kind": "sql", "sql": "SELECT 1"}, "operations": []}})
    assert info["editable"] and info["shape"] == "flat" and info["source_label"] == "a database query"


def test_several_steps_open_one_by_one():
    parsed = yaml.safe_load(SEVERAL)
    info = read_recipe(parsed)
    assert [s["editable"] for s in info["steps"]] == [True] * 3 and info["step_id"] == "total"
    assert [s["source_label"] for s in info["steps"]] == ["a database query", "table managers", "step orders"]
    assert info["steps"][0]["connection"] == "shop" and steps_needed(parsed["attributes"]["steps"], 2) == [0, 1]
    assert write_recipe(parsed, [{"op": "limit", "n": 5}], 1)["attributes"]["steps"][1]["operations"] == [{"op": "limit", "n": 5}]


@pytest.mark.parametrize("sql,why", [("delete from orders", "more than read"), ("select * from @{variables('t')}", "filled in while it runs")])
def test_a_step_a_preview_must_not_run(sql, why):
    parsed = yaml.safe_load(SEVERAL.replace("select * from orders", sql))
    steps = read_recipe(parsed, 1)["steps"]
    assert why in steps[0]["reason"] and steps[2]["reason"] == steps[0]["reason"] and steps[1]["editable"]
    with pytest.raises(ValueError):
        write_recipe(parsed, [], 2)


def test_another_connection_keeps_the_rest_as_written():
    text = connection_text(SEVERAL, "local", 0, dialect_of_connection("x.DuckDBResourceComponent"))
    assert text == SEVERAL.replace("resource_key: shop ", "resource_key: local ").replace("dialect: postgresql ", "dialect: duckdb ")
    assert dialect_of_connection("x.SQLUrlResourceComponent") is None
    url = SEVERAL.replace("resource_key: shop ", "database_url_env_var: DB ")
    assert "resource_key: local " in connection_text(url, "local", 0) and "DB" not in connection_text(url, "local", 0)


def test_new_warehouse_attributes():
    attrs = new_warehouse_pipeline_attributes("top_customers", "models/customers", "main.customers", "duckdb",
                                              [{"op": "limit", "n": 3}], {"database_url_env_var": "W"},
                                              output_table_for("main.customers", "top_customers"), "sales")
    assert attrs["source"] == {"upstream_table": "main.customers"}
    assert attrs["output_table"] == "main.top_customers" and attrs["mode"] == "replace"
    assert attrs["deps"] == ["models/customers"] and attrs["database_url_env_var"] == "W"
    assert attrs["kinds"] == ["duckdb", "sql"] and attrs["group_name"] == "sales"
    assert output_table_for("orders", "x") == "x"
    assert output_table_for("db.schema.orders", "x") == "db.schema.x"


def test_dialect_from_url():
    assert dialect_from_url("duckdb:///C:/x/warehouse.duckdb") == "duckdb"
    assert dialect_from_url("postgresql+psycopg2://u:p@h/db") == "postgres"
    assert dialect_from_url("snowflake://u@acct/db") == "snowflake"
    assert dialect_from_url("sqlite:///x.db") is None
    assert dialect_from_url(None) is None


# ---------- resolve_warehouse_target ----------

def _project(tmp_path: Path, defs: dict[str, dict] | None = None, profiles: dict | None = None,
             env: str | None = None) -> tuple[Path, Path]:
    project_dir = tmp_path / "proj"
    src_dir = project_dir / "src" / "proj"
    (src_dir / "defs").mkdir(parents=True)
    for name, parsed in (defs or {}).items():
        (src_dir / "defs" / name).mkdir()
        (src_dir / "defs" / name / "defs.yaml").write_text(yaml.safe_dump(parsed), encoding="utf-8")
    if profiles is not None:
        dbt_dir = project_dir / "dbt_project"
        dbt_dir.mkdir()
        (dbt_dir / "profiles.yml").write_text(yaml.safe_dump(profiles), encoding="utf-8")
        (dbt_dir / "warehouse.duckdb").write_bytes(b"")
    if env is not None:
        (project_dir / ".env").write_text(env, encoding="utf-8")
    return project_dir, src_dir


DUCKDB_PROFILE = {"jaffle": {"target": "dev", "outputs": {"dev": {"type": "duckdb", "path": "warehouse.duckdb"}}}}


def test_dbt_model_uses_profile(tmp_path):
    project_dir, src_dir = _project(tmp_path, profiles=DUCKDB_PROFILE)
    t = resolve_warehouse_target(project_dir, src_dir, "models/stg_orders")
    assert t["warehouse"] and not t.get("reason")
    assert t["table"] == "main.stg_orders" and t["dialect"] == "duckdb"
    assert t["url"].startswith("duckdb:///") and t["url"].endswith("dbt_project/warehouse.duckdb")
    # Saving writes the derived URL to .env once, and reuses it after.
    conn = save_target_connection(project_dir, t)
    assert conn == {"database_url_env_var": DEFAULT_ENV_VAR}
    assert read_env_file(project_dir)[DEFAULT_ENV_VAR] == t["url"]
    assert save_target_connection(project_dir, t) == conn
    assert (project_dir / ".env").read_text(encoding="utf-8").count(DEFAULT_ENV_VAR) == 1


def test_dbt_model_without_profile_or_jinja_profile_is_unsupported(tmp_path):
    project_dir, src_dir = _project(tmp_path)
    assert resolve_warehouse_target(project_dir, src_dir, "models/x")["reason"]
    jinja = {"p": {"target": "dev", "outputs": {"dev": {"type": "postgres", "password": "{{ env_var('PW') }}"}}}}
    project_dir2, src_dir2 = _project(tmp_path / "b", profiles=jinja)
    t = resolve_warehouse_target(project_dir2, src_dir2, "models/x")
    assert t["warehouse"] and "Jinja" in t["reason"]


def test_ensure_env_var_avoids_clobbering(tmp_path):
    project_dir, _ = _project(tmp_path, env=f"{DEFAULT_ENV_VAR}=postgresql://other\nFOO=bar")
    name = ensure_env_var(project_dir, "duckdb:///x.duckdb")
    assert name == f"{DEFAULT_ENV_VAR}_2"
    env = read_env_file(project_dir)
    assert env[DEFAULT_ENV_VAR] == "postgresql://other" and env[name] == "duckdb:///x.duckdb" and env["FOO"] == "bar"


def test_upstream_warehouse_pipeline_passes_its_connection_on(tmp_path):
    project_dir, src_dir = _project(tmp_path, defs={"paid_orders": WAREHOUSE_FLAT})
    t = resolve_warehouse_target(project_dir, src_dir, "paid_orders")
    assert t == {"warehouse": True, "table": "main.paid_orders", "dialect": "duckdb",
                 "source_kind": "warehouse_pipeline", "database_url_env_var": "WAREHOUSE_DATABASE_URL"}
    assert save_target_connection(project_dir, t) == {"database_url_env_var": "WAREHOUSE_DATABASE_URL"}


def test_sql_transformer_upstream(tmp_path):
    defs = {
        "env_one": {"type": "p.dagster_designer_components.SqlTransformerComponent",
                    "attributes": {"asset_name": "env_one", "output_schema": "analytics", "connection_url_env_var": "PG_URL"}},
        "res_one": {"type": "p.dagster_designer_components.SqlTransformerComponent",
                    "attributes": {"asset_name": "res_one", "resource_key": "snowflake"}},
        "dbt_one": {"type": "p.dagster_designer_components.SqlTransformerComponent", "attributes": {"asset_name": "dbt_one"}},
    }
    project_dir, src_dir = _project(tmp_path, defs=defs, profiles=DUCKDB_PROFILE, env="PG_URL=postgresql+psycopg2://u:p@h/db\n")
    t = resolve_warehouse_target(project_dir, src_dir, "env_one")
    assert (t["table"], t["dialect"], t["database_url_env_var"], t.get("reason")) == ("analytics.env_one", "postgres", "PG_URL", None)
    t = resolve_warehouse_target(project_dir, src_dir, "res_one")
    assert t["warehouse"] and "resource" in t["reason"]
    t = resolve_warehouse_target(project_dir, src_dir, "dbt_one")
    assert t["table"] == "main.dbt_one" and t["dialect"] == "duckdb" and not t.get("reason")


def test_dataframe_upstream_is_not_warehouse(tmp_path):
    defs = {"orders": {"type": "dagster_community_components.PandasPipelineComponent",
                       "attributes": {"asset_name": "orders", "source": {"kind": "url", "url": "https://x/o.csv"}}}}
    project_dir, src_dir = _project(tmp_path, defs=defs)
    assert resolve_warehouse_target(project_dir, src_dir, "orders") == {"warehouse": False}
    assert resolve_warehouse_target(project_dir, src_dir, "nothing_here") == {"warehouse": False}
