from app.services import genie_playbooks as gp

COMPS = [{"id": i} for i in ("salesforce_ingestion", "dataframe_to_snowflake", "stripe_ingestion", "unrelated")]


def names(task):
    return [p.name for p in gp.matching_playbooks(task)]


def test_vendor_playbooks_match():
    assert names("sync Salesforce accounts nightly") == ["salesforce-to-warehouse"]
    assert "stripe-to-warehouse" in names("load stripe charges")
    assert "sql-source-to-warehouse" in names("copy postgres into snowflake")
    assert names("do something with kafka") == []


def test_boost_only_returns_components_that_exist():
    pbs = gp.matching_playbooks("salesforce to snowflake")
    got = {c["id"] for c in gp.boosted_components(pbs, COMPS)}
    assert got == {"salesforce_ingestion", "dataframe_to_snowflake"}  # dataframe_to_bigquery etc. absent -> skipped


def test_hints_block():
    assert gp.hints_block([]) == ""
    assert "destination" in gp.hints_block(gp.matching_playbooks("salesforce"))


def test_migration_notes_name_the_skill():
    n = gp.migration_notes("migrate my Airflow DAGs to Dagster")
    assert len(n) == 1 and "migrating-airflow-to-dagster/SKILL.md" in n[0]
    assert gp.migration_notes("run airflow-style sensors in dagster")  # mentions airflow -> still routed
    assert gp.migration_notes("load stripe charges") == []
    assert "streamsets" in gp.migration_notes("port our StreamSets pipelines")[0]


def test_pipeline_playbooks_match_their_asks():
    from app.services.genie_playbooks import matching_playbooks

    def names(ask):
        return {p.name for p in matching_playbooks(ask)}

    assert "pandas-chain" in names("In pandas: load the CSV, drop nulls, pivot by region")
    assert "knowledge-base-build" in names("Turn our docs into a searchable knowledge base: chunk, classify and embed the text")
    assert "ml-training-pipeline" in names("Train a churn model: scale the features, split, grid-search XGBoost and evaluate with SHAP")
    assert "warehouse-pushdown-chain" in names("Run entirely as SQL in BigQuery: stage, clean, enrich")
    assert not names("Keep only the orders where status is shipped.")
