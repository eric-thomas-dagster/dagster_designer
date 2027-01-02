"""Which assets of a deployment are listed as bringing data in."""
import pytest

from app.services.live_sources import brings_in


@pytest.mark.parametrize("key, kinds, says, group, upstream, made_from, want", [
    ("raw_orders", ["python"], "CSV data from a file", "default", False, False, True),
    ("RAW_DATA/orders", [], None, None, True, False, True),  # Comes from a table outside Dagster.
    ("orders", ["fivetran", "snowflake"], None, None, True, True, True),
    ("gh_stars", ["python", "rest_api"], "Ingest data via dlt", "board", False, False, True),
    ("landing_digest", ["agent", "extract", "llm"], "The texts of the page.", "landing", False, False, False),
    ("landing_page", ["html"], "Web page", "landing", False, False, False),
    ("landing_saved", [], "Puts what was made in cloud storage.", "landing", True, True, False),
    ("news_slack", ["slack"], "Posts the news.", "news", True, True, False),
    ("slack_messages", ["slack", "python"], None, None, False, False, True),
    ("stg_orders", ["dbt", "snowflake"], None, "staging", True, False, False),
    ("revenue", ["python"], None, "marts", False, False, False),
])
def test_only_what_brings_data_in(key, kinds, says, group, upstream, made_from, want):
    assert brings_in(key, kinds, says, group, upstream, made_from) is want
