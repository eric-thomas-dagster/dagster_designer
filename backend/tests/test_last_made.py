from app.api.projects import _last_made


def _info(key, status, run, made=None):
    return {"assetKey": {"path": key.split("/")}, "latestRun": {"id": run, "status": status}, "latestMaterialization": {"timestamp": "5000", "runId": made} if made else None}


def test_last_made():
    said = _last_made([_info("db/a", "SUCCESS", "r1", "r1"), _info("b", "FAILURE", "r2", "r1"), _info("c", "FAILURE", "r3"), _info("d", "FAILURE", "r4", "r4"), _info("e", "STARTED", "r5")])
    assert said == {"db/a": {"at": 5.0, "ok": True, "run_id": "r1"}, "b": {"at": 5.0, "ok": False, "run_id": "r2"}, "c": {"at": None, "ok": False, "run_id": "r3"},
                    "d": {"at": 5.0, "ok": True, "run_id": "r4"}}  # d was made before something else in its run failed
