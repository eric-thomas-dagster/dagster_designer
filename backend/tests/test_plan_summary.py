"""The plain-language plan summary: the planner's own `summary` field and the fallback built from the picks."""

from app.api.genie import _plan_response
from app.services import claude_code_planner as cc
from app.services import plan_summary as ps
from app.services.genie_service import SYSTEM_PROMPT, GeniePick, GeniePlan

CATALOG = {
    "csv_file_ingestion": {"id": "csv_file_ingestion", "name": "CSV File Reader"},
    "aggregate": {"id": "aggregate", "name": "Group and Aggregate"},
    "csv_writer": {"id": "csv_writer"},  # no display name in the catalog
}


def _pick(ctype: str, asset: str, action: str = "add", config: dict | None = None) -> GeniePick:
    return GeniePick(component_type=ctype, asset_name=asset, upstream_asset_names=[], config=config or {}, reason="r", action=action)


def test_display_name_prefers_catalog_name_then_humanizes_the_id():
    assert ps.display_name("csv_file_ingestion", CATALOG) == "CSV File Reader"
    assert ps.display_name("csv_writer", CATALOG) == "Csv writer"
    assert ps.display_name("not_in_catalog", None) == "Not in catalog"


def test_cron_to_words_covers_the_common_schedules():
    assert ps.cron_to_words("0 7 * * *") == "Every day at 7:00"
    assert ps.cron_to_words("30 18 * * 1-5") == "Every weekday at 18:30"
    assert ps.cron_to_words("0 9 * * 1") == "Every Monday at 9:00"
    assert ps.cron_to_words("0 6 1 * *") == "On the 1st of every month at 6:00"
    assert ps.cron_to_words("0 * * * *") == "Every hour"
    assert ps.cron_to_words("*/15 * * * *") == "Every 15 minutes"
    assert ps.cron_to_words("@daily") == "Every day at 0:00"
    assert ps.cron_to_words("0 7 * 1 *") is None  # unusual: leave it to the raw-cron wording


def test_fallback_summary_lists_steps_in_order_with_schedule_first():
    picks = [
        _pick("csv_file_ingestion", "sales", config={"file_path": "sales.csv"}),
        _pick("aggregate", "revenue_by_region", config={"cron_schedule": "0 7 * * *"}),
        _pick("csv_writer", "summary_csv"),
    ]
    assert ps.fallback_summary(picks, CATALOG) == (
        "Every day at 7:00: CSV File Reader (sales), Group and Aggregate (revenue_by_region) and Csv writer (summary_csv)."
    )


def test_fallback_summary_without_schedule_counts_steps_and_words_edits_and_removes():
    picks = [_pick("csv_file_ingestion", "sales"), _pick("", "orders_clean", "edit"), _pick("", "old_report", "remove")]
    assert ps.fallback_summary(picks, CATALOG) == "3 steps: CSV File Reader (sales), change orders_clean and remove old_report."
    assert ps.fallback_summary([_pick("aggregate", "totals")], CATALOG) == "1 step: Group and Aggregate (totals)."


def test_fallback_summary_shortens_long_plans_and_unknown_crons():
    picks = [_pick("aggregate", f"a{i}") for i in range(7)]
    text = ps.fallback_summary(picks, CATALOG)
    assert text.startswith("7 steps: Group and Aggregate (a0)") and text.endswith("and 3 more steps.")
    odd = [_pick("aggregate", "x", config={"cron_schedule": "0 7 * 1 *"})]
    assert ps.fallback_summary(odd, CATALOG).startswith("On schedule 0 7 * 1 *: ")


def test_summary_for_prefers_the_planner_and_is_empty_without_picks():
    picks = [_pick("aggregate", "totals")]
    assert ps.summary_for("  Every day at 7:00:\n read sales.csv  ", picks, CATALOG) == "Every day at 7:00: read sales.csv"
    assert ps.summary_for(None, picks, CATALOG) == "1 step: Group and Aggregate (totals)."
    assert ps.summary_for("", picks, CATALOG) == "1 step: Group and Aggregate (totals)."
    assert ps.summary_for(None, [], CATALOG) == ""
    assert len(ps.summary_for("x" * 1000, picks, CATALOG)) == ps.MAX_SUMMARY_CHARS


def _cc_data(out: dict) -> dict:
    return {"structured_output": out, "usage": {}}


def test_claude_code_planner_keeps_its_summary_and_display_names():
    out = {
        "picks": [{"component_id": "csv_file_ingestion", "asset_name": "sales", "reason": "read the file"}],
        "summary": "Every day at 7:00: read sales.csv, total revenue by region, save summary.csv",
    }
    plan = cc.to_plan(_cc_data(out), "t", CATALOG, "Claude Code")
    assert plan.summary == out["summary"]
    assert plan.picks[0].display_name == "CSV File Reader"


def test_claude_code_planner_without_summary_falls_back():
    out = {"picks": [{"component_id": "csv_file_ingestion", "asset_name": "sales", "reason": "r"}]}
    assert cc.to_plan(_cc_data(out), "t", CATALOG, "Claude Code").summary == "1 step: CSV File Reader (sales)."


def test_planners_ask_for_a_summary():
    assert "summary" in cc.PLAN_SCHEMA["properties"]
    assert "summary" not in cc.PLAN_SCHEMA["required"]  # optional: older CLIs and models may leave it out
    assert "`summary`" in cc.RULES and '"summary"' in SYSTEM_PROMPT


def test_plan_response_carries_summary_and_display_name():
    pick = _pick("aggregate", "totals")
    pick.display_name = "Group and Aggregate"
    plan = GeniePlan(picks=[pick], task="t", model_used="m", tokens_prompt=1, tokens_completion=2, notes=[], summary="Totals.")
    body = _plan_response(plan).model_dump()
    assert body["summary"] == "Totals."
    assert body["picks"][0]["display_name"] == "Group and Aggregate"
    # A GeniePlan built the old way (no summary) still serializes.
    old = GeniePlan(picks=[], task="t", model_used="m", tokens_prompt=0, tokens_completion=0, notes=[])
    assert _plan_response(old).model_dump()["summary"] == ""


def test_the_answer_to_a_question_is_kept_whole():
    answer = "It tidies the names.\n\n" + "It removes duplicates. " * 20
    assert ps.summary_for(answer, [], CATALOG) == answer.strip()
    assert len(ps.summary_for("x" * 9000, [], CATALOG)) == ps.MAX_ANSWER_CHARS


def test_a_long_summary_ends_with_a_whole_sentence():
    said = ps.clean_summary("Reads the reviews. " * 14 + "Only after you approve are the replies saved to a file, and if you say no it stops.")
    assert said.endswith("reviews.") and len(said) <= ps.MAX_SUMMARY_CHARS
