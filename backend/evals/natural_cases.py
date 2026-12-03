"""Realistic asks: they say what the person wants, never which component or engine, and refer to assets already in the graph.

`assets`: existing assets (DataFrame outputs unless noted). `expect_any`: any of these ids is a correct pick. `forbid`: wrong picks.
A clarifying question is fine when something truly needed is missing; the runner prints it so a person can judge it.
"""

DF = "pd.DataFrame"


def asset(name, cols, kind="dataframe_from_csv", out=DF):
    return {"name": name, "component_type": f"dagster_community_components.{kind}", "io_output_type": out, "columns": cols}


ORDERS = asset("raw_orders", ["order_id", "customer_id", "status", "order_date", "amount", "region"])
CUSTOMERS = asset("customers", ["customer_id", "name", "segment", "signup_date"])
EVENTS = asset("clickstream_events", ["event_id", "user_id", "ts", "page", "user_agent"], "parquet_ingestion")
TICKETS = asset("support_tickets", ["ticket_id", "customer_id", "subject", "body", "created_at"])
ARTICLES = asset("support_articles", ["article_id", "title", "body"])
FEATURES = asset("customer_features", ["customer_id", "tenure", "monthly_spend", "support_tickets", "churned"])
WH_ORDERS = asset("snowflake_orders", ["order_id", "customer_id", "amount", "order_date"], "snowflake_table_ingestion", out="snowflake table")
WH_CUSTOMERS = asset("snowflake_customers", ["customer_id", "region", "segment"], "snowflake_table_ingestion", out="snowflake table")

CHAIN = ["polars_pipeline", "pandas_pipeline"]
SINGLE = ["polars_pipeline", "pandas_pipeline", "warehouse_pipeline", "pyspark_pipeline", "snowpark_pipeline", "agentic_pipeline"]

CASES: list[dict] = [
    {"ask": "Take raw_orders, throw out the cancelled ones, fix the dates, join in the customers and give me revenue per customer segment per month, biggest first.", "assets": [ORDERS, CUSTOMERS], "expect_any": CHAIN},
    {"ask": "Clean up clickstream_events: remove bot traffic, work out sessions per user and then daily active users and average session length.", "assets": [EVENTS], "expect_any": CHAIN + ["pyspark_pipeline"]},
    {"ask": "Build me a daily revenue mart by region from the snowflake orders and customers tables.", "assets": [WH_ORDERS, WH_CUSTOMERS], "expect_any": ["warehouse_pipeline", "snowpark_pipeline"]},
    {"ask": "clickstream_events is about 3 billion rows now and the current approach runs out of memory. I need sessions per user per day.", "assets": [EVENTS], "expect_any": ["pyspark_pipeline"]},
    {"ask": "I want people to be able to ask questions about our support_articles and get answers that cite the article they came from.", "assets": [ARTICLES], "expect_any": ["context_engineering_pipeline", "rag_pipeline"]},
    {"ask": "Which customers are going to churn? I want to know how good the prediction is and which factors drive it.", "assets": [FEATURES], "expect_any": ["ml_pipeline"]},
    {"ask": "When a support ticket comes in I want it triaged by urgency, a draft reply written, and anything about refunds flagged for a person to check.", "assets": [TICKETS], "expect_any": ["agentic_pipeline"]},
    {"ask": "Each ticket should go to the right team, billing or technical, and the team's answer should be reviewed before it goes out.", "assets": [TICKETS], "expect_any": ["agentic_pipeline"]},
    # Simple asks: a dedicated component, not a pipeline.
    {"ask": "Only keep the orders that shipped.", "assets": [ORDERS], "forbid": SINGLE},
    {"ask": "Total revenue by region.", "assets": [ORDERS], "forbid": SINGLE},
    {"ask": "Drop duplicate customers.", "assets": [CUSTOMERS], "forbid": SINGLE},
]
