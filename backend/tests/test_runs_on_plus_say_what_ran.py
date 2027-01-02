"""A run of picked steps on Dagster+ says which, as one on this computer does."""
from app.api.runs import _normalize_runs
from app.services.dagster_plus_client import RUNS_QUERY


def test_a_run_says_what_it_was_asked_to_make():
    assert "assetSelection { path }" in RUNS_QUERY
    made = [{"path": ["shop", f"t{i}"]} for i in range(7)]
    runs, _ = _normalize_runs({"runsOrError": {"results": [
        {"runId": "a", "status": "SUCCESS", "pipelineName": "__ASSET_JOB", "assetSelection": made}, {"runId": "b", "status": "SUCCESS", "pipelineName": "daily", "assetSelection": None}]}})
    assert (runs[0].assets[0], len(runs[0].assets), runs[0].asset_count) == ("shop/t0", 5, 7)
    assert (runs[1].assets, runs[1].asset_count) == ([], 0)
