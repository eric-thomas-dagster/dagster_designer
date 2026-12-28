"""Checks suggested from the rows a step gave last."""
from app.services import suggest_checks

ROWS = [{"order_id": i, "status": ["paid", "open"][i % 2], "amount": 5.5 * i, "note": None if i % 3 else "x", "tags": ["a"]} for i in range(40)]


def test_they_fit_the_data():
    found = {c["id"]: c for c in suggest_checks.suggest(ROWS, list(ROWS[0]), 4000)}
    assert found["enough_rows"]["min_row_count"] == 2000 and found["enough_rows"]["on"]
    assert found["no_repeats_in_order_id"]["check_kind"] == "uniqueness"
    assert found["order_id_not_blank"]["on"] and "note_not_blank" not in found
    assert found["amount_not_negative"]["min_value"] == 0
    assert found["known_values_in_status"]["accepted_values"] == ["open", "paid"] and not found["known_values_in_status"]["on"]


def test_nothing_that_would_fail_today():
    rows = [{"id": 1, "amount": -2}, {"id": 1, "amount": 4}]
    kinds = {c["check_kind"] for c in suggest_checks.suggest(rows, ["id", "amount"], 2)}
    assert "uniqueness" not in kinds and "accepted_range" not in kinds
    assert [c["on"] for c in suggest_checks.suggest([], ["id"], 0)] == [False]
