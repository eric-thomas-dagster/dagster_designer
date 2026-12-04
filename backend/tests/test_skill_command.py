from app.services.dagster_ai_service import apply_skill_command, pick_skill_command


def test_prefers_the_namespaced_command():
    assert pick_skill_command(["compact", "dagster-expert:dagster-expert", "dagster-expert"]) == "dagster-expert:dagster-expert"


def test_accepts_bare_or_other_namespace():
    assert pick_skill_command(["dagster-expert"]) == "dagster-expert"
    assert pick_skill_command(["/dagster:dagster-expert"]) == "dagster:dagster-expert"


def test_none_when_the_skill_is_not_registered():
    assert pick_skill_command(["compact", "dagster-community-components"]) is None


def test_apply_rewrites_only_the_leading_command():
    assert apply_skill_command("/dagster-expert what is this?", "dagster-expert:dagster-expert") == "/dagster-expert:dagster-expert what is this?"
    assert apply_skill_command("hello /dagster-expert", "x") == "hello /dagster-expert"


def test_apply_asks_in_words_when_unregistered():
    out = apply_skill_command("/dagster-expert what is this?", None)
    assert not out.startswith("/") and out.endswith("what is this?") and "dagster-expert" in out
