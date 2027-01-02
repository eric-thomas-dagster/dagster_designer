from app.services.community_monitor import build_attributes as b


def _one(attrs, asset="orders"):
    (check_type, entries), = attrs["assets"][asset].items()
    return check_type, entries[0]


def test_accepted_range():
    t, e = _one(b("accepted_range", {"column": "total", "min_value": 0, "max_value": 2000}, name="m", asset="orders", severity="warn"))
    assert t == "range_check" and e["columns"] == [{"column": "total", "min_value": 0, "max_value": 2000}]
    assert e["name"] == "m" and e["severity"] == "WARN"


def test_severity_error_and_one_sided_range():
    t, e = _one(b("accepted_range", {"column": "c", "min_value": 5}, name="m", asset="orders", severity="error"))
    assert e["columns"] == [{"column": "c", "min_value": 5}] and e["severity"] == "ERROR"


def test_null_ratio_is_converted_to_a_percentage():
    t, e = _one(b("null_ratio", {"column": "email", "max_null_ratio": 0.05}, name="m", asset="orders", severity="warn"))
    assert (t, e["metric"], e["max_value"]) == ("static_threshold", "null_pct:email", 5.0)


def test_row_count_bounds_and_zscore():
    t, e = _one(b("row_count", {"min_row_count": 10, "max_row_count": 99}, name="m", asset="orders", severity="warn"))
    assert (t, e["min_rows"], e["max_rows"]) == ("row_count_check", 10, 99)
    t, e = _one(b("row_count", {"z_score_threshold": 3}, name="m", asset="orders", severity="warn"))
    assert (t, e["method"], e["threshold"]) == ("anomaly_detection", "z_score", 3)


def test_values_uniqueness_not_null_custom():
    assert _one(b("accepted_values", {"column": "region", "values": ["us", "eu"]}, name="m", asset="orders", severity="warn"))[1]["allowed_values"] == ["us", "eu"]
    assert _one(b("uniqueness", {"column": "id"}, name="m", asset="orders", severity="warn"))[1]["columns"] == [{"column": "id"}]
    assert _one(b("not_null", {"column": "id"}, name="m", asset="orders", severity="warn"))[1]["columns"] == ["id"]
    t, e = _one(b("custom", {"python": "ok = df['a'] > 0\nreturn ok.all()\n"}, name="m", asset="orders", severity="warn"))
    assert (t, e["python_code"]) == ("custom_dataframe_check", "ok = df['a'] > 0\nok.all()")
    assert b("custom", {"sql": "select 1"}, name="m", asset="orders", severity="warn") is None  # needs a connection in the library


def test_kinds_without_a_community_equivalent_return_none():
    assert b("freshness", {"max_age_seconds": 60}, name="m", asset="orders", severity="warn") is None
    assert b("any", {}, name="m", asset="orders", severity="warn") is None
    assert b("accepted_range", {"column": "c"}, name="m", asset="orders", severity="warn") is None


def test_what_goes_to_dagster_plus_is_what_the_library_knows():
    from app.services.community_monitor import advanced
    def a(kind, **params):
        got = advanced(kind, params, name="m", asset="orders", severity="warn")
        return got and {k: v for k, v in _one(got)[1].items() if k not in ("name", "severity")}
    assert a("row_count", min_row_count=5) == {"min_rows": 5}
    assert a("sum_check", column="total", min_sum=0) == {"metric": "sum:total", "min_value": 0}
    assert a("mean_shift", column="total", max_delta_pct=20, baseline_window=14) == {"metric": "mean:total", "max_delta": 20, "history": 14}
    assert a("min_max_check", column="total", min_of_min=None, max_of_max=9) == {"columns": [{"column": "total", "max_value": 9}]}
    assert a("duplicate_count", columns=["a", "b"], max_duplicates=2) == {"columns": [{"columns": ["a", "b"], "max_duplicates": 2}]}
    assert a("anomaly_detection", metric="row_count", method="zscore", threshold=3.0, window=30) == {"metric": "num_rows", "method": "z_score", "threshold": 3.0, "history": 30}
    assert a("regex_match", column="email", pattern="@") == {"column": "email", "regex_pattern": "@"}
    assert a("freshness", max_age_seconds=5) is None and a("sum_check", column="total") is None


def test_checks_for_one_live_project_wait_in_one_draft(tmp_path, monkeypatch):
    import yaml

    from app.services import drafts_service
    from app.services.community_monitor import COMMUNITY_TYPE, own_time
    monkeypatch.setattr(drafts_service, "_read", lambda p, kept=(kept := []): list(kept))
    monkeypatch.setattr(drafts_service, "_write", lambda p, drafts: kept.__setitem__(slice(None), drafts))
    def add(name, asset, where="shop", at=None):
        checks = b("not_null", {"column": name}, name=name, asset=asset, severity="error")
        return drafts_service.add_checks("p", where, "prod", COMMUNITY_TYPE, asset, checks, own_time(name, asset, at, "Europe/Paris") if at else None)
    add("id", "orders", at="0 6 * * *")
    add("email", "people")
    two = add("id", "orders", at="0 7 * * *")  # the same one again
    assert two.title == "2 checks on 2 tables and files" and len(kept) == 1
    checks, schedule = two.pieces
    assert checks["attributes"]["assets"]["orders"]["null_check"] == [{"name": "id", "columns": ["id"], "severity": "ERROR"}]
    assert (schedule["component_id"], schedule["attributes"]["cron_expression"], schedule["attributes"]["asset_check_keys"]) == ("cron_schedule", "0 7 * * *", ["orders:id"])
    assert list(yaml.safe_load(two.attributes)) == ["orders_checks", "id_schedule"]
    assert len(add("id", "orders").pieces) == 1  # without a time of its own now
    assert add("id", "orders", "other").title == "1 check on orders" and len(kept) == 2


