"""Eval set for the scout: realistic asks, and per STAGE the component ids that would be a correct pick.

A stage counts as found when ANY of its ids is among the components the planner is shown. Add a case whenever Genie
misses something in real use. Run: backend/.venv/bin/python evals/run_scout_eval.py
"""

CASES: list[dict] = [
    {"ask": "Pull Salesforce accounts and load them into Snowflake", "stages": [["salesforce_ingestion"], ["dataframe_to_snowflake", "dataframe_to_snowflake_bulk"]]},
    {"ask": "Read scanned invoices from S3, extract the fields and write them to Postgres", "stages": [["file_ingestion", "file_lister", "s3_ingestion"], ["invoice_extractor", "document_text_extractor", "pdf_text_extractor"], ["dataframe_to_table"]]},
    {"ask": "Mask personal data like emails and phone numbers in the customers table", "stages": [["data_masking", "pii_redactor", "pii_detector"]]},
    {"ask": "Pivot monthly sales from long to wide format", "stages": [["pivot", "cross_tab"]]},
    {"ask": "Geocode customer addresses", "stages": [["geocoder"]]},
    {"ask": "Score customer reviews for sentiment and write a daily CSV", "stages": [["sentiment_analyzer"], ["dataframe_to_csv"]]},
    {"ask": "Parse XML files from an SFTP server and save as parquet in S3", "stages": [["sftp_ingestion", "sftp_to_database_asset", "file_ingestion"], ["xml_parser"], ["dataframe_to_s3", "dataframe_to_parquet"]]},
    {"ask": "Forecast next quarter's revenue with a time series model", "stages": [["ts_forecast", "arima_forecast", "ts_covariate_forecast"]]},
    {"ask": "Find and merge duplicate customer records", "stages": [["fuzzy_match", "warehouse_dedup"]]},
    {"ask": "Consume a Kafka topic and write the messages to a database", "stages": [["kafka_to_database_asset"]]},
    {"ask": "Sync HubSpot contacts into our warehouse", "stages": [["hubspot_ingestion"]]},
    {"ask": "Send a Slack message with yesterday's order totals", "stages": [["slack_message_send"]]},
    {"ask": "Flag outliers in daily transaction volume", "stages": [["anomaly_detection"]]},
    {"ask": "Validate rows against a JSON schema and drop the bad ones", "stages": [["schema_validator"]]},
    {"ask": "Ingest Stripe charges and customers", "stages": [["stripe_ingestion"]]},
    {"ask": "Classify support tickets by urgency and route them", "stages": [["ticket_classifier"]]},
]
