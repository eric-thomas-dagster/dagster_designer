from app.api.projects import _epoch_to_iso


def test_epoch_to_iso():
    assert _epoch_to_iso(1_700_000_000.5) == "2023-11-14T22:13:20Z"
    assert _epoch_to_iso(None) is None
    assert _epoch_to_iso("nope") is None
