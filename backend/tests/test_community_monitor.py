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
    t, e = _one(b("custom", {"sql": "select count(*) from orders where total < 0"}, name="m", asset="orders", severity="warn"))
    assert (t, e["expected_result"]) == ("custom_sql_check", 0)


def test_kinds_without_a_community_equivalent_return_none():
    assert b("freshness", {"max_age_seconds": 60}, name="m", asset="orders", severity="warn") is None
    assert b("any", {}, name="m", asset="orders", severity="warn") is None
    assert b("accepted_range", {"column": "c"}, name="m", asset="orders", severity="warn") is None