def test_suggested_checks_of_a_live_table_wait_as_a_draft(monkeypatch):
    import asyncio
    from types import SimpleNamespace as N

    from app.api import projects as api
    from app.services import drafts_service, watch
    node = N(id="orders", node_kind="asset", data={"asset_key": "orders", "code_location": "shop", "schedules": [{"name": "s", "cron": "0 6 * * *"}]})
    project = N(id="p", is_dagster_plus=True, dagster_plus_deployment="prod", directory_name="", graph=N(nodes=[node]), components=[])
    monkeypatch.setattr(api.project_service, "get_project", lambda _: project)
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda _: None)
    monkeypatch.setattr(watch, "table_of", lambda *a: None)
    async def ask(*a):
        return {"assetNodes": [{"assetKey": {"path": ["orders"]}, "metadataEntries": [], "assetMaterializations": [{"metadataEntries": [{"schema": None}, {"schema": {"columns": [{"name": "order_id"}, {"name": "total"}]}}]}]}]}
    monkeypatch.setattr(api, "_run_dagster_graphql", ask)
    kept: list = []
    monkeypatch.setattr(drafts_service, "_read", lambda p: list(kept))
    monkeypatch.setattr(drafts_service, "_write", lambda p, drafts: kept.__setitem__(slice(None), drafts))
    offered = asyncio.run(api.suggest_auto_coverage("p", {"asset_key": "orders"})).suggestions
    assert {s.check_kind for s in offered} == {"row_count", "uniqueness", "null_ratio"}  # no freshness: nothing live can take it
    done = asyncio.run(api.apply_auto_coverage("p", api.ApplyCoverageRequest(asset_key="orders", suggestions=offered)))
    assert (done.applied, done.drafts, done.failed) == (len(offered),) * 2 + ([],)
    assert len(kept) == 1 and kept[0].location_name == "shop" and kept[0].title == f"{len(offered)} checks on orders"


def test_a_dbt_test_is_one_check_not_two(monkeypatch, tmp_path):
    """Dagster lists a dbt test as a check of its asset, and dbt's own files list it again."""
    import asyncio
    import json
    from types import SimpleNamespace as N

    from app.api import projects as api
    for name in ("shop", "ads"):
        (tmp_path / name / "target").mkdir(parents=True)
        (tmp_path / name / "dbt_project.yml").write_text(f"name: {name}\n")
        tests = {f"test.{name}.{t}.1": {"resource_type": "test", "name": t, "package_name": name, "test_metadata": {"name": "not_null", "kwargs": {"column_name": "id"}},
                                        "depends_on": {"nodes": [f"model.{name}.{m}"]}} for t, m in (("not_null_people_id", "people"), ("not_null_new_id", "new"))}
        (tmp_path / name / "target" / "manifest.json").write_text(json.dumps({"nodes": tests}))
    def asset(key, project, *checks):
        return N(id=key, node_kind="asset", data={"asset_key": key, "component_id": project, "component_type": "x.Dbt", "checks": [{"name": c, "key": f"{key}:{c}"} for c in checks]})
    nodes = [asset("people", "shop", "not_null_people_id", "my_own"), asset("ads/people", "ads", "not_null_people_id")]
    project = N(id="p", is_dagster_plus=False, directory_name="p", graph=N(nodes=nodes), components=[])
    monkeypatch.setattr(api.project_service, "get_project", lambda _: project)
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda _: tmp_path)
    monkeypatch.setattr(api.project_service, "get_project_root_module", lambda _: "p")
    found = asyncio.run(api.list_monitors("p")).monitors
    assert sorted((m.kind, m.label, m.target_asset_keys[0]) for m in found) == [
        ("asset_check", "my_own", "people"),
        ("dbt_test", "not_null.id", "ads/people"), ("dbt_test", "not_null.id", "model/ads/new"),
        ("dbt_test", "not_null.id", "model/shop/new"), ("dbt_test", "not_null.id", "people")]


def test_a_checks_own_schedule_is_listed_before_dagster_has_loaded(tmp_path):
    from app.api.primitives import _parse_automations_from_yaml
    folder = tmp_path / "src" / "shop" / "defs" / "monitors" / "rows_schedule"
    folder.mkdir(parents=True)
    (folder / "defs.yaml").write_text("type: dagster_community_components.CronScheduleComponent\nattributes: {schedule_name: rows_schedule, cron_expression: 0 6 * * *}\n")
    assert [s["name"] for s in _parse_automations_from_yaml(tmp_path)["schedules"]] == ["rows_schedule"]


def test_zeros_and_the_highest_few_go_to_dagster_plus_too():
    from app.services.community_monitor import advanced
    of = lambda kind, params: advanced(kind, params, name="c", asset="t", severity="warn")  # noqa: E731
    [zeros] = of("zero_count", {"column": 'a "b"', "max_zeros": 2})["assets"]["t"]["custom_dataframe_check"]
    assert zeros["python_code"] == r'int((df["a \"b\""].isna() | (df["a \"b\""] == 0)).sum())' and zeros["expected_result"] == 2
    [top] = of("quantile_check", {"column": "n", "quantile": 0.9, "max_value": 5})["assets"]["t"]["custom_dataframe_check"]
    assert top["python_code"] == 'float(df["n"].quantile(0.9))' and top["comparison"] == "less_than_or_equal"
    assert of("quantile_check", {"column": "n"}) is None
