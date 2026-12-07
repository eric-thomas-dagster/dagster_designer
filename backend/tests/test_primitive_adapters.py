from app.services.primitive_adapters import to_community as t


def test_job():
    typ, a = t("job", {"job_name": "j", "asset_selection": ["a", "b"], "description": "d", "tags": {}})
    assert typ.endswith("AssetJobComponent") and a == {"job_name": "j", "description": "d", "asset_keys": ["a", "b"]}


def test_schedule_with_asset_selection_keeps_its_job_name_and_maps_timezone():
    typ, a = t("schedule", {"schedule_name": "s", "cron_expression": "0 6 * * *", "asset_selection": ["a"], "job_name": "j", "timezone": "America/New_York"})
    assert typ.endswith("CronScheduleComponent")
    assert a["asset_keys"] == ["a"] and a["job_name"] == "j" and a["execution_timezone"] == "America/New_York" and "timezone" not in a


def test_schedule_pointing_at_a_job_by_name_borrows_that_jobs_selection(tmp_path):
    d = tmp_path / "defs" / "myjob"
    d.mkdir(parents=True)
    (d / "defs.yaml").write_text("type: dagster_community_components.AssetJobComponent\nattributes:\n  job_name: myjob\n  asset_keys: [x, y]\n")
    typ, a = t("schedule", {"schedule_name": "s", "cron_expression": "0 6 * * *", "job_name": "myjob"}, tmp_path / "defs")
    assert a["asset_keys"] == ["x", "y"] and "job_name" not in a  # the schedule owns a fresh `<schedule>_job`
    assert t("schedule", {"schedule_name": "s", "cron_expression": "* * * * *", "job_name": "missing"}, tmp_path / "defs") is None


def test_sensors_and_checks_without_an_equivalent_return_none():
    assert t("sensor", {"sensor_type": "run_status", "sensor_name": "x", "job_name": "j"}) is None
    typ, a = t("sensor", {"sensor_type": "file", "sensor_name": "x", "job_name": "j", "file_path": "/in/a.csv"})
    assert a["directory_path"] == "/in" and a["file_pattern"] == "a.csv"
    typ, a = t("asset_check", {"check_name": "c", "asset_name": "orders", "check_type": "row_count", "threshold": 5})
    assert a["assets"]["orders"]["row_count_check"][0]["min_rows"] == 5
    assert t("asset_check", {"check_name": "c", "asset_name": "orders", "check_type": "freshness"}) is None


def test_generated_designer_yaml_converts_to_community():
    from app.services.primitive_adapters import convert_designer_yaml
    s3 = convert_designer_yaml({"type": "dagster_designer_components.S3SensorComponent", "attributes": {
        "sensor_name": "s", "bucket_name": "b", "job_name": "j", "pattern": "*.csv", "aws_region": "us-east-1", "minimum_interval_seconds": 30}})
    assert s3["type"].endswith("S3MonitorSensorComponent") and s3["attributes"]["key_pattern"] == "*.csv"
    job = convert_designer_yaml({"type": "dagster_designer_components.JobComponent", "attributes": {"job_name": "j", "asset_selection": ["a"]}})
    assert job["type"].endswith("AssetJobComponent") and job["attributes"]["asset_keys"] == ["a"]
    assert convert_designer_yaml({"type": "dagster_designer_components.EmailSensorComponent", "attributes": {}}) is None
