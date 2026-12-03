"""The preview's mock context must answer every partition probe as "unpartitioned" instead of raising."""

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "preview_asset.py"


def _ctx():
    spec = importlib.util.spec_from_file_location("preview_asset_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.create_mock_context("a")


def test_partition_api_reports_unpartitioned():
    c = _ctx()
    assert c.has_partition_key is False
    assert c.has_partition_key_range is False
    assert c.partition_key_range is None
    assert c.partition_keys == []
    assert c.partition_time_window is None


def test_unknown_has_probe_is_false_but_other_attrs_still_raise():
    c = _ctx()
    assert c.has_some_future_probe is False
    try:
        c.totally_missing
    except AttributeError:
        return
    raise AssertionError("expected AttributeError")
