/**
 * The destinations an ingestion can load into, and how each one's credentials are entered.
 *
 * Not every ingestion's schema carries this (file sources such as SFTP and S3 don't), yet all of them load through
 * dlt and accept the same destinations, so the wizard falls back to this when the schema is silent. The structured
 * credential rules are the ones the community components publish (see notion_ingestion/schema.json), kept in sync by
 * hand; a schema that does carry its own rule wins.
 */
import type { DestinationRule } from './ingestionWizardFlow';

export const DESTINATION_LABELS: Record<string, string> = {
  "snowflake": "Snowflake",
  "bigquery": "BigQuery",
  "postgres": "Postgres",
  "redshift": "Redshift",
  "filesystem": "Files in a folder",
  "duckdb": "DuckDB",
  "databricks": "Databricks",
  "athena": "Athena",
  "clickhouse": "ClickHouse",
  "mssql": "SQL Server",
  "motherduck": "MotherDuck"
};

export const DESTINATION_ENUM: string[] = ["snowflake", "bigquery", "postgres", "redshift", "filesystem", "duckdb", "databricks", "athena", "clickhouse", "mssql", "motherduck"];

/** File types offered for "Files in a folder". Parquet also works but needs an extra package, so it is left to the full form. */
export const FILE_TYPES: { value: string; label: string }[] = [
  { value: 'csv', label: 'CSV (opens in Excel)' },
  { value: 'jsonl', label: 'JSON, one record per line' },
];

/** Destinations that need a bucket or path URL, and the one that also needs an Athena results location. */
export const BUCKET_DESTINATIONS = new Set(["filesystem", "databricks", "athena"]);
export const ATHENA_DESTINATIONS = new Set(['athena']);

export const DEFAULT_DESTINATION_RULE: DestinationRule = {
  "trigger_field": "destination",
  "options": {
    "snowflake": {
      "fields": [
        {
          "name": "account",
          "label": "Account",
          "required": true,
          "description": "e.g. xy12345.us-east-1"
        },
        {
          "name": "username",
          "label": "Username",
          "required": true
        },
        {
          "name": "password",
          "label": "Password",
          "required": true,
          "widget": "password"
        },
        {
          "name": "database",
          "label": "Database",
          "required": true
        },
        {
          "name": "warehouse",
          "label": "Warehouse",
          "required": false
        },
        {
          "name": "role",
          "label": "Role",
          "required": false
        }
      ],
      "template": {
        "base": "snowflake://{username}:{password}@{account}/{database}",
        "query_params": {
          "warehouse": "warehouse",
          "role": "role"
        }
      }
    },
    "postgres": {
      "fields": [
        {
          "name": "host",
          "label": "Host",
          "required": true
        },
        {
          "name": "port",
          "label": "Port",
          "required": false,
          "default": "5432"
        },
        {
          "name": "username",
          "label": "Username",
          "required": true
        },
        {
          "name": "password",
          "label": "Password",
          "required": true,
          "widget": "password"
        },
        {
          "name": "database",
          "label": "Database",
          "required": true
        }
      ],
      "template": {
        "base": "postgresql://{username}:{password}@{host}:{port}/{database}"
      }
    },
    "redshift": {
      "fields": [
        {
          "name": "host",
          "label": "Host",
          "required": true
        },
        {
          "name": "port",
          "label": "Port",
          "required": false,
          "default": "5439"
        },
        {
          "name": "username",
          "label": "Username",
          "required": true
        },
        {
          "name": "password",
          "label": "Password",
          "required": true,
          "widget": "password"
        },
        {
          "name": "database",
          "label": "Database",
          "required": true
        }
      ],
      "template": {
        "base": "redshift://{username}:{password}@{host}:{port}/{database}"
      }
    },
    "clickhouse": {
      "fields": [
        {
          "name": "host",
          "label": "Host",
          "required": true
        },
        {
          "name": "port",
          "label": "Port",
          "required": false,
          "default": "9000",
          "description": "Native TCP port (not the HTTP interface port)"
        },
        {
          "name": "username",
          "label": "Username",
          "required": false,
          "default": "default"
        },
        {
          "name": "password",
          "label": "Password",
          "required": true,
          "widget": "password"
        },
        {
          "name": "database",
          "label": "Database",
          "required": true
        },
        {
          "name": "secure",
          "label": "Secure (TLS)",
          "required": false,
          "default": "0",
          "description": "1 for HTTPS/TLS, 0 otherwise"
        }
      ],
      "template": {
        "base": "clickhouse://{username}:{password}@{host}:{port}/{database}",
        "query_params": {
          "secure": "secure"
        }
      }
    },
    "mssql": {
      "fields": [
        {
          "name": "host",
          "label": "Host",
          "required": true
        },
        {
          "name": "port",
          "label": "Port",
          "required": false,
          "default": "1433"
        },
        {
          "name": "username",
          "label": "Username",
          "required": true
        },
        {
          "name": "password",
          "label": "Password",
          "required": true,
          "widget": "password"
        },
        {
          "name": "database",
          "label": "Database",
          "required": true
        },
        {
          "name": "encrypt",
          "label": "Encrypt",
          "required": false,
          "default": "no",
          "description": "'yes' to require SSL (e.g. Azure SQL); 'no' for a local unencrypted instance"
        }
      ],
      "template": {
        "base": "mssql://{username}:{password}@{host}:{port}/{database}",
        "query_params": {
          "encrypt": "encrypt"
        }
      }
    },
    "motherduck": {
      "fields": [
        {
          "name": "database",
          "label": "Database",
          "required": false,
          "description": "Defaults to 'my_db' on MotherDuck's side if left blank"
        },
        {
          "name": "token",
          "label": "Service Token",
          "required": true,
          "widget": "password"
        }
      ],
      "template": {
        "base": "md:{database}",
        "query_params": {
          "token": "motherduck_token"
        }
      }
    },
    "bigquery": {
      "credential_format": "json_blob",
      "description": "Paste the full GCP service-account key JSON (GCP Console -> IAM & Admin -> Service Accounts -> your account -> Keys -> Add Key -> JSON). Used verbatim -- dlt's GcpServiceAccountCredentials parses a raw JSON string directly, so no connection-string assembly happens here.",
      "placeholder": "{\n  \"type\": \"service_account\",\n  \"project_id\": \"...\",\n  \"private_key\": \"...\",\n  \"client_email\": \"...\"\n}"
    }
  },
  "related_env_var_field": "destination_credentials_env_var"
};
