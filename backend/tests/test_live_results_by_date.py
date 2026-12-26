"""What an AI gets when it asks for one date of something that is live on Dagster+."""
import asyncio

import pytest

from app.services import plus_change, plus_live
from app.services.mcp_protocol import ToolError

DAYS = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"]


def _ask(monkeypatch, split=True):
    async def answer(project, query, code_location, values):
        dates = values["dates"]
        day = dates[0] if dates else DAYS[-1]
        made = [] if day in ("2026-12-23", "2025-01-01") else [
            {"timestamp": "1798300000000", "runId": "r1", "partition": day if split else None,
             "metadataEntries": [{"label": "note__text", "mdStr": f"About {day}"}]}]
        ranges = [{"status": "MATERIALIZED", "startKey": DAYS[0], "endKey": DAYS[1]}, {"status": "FAILED", "startKey": DAYS[2], "endKey": DAYS[2]},
                  {"status": "MATERIALIZED", "startKey": DAYS[3], "endKey": DAYS[3]}]
        return {"assetNodes": [{"isPartitioned": split, "partitionKeys": DAYS if split else [],
                                "assetPartitionStatuses": {"ranges": ranges} if split else {"materializedPartitions": []}, "assetMaterializations": made}]}
    monkeypatch.setattr(plus_change, "_ask", answer)


def _result(date=None):
    return asyncio.run(plus_live.result(object(), "note", 10, date))


def test_one_date(monkeypatch):
    _ask(monkeypatch)
    out = _result("2026-12-22")
    assert out["date"] == "2026-12-22" and out["result"] == {"text": "About 2026-12-22"}


def test_the_newest_one_says_which_dates_there_are(monkeypatch):
    _ask(monkeypatch)
    out = _result()
    assert out["date"] == "2026-12-24"
    assert out["dates_with_a_result"] == ["2026-12-21", "2026-12-22", "2026-12-24"] and out["dates_that_failed"] == ["2026-12-23"]


def test_a_date_that_failed_says_so(monkeypatch):
    _ask(monkeypatch)
    with pytest.raises(ToolError, match="that run failed.*2026-12-21, 2026-12-22, 2026-12-24"):
        _result("2026-12-23")
    with pytest.raises(ToolError, match="no result for 2025-01-01. It has one for"):
        _result("2025-01-01")


def test_something_that_is_not_split_by_date(monkeypatch):
    _ask(monkeypatch, split=False)
    assert "date" not in _result() and "dates_with_a_result" not in _result()
    with pytest.raises(ToolError, match="isn't split by date"):
        _result("2026-12-22")
