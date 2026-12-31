"""The planner knows the project's AI and builds a real wait for a person (see agent_facts)."""
from types import SimpleNamespace as NS

import pytest

from app.services import agent_facts
from app.services.genie_service import GenieClarifyingQuestion, GeniePick, _per_row_partition_misuse


@pytest.fixture(autouse=True)
def no_keys_in_designer(monkeypatch):
    for key in agent_facts.FIRST_MODELS:
        monkeypatch.delenv(key, raising=False)


def project(tmp_path, env="", defs=""):
    tmp_path.mkdir(exist_ok=True)
    (tmp_path / ".env").write_text(env, encoding="utf-8")
    if defs:
        d = tmp_path / "src/shop/defs/note"
        d.mkdir(parents=True)
        (d / "defs.yaml").write_text(defs, encoding="utf-8")
    return tmp_path


NOTE = """type: x.AgenticPipelineComponent
attributes:
  asset_name_prefix: note
  partition_type: daily
  partition_start: '2026-12-23'
  steps:
  - {id: answer, op: llm_call, model: mistral/mistral-large-latest, api_key_env_var: MISTRAL_API_KEY}
"""


@pytest.mark.parametrize("task, wanted", [
    ("write a careful reply to the unhappy ones for me to approve", True), ("Draft an email and ask me before it is sent", True),
    ("check it first, then post", True), ("Summarize each review", False), ("Load the approximate totals", False), ("Total revenue by region", False)])
def test_when_a_person_has_to_say_yes(task, wanted):
    assert agent_facts.wants_approval(task) is wanted


def test_the_ai_a_project_uses(tmp_path):
    assert agent_facts.project_ai(project(tmp_path, "OPENAI_API_KEY=x\nMISTRAL_API_KEY=y\n", NOTE)) == ("mistral/mistral-large-latest", "MISTRAL_API_KEY")


def test_the_one_saved_key_else_it_has_to_ask(tmp_path):
    assert agent_facts.project_ai(project(tmp_path, "# notes\nANTHROPIC_API_KEY='k'\nOPENAI_API_KEY=\n")) == ("claude-opus-5-6", "ANTHROPIC_API_KEY")
    assert agent_facts.project_ai(project(tmp_path, "ANTHROPIC_API_KEY=k\nOPENAI_API_KEY=k\n")) is None
    assert agent_facts.project_ai(None) is None


def test_a_new_step_never_gets_a_retired_gemini(tmp_path):
    assert agent_facts.project_ai(project(tmp_path / "a", "GEMINI_API_KEY=k\n")) == ("gemini/gemini-3.8-flash", "GEMINI_API_KEY")
    old = NOTE.replace("mistral/mistral-large-latest", "gemini/gemini-2.5-flash").replace("MISTRAL", "GEMINI")
    folder = project(tmp_path / "b", defs=old)
    assert agent_facts.project_ai(folder) == ("gemini/gemini-3.8-flash", "GEMINI_API_KEY")
    assert (folder / "src/shop/defs/note/defs.yaml").read_text(encoding="utf-8") == old


@pytest.mark.parametrize("model, now", [
    ("gemini-1.5-pro", "gemini-3.8-flash"), ("google/gemini-2.0-flash", "google/gemini-3.8-flash"), ("gemini-2.5-flash-lite", "gemini-2.5-flash-lite"),
    ("vertex_ai/gemini-2.5-flash", "vertex_ai/gemini-2.5-flash"), ("gemini/gemini-4-neon", "gemini/gemini-4-neon"), ("gpt-5.5", "gpt-5.5")])
def test_the_current_name_of_a_model(model, now):
    assert agent_facts.current_model(model) == now


def test_the_app_names_no_retired_gemini():
    import re
    from pathlib import Path
    app = Path(agent_facts.__file__).parents[1]
    named = {m for f in app.rglob("*.py") for m in re.findall(r"(?:gemini/)?gemini-\d[\w.-]*\w", f.read_text(encoding="utf-8"))}
    assert "gemini/gemini-3.8-flash" in named and not [m for m in named if agent_facts.current_model(m) != m]


def test_the_note_never_holds_a_key(tmp_path):
    note = agent_facts.planner_note("reply for me to approve", project(tmp_path, "OPENAI_API_KEY=sk-very-secret\n", NOTE.replace("mistral/mistral-large-latest", "gpt-5.5").replace("MISTRAL", "OPENAI")))
    assert "gpt-5.5" in note and "op: approve" in note and "secret" not in note
    assert agent_facts.planner_note("total by region", None) == ""


def plan(steps, question):
    return NS(picks=[GeniePick(component_type="agentic_pipeline", asset_name="a", upstream_asset_names=[], config={"steps": steps}, reason="", action="add")],
              clarifying_question=GenieClarifyingQuestion(question=question, options=None))


def test_the_question_goes_when_the_project_answers_it(tmp_path):
    p = plan([{"id": "s", "op": "llm_call"}, {"id": "r", "op": "route", "router": {"model": "TODO: pick", "api_key_env_var": "TODO"}}],
             "Which LLM provider/model should this pipeline use? (applies to every step)")
    agent_facts.fill_ai(p, project(tmp_path, "OPENAI_API_KEY=k\n"))
    steps = p.picks[0].config["steps"]
    assert steps[0]["model"] == steps[1]["router"]["model"] == "gpt-5.4-mini" and p.clarifying_question is None


