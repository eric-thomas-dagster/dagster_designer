"""EXPLICIT asks (they name the engine). See natural_cases.py for realistic ones. Asks that should be answered with ONE whole-pipeline component (and a few that should NOT be).

`expect`: the component id that should be among the picks. `forbid`: ids that mean the planner chose wrong.
Run: backend/.venv/bin/python evals/run_pipeline_eval.py
"""

CASES: list[dict] = [
    {"ask": "Clean the raw orders: drop cancelled ones, parse the dates, join customers, then compute revenue per customer per month sorted high to low. Use polars so it's one fast lazy query.", "expect": "polars_pipeline"},
    {"ask": "Take the events parquet, dedupe by event id, keep the last 90 days, add a session id per user and aggregate per user. One polars pipeline please.", "expect": "polars_pipeline"},
    {"ask": "In pandas: load the sales CSV, drop null rows, rename the columns to snake case, pivot revenue by region and add a 7-day rolling average, all as one chain of steps.", "expect": "pandas_pipeline"},
    {"ask": "In Snowflake, join raw orders to customers, dedupe, aggregate daily revenue per region and write it to a table. Keep all the compute in the warehouse as SQL, nothing pulled into Python.", "expect": "warehouse_pipeline"},
    {"ask": "Build a multi-step transformation that runs entirely as SQL in BigQuery: stage, clean, enrich with the products table, then publish a reporting table.", "expect": "warehouse_pipeline"},
    {"ask": "We have about 3 billion clickstream rows. Use Spark to filter out bots, sessionize by user and aggregate daily.", "expect": "pyspark_pipeline"},
    {"ask": "Use Snowpark to build customer features and score them with a model, without moving the data out of Snowflake.", "expect": "snowpark_pipeline"},
    {"ask": "Turn our support docs into a searchable knowledge base: chunk the text, classify each chunk by topic, embed it and store it in a vector store with provenance for citations.", "expect": "context_engineering_pipeline"},
    {"ask": "Answer questions over our knowledge base: retrieve the relevant chunks, rerank them and generate an answer with citations.", "expect": "rag_pipeline"},
    {"ask": "Route each incoming support ticket to a billing or technical specialist agent, have them draft a reply, critique it and then synthesize the final response.", "expect": "agentic_pipeline"},
    {"ask": "Train a churn model on the customer_features table: scale the features, split, grid-search an XGBoost model, evaluate it with SHAP and save the model artifact.", "expect": "ml_pipeline"},
    # Should NOT be a whole pipeline: single step, or simple per-row work.
    {"ask": "Keep only the orders where status is shipped.", "forbid": ["polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "pyspark_pipeline", "snowpark_pipeline", "agentic_pipeline"]},
    {"ask": "Sum revenue by region from the orders table.", "forbid": ["polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "pyspark_pipeline", "snowpark_pipeline", "agentic_pipeline"]},
]
