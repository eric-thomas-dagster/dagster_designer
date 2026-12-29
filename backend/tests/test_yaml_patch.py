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


BLOCK = """type: x.Agent
attributes:
  steps:
  - id: reply
    system_prompt: |  # what it does
      You answer customers.

      - Be short:
          no greetings.
      Never promise a date.
    model: small
"""


def test_only_the_changed_line_of_a_text_block_changes():
    was = yaml.safe_load(BLOCK)["attributes"]["steps"][0]["system_prompt"]
    for said, gone in ((was.replace("a date", "a day: ever"), ["      Never promise a date."]), (was + "Add a name.\n", [])):
        new = yaml.safe_load(BLOCK)
        new["attributes"]["steps"][0]["system_prompt"] = said
        out = patched(BLOCK, new)
        assert yaml.safe_load(out) == new
        assert [x for x in BLOCK.splitlines() if x not in out.splitlines()] == gone
    for said in ("no line end", "  starts with spaces\nand more\n", "", "two ends\n\n", "\nstarts empty\n"):
        new["attributes"]["steps"][0]["system_prompt"] = said
        assert yaml.safe_load(patched(BLOCK, new)) == new
