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


STEPS = """type: x.Agent
attributes:
  steps:
    # reads everything
    - id: read
      op: extract   # the good one
      fields: [a, b]

    # then decides
    - id: sort
      op: decide
      choices:
        - yes
        - no
    - id: reply
      op: llm_call  # last
  name: care  # its name
"""


def _changed(change):
    new = yaml.safe_load(STEPS)
    change(new["attributes"])
    out = patched(STEPS, new)
    assert yaml.safe_load(out) == new
    was, now = STEPS.splitlines(), out.splitlines()
    return [x for x in was if x not in now], [x for x in now if x not in was]


def test_steps_come_go_and_move_without_touching_the_others():
    extra = {"id": "check", "op": "verify"}
    for at in range(4):
        gone, came = _changed(lambda a: a["steps"].insert(at, dict(extra)))
        assert gone == [] and came == ["    - id: check", "      op: verify"], at
    assert _changed(lambda a: a["steps"].pop(1)) == (["", "    # then decides", "    - id: sort", "      op: decide", "      choices:", "        - yes", "        - no"], [])
    assert _changed(lambda a: a["steps"].pop(2))[1] == [] and _changed(lambda a: a["steps"].pop(0))[1] == []
    assert _changed(lambda a: a["steps"].append(a["steps"].pop(1)))[1] == []  # moved as it was written
    assert _changed(lambda a: a["steps"].reverse())[1] == []


def test_settings_go_and_come_next_to_a_comment():
    assert _changed(lambda a: a["steps"][0].pop("fields")) == (["      fields: [a, b]"], [])
    gone, came = _changed(lambda a: (a["steps"][2].pop("op"), a["steps"][2].update(tool="x")))
    assert gone == ["      op: llm_call  # last"] and came == ["      tool: x"]
    assert _changed(lambda a: a["steps"][2].update(tool="x")) == ([], ["      tool: x"])
    assert _changed(lambda a: a.update(group="g")) == ([], ["  group: g"])
    assert _changed(lambda a: a["steps"][1]["choices"].append("maybe")) == ([], ["        - maybe"])


def test_a_longer_text_goes_in_like_the_rest():
    gone, came = _changed(lambda a: a["steps"][0].update(op="word " * 40 + "end"))
    assert gone == ["      op: extract   # the good one"] and len(came) == 2 and came[1].startswith("        word")


def test_whatever_changes_it_ends_up_right():
    import random
    rnd = random.Random(7)

    def shake(v, deep=0):
        if isinstance(v, dict):
            out = {k: shake(x, deep + 1) for k, x in v.items() if rnd.random() > 0.15}
            return {**out, **({f"n{rnd.randrange(9)}": rnd.choice([1, "a: b", None, [], {"q": [1]}, "x\ny\n"])} if rnd.random() < 0.3 else {})}
        if isinstance(v, list):
            out = [shake(x, deep + 1) for x in v if rnd.random() > 0.2]
            if rnd.random() < 0.3:
                rnd.shuffle(out)
            return out + ([{"id": "new", "t": "z"}] if rnd.random() < 0.3 else [])
        return v if rnd.random() > 0.15 else rnd.choice(["other", 3, None, "two\nlines"])

    for text in (TEXT, BLOCK, STEPS):
        for _ in range(400):
            new = shake(yaml.safe_load(text))
            assert yaml.safe_load(patched(text, new)) == new
