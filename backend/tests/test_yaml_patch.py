import yaml

from app.services.yaml_patch import patched

TEXT = """type: x.Agent  # the kind
attributes:
  name: care
  steps:
  - id: sort
    system_prompt: Sort the customer message into one category,
      and only one.
  - id: reply
    system_prompt: Write a reply.
    tags: [a, b]
  cron: '0 6 * * *'
"""


def test_only_the_changed_lines_change():
    new = yaml.safe_load(TEXT)
    new["attributes"]["steps"][1]["system_prompt"] = "Write a reply: no blanks."
    new["attributes"]["cron"] = "0 7 * * *"
    new["attributes"]["timezone"] = "UTC"
    new["attributes"]["steps"][1]["rounds"] = 2
    out = patched(TEXT, new)
    assert yaml.safe_load(out) == new
    was, now = TEXT.splitlines(), out.splitlines()
    assert [x for x in was if x not in now] == ["    system_prompt: Write a reply.", "  cron: '0 6 * * *'"]
    assert len(now) == len(was) + 2


def test_anything_else_still_ends_up_right():
    for new in ({"type": "y"}, {"type": "x.Agent", "attributes": {"steps": [], "name": "a\nb: c\n"}}, {"type": "x.Agent", "attributes": None}):
        assert yaml.safe_load(patched(TEXT, new)) == new
    long = {"type": "x.Agent", "attributes": {**yaml.safe_load(TEXT)["attributes"], "name": "word " * 60 + "\n\nend"}}
    assert yaml.safe_load(patched(TEXT, long)) == long
