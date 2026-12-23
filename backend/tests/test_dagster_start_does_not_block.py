import asyncio
import json
import time

from app.api import dagster_webserver as dw


def test_the_process_scan_does_not_hold_up_other_requests(tmp_path, monkeypatch):
    """The scan takes ~17 s the first time on Windows; run on the event loop, it froze every other request."""
    (tmp_path / "proj").mkdir()
    (tmp_path / "p1.json").write_text(json.dumps({"directory_name": "proj"}), encoding="utf-8")
    monkeypatch.setattr(dw.settings, "projects_dir", tmp_path)
    monkeypatch.setattr(dw, "_trim_logs_for_project", lambda _id: None)
    monkeypatch.setattr(dw, "_project_ports", {})

    def slow_scan(port=None, project_path=None):
        time.sleep(0.6)
        return True, 1, 3001

    monkeypatch.setattr(dw, "check_dagster_webserver", slow_scan)

    async def longest_stall(call):
        task, worst = asyncio.ensure_future(call), 0.0
        while not task.done():
            t = time.perf_counter()
            await asyncio.sleep(0.01)
            worst = max(worst, time.perf_counter() - t)
        await task
        return worst

    assert asyncio.run(longest_stall(dw.start_dagster_ui("p1"))) < 0.4
    dw._project_ports.clear()
    assert asyncio.run(longest_stall(dw.get_dagster_ui_status("p1"))) < 0.4
