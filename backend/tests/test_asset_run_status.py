"""The last run of each step, for the colors on the map (scripts/extract_asset_run_status.py)."""
import json
import sys

import dagster as dg
from dagster._core.definitions.job_base import InMemoryJob
from dagster._core.execution.api import execute_run

from scripts import extract_asset_run_status as script


def _statuses(monkeypatch, capsys, home, keys):
    monkeypatch.setattr(sys, "argv", ["x", str(home), keys])
    capsys.readouterr()
    script.main()
    return {k: v["status"] for k, v in json.loads(capsys.readouterr().out.strip().splitlines()[-1]).items()}


def test_a_run_started_by_a_schedule_counts_too(tmp_path, monkeypatch, capsys):
    broken = []

    @dg.asset
    def orders():
        if broken:
            raise ValueError("no file")

    @dg.asset(deps=[orders])
    def totals():
        pass

    @dg.asset
    def untouched():
        pass

    (tmp_path / "dagster.yaml").write_text("telemetry:\n  enabled: false\n", encoding="utf-8")
    defs = dg.Definitions(assets=[orders, totals, untouched], jobs=[dg.define_asset_job("nightly", [orders, totals], executor_def=dg.in_process_executor)])
    job = defs.resolve_job_def("nightly")
    with dg.DagsterInstance.from_config(str(tmp_path)) as instance:
        run = instance.create_run_for_job(job)
        assert run.asset_selection is None  # what a schedule starts looks like this
        execute_run(InMemoryJob(job), run, instance)
        assert _statuses(monkeypatch, capsys, tmp_path, "orders,totals,untouched") == {"orders": "success", "totals": "success"}
        broken.append(1)
        execute_run(InMemoryJob(job), instance.create_run_for_job(job), instance)
        assert _statuses(monkeypatch, capsys, tmp_path, "orders")["orders"] == "failure"


def test_one_broken_step_leaves_the_others_green(tmp_path, monkeypatch, capsys):
    @dg.asset
    def orders():
        pass

    @dg.asset(deps=[orders])
    def newsletter():
        raise ValueError("no key")

    @dg.asset(deps=[newsletter])
    def sent():
        pass

    (tmp_path / "dagster.yaml").write_text("telemetry:\n  enabled: false\n", encoding="utf-8")
    with dg.DagsterInstance.from_config(str(tmp_path)) as instance:
        dg.materialize([orders, newsletter, sent], instance=instance, raise_on_error=False)
    assert _statuses(monkeypatch, capsys, tmp_path, "orders,newsletter,sent") == {"orders": "success", "newsletter": "failure", "sent": "failure"}
