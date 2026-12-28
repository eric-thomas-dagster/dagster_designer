"""When a table or file counts as late, for the steps someone picked."""
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.models.project import AssetFieldOverrides, LateRule
from app.services import late_rules


def test_a_rule_is_written_the_way_dagster_reads_it():
    assert late_rules.reference(LateRule(hours=36)) == "{{ late_after(36) }}"
    assert late_rules.reference(LateRule(by="09:05", weekdays=True, timezone="America/New_York")) == "{{ late_by('5 9 * * 1-5', 'America/New_York') }}"
    compile(late_rules.CODE, "late_rules.py", "exec")


@pytest.mark.parametrize("bad", [{"by": "25:00"}, {"hours": 0}, {"by": "09:00", "timezone": "x') }} {{ y('"}])
def test_nothing_else_gets_into_the_file(bad):
    with pytest.raises(ValidationError):
        LateRule(**bad)


def test_only_rules_on_steps_that_are_there_are_listed():
    node = SimpleNamespace(id="orders", node_kind="asset", data={"asset_key": "orders", "group_name": "shop"})
    project = SimpleNamespace(graph=SimpleNamespace(nodes=[node]), asset_field_overrides={
        "orders": AssetFieldOverrides(late=LateRule(hours=24)), "gone": AssetFieldOverrides(late=LateRule(hours=1)), "x": AssetFieldOverrides(description="d")})
    [rule] = late_rules.listed(project)
    assert rule["asset_key"] == "orders" and rule["group"] == "shop" and rule["policy"] == {"type": "time_window", "fail_window_seconds": 86400}
