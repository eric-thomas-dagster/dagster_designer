"""When a table or file counts as late, for the steps someone picked."""
from types import SimpleNamespace

import pytest
import yaml
from pydantic import ValidationError

from app.models.project import AssetFieldOverrides, LateRule
from app.services import late_rules
from app.services.plus_change import ChangeError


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


OWN = """# ours, by hand
type: dagster.DefsFolderComponent

post_processing:
  assets:
    - target: "key:orders"   # the big one
      attributes:
        owners: [team:shop]
"""


def test_a_rule_on_dagster_plus_only_adds_its_own_lines():
    text, module = late_rules.in_repository(OWN, None, ["orders", "raw/customers"], LateRule(hours=36))
    assert module == late_rules.CODE
    for line in OWN.splitlines():
        assert line in text
    entries = yaml.safe_load(text)["post_processing"]["assets"]
    assert entries[0]["attributes"] == {"owners": ["team:shop"], "freshness_policy": "{{ late_after(36) }}"}
    assert entries[1] == {"target": "key:raw/customers", "attributes": {"freshness_policy": "{{ late_after(36) }}"}}
    # Off again: what was there stays.
    again, _ = late_rules.in_repository(text, module, ["raw/customers"], LateRule(hours=2), ["orders"])
    assert [e["attributes"] for e in yaml.safe_load(again)["post_processing"]["assets"]] == [{"owners": ["team:shop"]}, {"freshness_policy": "{{ late_after(2) }}"}]


def test_a_rule_on_dagster_plus_can_be_the_first():
    text, _ = late_rules.in_repository(None, None, ["orders"], LateRule(by="09:00"))
    assert yaml.safe_load(text) == {"type": "dagster.DefsFolderComponent", "template_vars_module": ".late_rules",
                                    "post_processing": {"assets": [{"target": "key:orders", "attributes": {"freshness_policy": "{{ late_by('0 9 * * *', 'UTC') }}"}}]}}


@pytest.mark.parametrize("text, module, rule", [
    ("type: my.Other\n", None, LateRule(hours=1)), ("type: dagster.DefsFolderComponent\ntemplate_vars_module: .mine\n", None, LateRule(hours=1)),
    (OWN, "x = 1\n", LateRule(hours=1)), (OWN, None, None)])
def test_what_cant_be_done_from_here_is_said(text, module, rule):
    with pytest.raises(ChangeError):
        late_rules.in_repository(text, module, ["orders"], rule)
