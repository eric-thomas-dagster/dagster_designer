import yaml

from app.api.pipelines import generate_defs_yaml, uses_designer_components


def _docs(text):
    return [yaml.safe_load(d) for d in text.split("---\n") if d.strip()]


def test_schedule_pipeline_is_one_cron_schedule_that_owns_the_job():
    (doc,) = _docs(generate_defs_yaml("daily", "d", ["a", "b"], "m", "schedule", "0 6 * * *"))
    assert doc["type"] == "dagster_community_components.CronScheduleComponent"
    assert doc["attributes"]["asset_keys"] == ["a", "b"] and doc["attributes"]["job_name"] == "daily"
    assert doc["attributes"]["cron_expression"] == "0 6 * * *"


def test_manual_pipeline_is_an_asset_job():
    (doc,) = _docs(generate_defs_yaml("daily", "d", ["a"], "m", "manual"))
    assert doc["type"] == "dagster_community_components.AssetJobComponent"
    assert doc["attributes"] == {"job_name": "daily", "description": "d", "asset_keys": ["a"]}


def test_s3_and_file_sensors_use_the_community_monitors():
    job, sensor = _docs(generate_defs_yaml("p", "d", ["a"], "m", "sensor", None,
                                           {"sensor_type": "s3", "bucket_name": "b", "pattern": "*.csv", "aws_region": "eu-west-1"}))
    assert sensor["type"].endswith("S3MonitorSensorComponent")
    assert sensor["attributes"]["key_pattern"] == "*.csv" and sensor["attributes"]["region_name"] == "eu-west-1"
    _, fs = _docs(generate_defs_yaml("p", "d", ["a"], "m", "sensor", None, {"sensor_type": "file", "file_path": "/in/x.csv"}))
    assert fs["type"].endswith("FilesystemMonitorSensorComponent")
    assert fs["attributes"]["directory_path"] == "/in" and fs["attributes"]["file_pattern"] == "x.csv"


def test_only_kinds_without_a_community_equivalent_need_the_designer_package():
    assert not uses_designer_components("schedule", None)
    assert not uses_designer_components("sensor", {"sensor_type": "s3"})
    assert uses_designer_components("sensor", {"sensor_type": "webhook"})