def test_other_open_questions_stay(tmp_path):
    folder = project(tmp_path, "OPENAI_API_KEY=k\n")
    for p in (plan([{"id": "s", "op": "llm_call"}], "Which Slack channel should it post in?"),
              plan([{"id": "s", "op": "llm_call"}, {"id": "t", "op": "mcp_call", "path": "TODO: file"}], "Which AI provider should it use?"),
              plan([{"id": "s", "op": "llm_call"}], "What is the path of the file, and which LLM provider should it use?")):
        agent_facts.fill_ai(p, folder)
        assert p.clarifying_question


def test_a_choice_somebody_made_is_kept(tmp_path):
    p = plan([{"id": "s", "op": "llm_call", "model": "claude-opus-5-6", "api_key_env_var": "ANTHROPIC_API_KEY"}], "Which day?")
    agent_facts.fill_ai(p, project(tmp_path, "OPENAI_API_KEY=k\n"))
    assert p.picks[0].config["steps"][0]["model"] == "claude-opus-5-6"


def test_waiting_for_a_person_is_a_reason_for_one_pipeline():
    pick = GeniePick(component_type="agentic_pipeline", asset_name="a", upstream_asset_names=["reviews"], reason="", action="add",
                     config={"steps": [{"id": "w", "op": "llm_call"}, {"id": "ask", "op": "approve"}]})
    assert not _per_row_partition_misuse([pick])


def test_an_agent_is_kept_per_day_when_what_it_reads_is(tmp_path):
    folder = project(tmp_path, "", NOTE)
    p = plan([], "")
    p.picks[0].config["source"] = {"kind": "upstream_asset", "upstream_asset_key": "note"}
    agent_facts.same_days(p, folder)
    assert (p.picks[0].config["partition_type"], p.picks[0].config["partition_start"]) == ("daily", "2026-12-23")
    p.picks[0].config = {"source": {"kind": "upstream_asset", "upstream_asset_key": "other"}}
    agent_facts.same_days(p, folder)
    assert "partition_type" not in p.picks[0].config


TABLES = """type: x.ContextSqlToolServerComponent
attributes: {resource_key: shop_reader, mcp_server_resource_key: shop, tables: [{table: main.orders}]}
"""


def test_the_page_for_new_agents_says_how_to_build_one_and_what_it_can_look_in(tmp_path):
    folder = project(tmp_path, defs=TABLES)
    note = agent_facts.planner_note("Every morning tell me what sold", folder, "agents_pipelines")
    assert "cron_schedule" in note and "- shop: answers questions from database tables: main.orders" in note
    assert "BUILDING AN AGENT" not in agent_facts.planner_note("Total revenue by region", folder)
    assert "no lookups yet" in agent_facts.planner_note("Answer questions", project(tmp_path / "empty"), "agents_pipelines")


def looked_in(folder, step):
    plan = NS(picks=[GeniePick(component_type="agentic_pipeline", asset_name="a", upstream_asset_names=[], config={"steps": [step]}, reason="")])
    agent_facts.known_lookups(plan, folder)
    return plan.picks[0].config["steps"][0]


def test_steps_only_look_in_what_the_project_has(tmp_path):
    folder = project(tmp_path, defs=TABLES)
    shop = [{"server_resource_key": "shop"}]
    assert looked_in(folder, {"id": "a", "op": "tool_use_loop", "mcp_servers": [{"server_resource_key": "shop_reader"}]})["mcp_servers"] == shop
    assert looked_in(folder, {"id": "a", "op": "tool_use_loop", "mcp_servers": [{"server_resource_key": "made_up"}]})["mcp_servers"] == shop
    expert = {"name": "x", "mcp_servers": [{"server_resource_key": "made_up"}, "shop"]}
    assert looked_in(folder, {"id": "a", "op": "route", "specialists": [expert]})["specialists"][0]["mcp_servers"] == shop
    plain = looked_in(project(tmp_path / "empty"), {"id": "a", "op": "tool_use_loop", "max_iterations": 3, "system_prompt": "Hi", "mcp_servers": []})
    assert plain == {"id": "a", "op": "llm_call", "system_prompt": "Hi"}


def test_a_new_project_uses_the_key_saved_in_designer(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "x")
    assert agent_facts.project_ai(project(tmp_path)) == ("gpt-5.4-mini", "OPENAI_API_KEY")
    assert agent_facts.project_ai(project(tmp_path, "MISTRAL_API_KEY=y\n")) == ("mistral/mistral-large-latest", "MISTRAL_API_KEY")
    assert agent_facts.project_ai(project(tmp_path, "MISTRAL_API_KEY=y\nANTHROPIC_API_KEY=z\n")) is None


@pytest.mark.parametrize("task, timed", [
    ("Every morning read the reviews", True), ("each week, email me the total", True), ("every single day", True), ("on Mondays", True), ("every weekday at 7", True),
    ("a daily summary", True), ("Read every review", False), ("Total for each customer", False)])
def test_when_it_runs_by_itself(task, timed):
    assert agent_facts.names_a_time(task) is timed


def test_a_timed_agent_that_waits_for_a_person_gets_its_schedule(tmp_path):
    ask = "Every morning draft replies to the reviews for me to approve"
    assert "cron_schedule" in agent_facts.planner_note(ask, project(tmp_path))
    assert "cron_schedule" not in agent_facts.planner_note("Draft replies for me to approve", project(tmp_path))


def test_what_a_request_cannot_do_without():
    assert agent_facts.asked_for("Every morning draft replies for me to approve") == {"cron_schedule", "agentic_pipeline"}
    assert agent_facts.asked_for("Total revenue by region") == set()
