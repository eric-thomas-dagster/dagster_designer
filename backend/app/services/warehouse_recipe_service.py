"""Where a warehouse-backed upstream asset lives, for recipes saved as `warehouse_pipeline` components.

The Transform editor saves a recipe on a warehouse upstream (a dbt model, a SqlTransformer / SqlJoin output, another
warehouse_pipeline) as a `warehouse_pipeline` from Eric's component library: SQL ops compiled to one CTE chain and run
as one CTAS inside the warehouse. That component reads a *table* (not an asset) and connects through a SQLAlchemy URL
held in an environment variable (`database_url_env_var`), so saving one needs three things the editor doesn't have:

  * the upstream's table identifier (`main.stg_orders`, `analytics.top_customers`, ...),
  * the SQL dialect (`duckdb`, `postgres`, `snowflake`, ...), which also decides how the editor writes its SQL,
  * an env var holding the URL. Upstreams that already name one (`connection_url_env_var`, `database_url_env_var`)
    pass it on; a URL Designer derives (a dbt profile, a literal `connection_url`) is written to the project's `.env`
    under WAREHOUSE_DATABASE_URL, so the defs.yaml never holds credentials.

resolve_warehouse_target() answers all three, or says why it can't. A warehouse upstream it can't map (a Dagster
resource, an unknown dbt adapter) keeps the old path: the editor saves a SqlTransformerComponent, as before.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

import yaml

DEFAULT_ENV_VAR = "WAREHOUSE_DATABASE_URL"

# dbt adapter type -> warehouse_pipeline dialect.
_DBT_ADAPTER_DIALECT = {
    "duckdb": "duckdb", "postgres": "postgres", "snowflake": "snowflake", "bigquery": "bigquery",
    "redshift": "redshift", "databricks": "databricks", "sqlserver": "mssql", "mysql": "mysql",
}

# SQLAlchemy URL scheme (before any `+driver`) -> dialect.
_SCHEME_DIALECT = {
    "duckdb": "duckdb", "postgres": "postgres", "postgresql": "postgres", "snowflake": "snowflake",
    "bigquery": "bigquery", "redshift": "redshift", "databricks": "databricks", "mssql": "mssql", "mysql": "mysql",
}

# SQLAlchemy driver package per dialect, installed into the project if missing (warehouse_pipeline itself only
# requires sqlalchemy). Best effort: a project whose upstream already runs usually has the driver.
DRIVER_PACKAGES = {
    "duckdb": ["duckdb-engine"],
    "postgres": ["psycopg2-binary"],
    "snowflake": ["snowflake-sqlalchemy"],
    "bigquery": ["sqlalchemy-bigquery"],
    "redshift": ["sqlalchemy-redshift", "redshift-connector"],
    "databricks": ["databricks-sqlalchemy"],
    "mssql": ["pyodbc"],
    "mysql": ["pymysql"],
}

_DBT_PREFIXES = {"models", "seeds", "snapshots", "analyses"}


def component_class(component_type: str | None) -> str:
    return str(component_type or "").rsplit(".", 1)[-1]


def dialect_of_connection(component_type: str | None) -> str | None:
    """The SQL a connection component speaks, when its name says so. One set up with an address of any kind doesn't."""
    name = component_class(component_type).lower()
    return next((d for start, d in (("duckdb", "duckdb"), ("motherduck", "duckdb"), ("postgres", "postgres"), ("timescale", "postgres"), ("snowflake", "snowflake"),
                                    ("bigquery", "bigquery"), ("redshift", "redshift"), ("databrickssql", "databricks"), ("mssql", "mssql"),
                                    ("sqlserver", "mssql"), ("mysql", "mysql")) if name.startswith(start)), None)


def dialect_from_url(url: str | None) -> str | None:
    if not url or "://" not in url:
        return None
    scheme = url.split("://", 1)[0].split("+", 1)[0].lower()
    return _SCHEME_DIALECT.get(scheme)


# ---------------------------------------------------------------------------
# .env
# ---------------------------------------------------------------------------

def parse_env(text: str) -> dict[str, str]:
    """The variables in `.env` text, read the way Dagster itself reads the file."""
    from io import StringIO
    from dotenv import dotenv_values
    return {k: v or "" for k, v in dotenv_values(stream=StringIO(text), interpolate=False).items()}


def env_value(value: str) -> str:
    """How to write a value in `.env` so it reads back the same."""
    if not re.search(r"[\s#$&|;'\"\\]", value):
        return value
    if re.search(r"[\n\r]", value):
        value = value.replace("\r\n", "\n").replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
        return f'"{value}"'
    value = value.replace("\\", "\\\\").replace("'", "\\'")
    return f"'{value}'"


def read_env_file(project_dir: Path) -> dict[str, str]:
    env_path = project_dir / ".env"
    # Notepad puts an invisible mark at the start, which would become part of the first name.
    return parse_env(env_path.read_text(encoding="utf-8-sig", errors="replace")) if env_path.exists() else {}


def write_env_file(project_dir: Path, variables: dict[str, str]) -> None:
    """Makes `.env` hold exactly these. What is written around them stays: comments, empty lines, and the order."""
    from io import StringIO
    from dotenv.parser import parse_stream
    env_path = project_dir / ".env"
    text = env_path.read_text(encoding="utf-8-sig", errors="replace") if env_path.exists() else ""
    # Of a name that is there twice, the last one counts.
    found = list(parse_stream(StringIO(text)))
    last = {b.key: i for i, b in enumerate(found) if b.key}
    left, out = dict(variables), []
    for i, b in enumerate(found):
        line = b.original.string
        if b.key is None:
            out.append(line)
        elif last[b.key] == i and b.key in left:
            value = left.pop(b.key)
            out.append(line if (b.value or "") == value else f"{line[:len(line) - len(line.lstrip())]}{b.key}={env_value(value)}\n")
        else:
            out.append(line[:len(line) - len(line.lstrip())])  # the empty lines above it belong to the file
    new = "".join(out)
    if new and not new.endswith("\n"):
        new += "\n"
    env_path.write_text(new + "".join(f"{k}={env_value(v)}\n" for k, v in left.items()), encoding="utf-8")


def ensure_env_var(project_dir: Path, url: str, preferred: str = DEFAULT_ENV_VAR) -> str:
    """The name of a `.env` variable holding `url`: an existing one with that value, else `preferred` (or
    `preferred_2`, ... when that name is taken by another value), appended to `.env`."""
    current = read_env_file(project_dir)
    for k, v in current.items():
        if v == url:
            return k
    name, i = preferred, 2
    while name in current or os.environ.get(name) not in (None, url):
        name = f"{preferred}_{i}"
        i += 1
    env_path = project_dir / ".env"
    existing = env_path.read_text(encoding="utf-8") if env_path.exists() else ""
    sep = "" if not existing or existing.endswith("\n") else "\n"
    env_path.write_text(f"{existing}{sep}{name}={env_value(url)}\n", encoding="utf-8")
    return name


# ---------------------------------------------------------------------------
# dbt profile -> URL
# ---------------------------------------------------------------------------

def _find_profiles_yml(project_dir: Path) -> Path | None:
    from ..core.project_files import SKIP_DIRS, find_files

    found = find_files(project_dir, "profiles.yml", SKIP_DIRS | {".dbt", "target", "dbt_packages"})
    return min(found, key=lambda q: len(q.parts), default=None)


def dbt_profile_target(project_dir: Path) -> dict[str, Any] | None:
    """{dialect, url, schema} for the first dbt profile's active target in the project, or {reason} when there is a
    profile this can't turn into a URL. None without a profile."""
    profiles = _find_profiles_yml(project_dir)
    if profiles is None:
        return None
    try:
        parsed = yaml.safe_load(profiles.read_text(encoding="utf-8")) or {}
    except Exception as e:  # noqa: BLE001
        return {"reason": f"Couldn't read {profiles.name}: {e}"}
    for _name, profile in parsed.items():
        if not isinstance(profile, dict) or "outputs" not in profile:
            continue
        outputs = profile.get("outputs") or {}
        out = outputs.get(profile.get("target", "dev")) or (next(iter(outputs.values()), None) if outputs else None)
        if not isinstance(out, dict):
            continue
        adapter = str(out.get("type") or "").lower()
        dialect = _DBT_ADAPTER_DIALECT.get(adapter)
        if any("{{" in str(v) for v in out.values()):
            return {"dialect": dialect, "reason": "The dbt profile reads its connection from Jinja (env_var(...)), "
                                                  "which Designer can't turn into a connection URL."}
        schema = out.get("schema") or ("main" if adapter == "duckdb" else None)
        if adapter == "duckdb":
            path = str(out.get("path") or ":memory:")
            if path == ":memory:":
                return {"dialect": dialect, "reason": "The dbt profile uses an in-memory DuckDB, which nothing else can read."}
            p = Path(path)
            if not p.is_absolute():
                # dbt-duckdb resolves the path against the directory dbt runs from; Designer runs it from the dbt
                # project (next to profiles.yml) or the project root. Prefer whichever file exists.
                candidates = [(profiles.parent / p).resolve(), (project_dir / p).resolve()]
                p = next((c for c in candidates if c.exists()), candidates[0])
            return {"dialect": dialect, "url": f"duckdb:///{p.as_posix()}", "schema": schema}
        if adapter == "postgres":
            db = out.get("dbname", out.get("database", ""))
            url = (f"postgresql+psycopg2://{out.get('user', '')}:{out.get('password', '')}@{out.get('host', 'localhost')}"
                   f":{out.get('port', 5432)}/{db}")
            return {"dialect": dialect, "url": url, "schema": schema}
        if adapter == "snowflake":
            url = (f"snowflake://{out.get('user', '')}:{out.get('password', '')}@{out.get('account', '')}/"
                   f"{out.get('database', '')}/{out.get('schema', '')}?warehouse={out.get('warehouse', '')}")
            if out.get("role"):
                url += f"&role={out['role']}"
            return {"dialect": dialect, "url": url, "schema": schema}
        return {"dialect": dialect, "reason": f"Designer can't build a connection URL from a dbt '{adapter}' profile yet."}
    return None


# ---------------------------------------------------------------------------
# upstream -> target
# ---------------------------------------------------------------------------

def _defs_yaml_for_asset(src_dir: Path, asset_key: str) -> tuple[Path, dict] | None:
    defs_root = src_dir / "defs"
    if not defs_root.exists():
        return None
    leaf = asset_key.rsplit("/", 1)[-1]
    candidates = [defs_root / asset_key / "defs.yaml", defs_root / leaf / "defs.yaml"]
    candidates += [p for p in defs_root.glob("*/defs.yaml") if p not in candidates]
    for path in candidates:
        if not path.exists():
            continue
        try:
            parsed = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        except Exception:  # noqa: BLE001
            continue
        attrs = parsed.get("attributes") if isinstance(parsed, dict) else None
        if not isinstance(attrs, dict):
            continue
        if path.parent.name in (asset_key, leaf) or attrs.get("asset_name") in (asset_key, leaf):
            return path, parsed
        for sink in attrs.get("sinks") or []:  # multi-sink warehouse_pipeline
            if isinstance(sink, dict) and sink.get("asset_name") in (asset_key, leaf):
                return path, parsed
    return None


def _warehouse_pipeline_target(attrs: dict, asset_key: str, project_dir: Path) -> dict:
    leaf = asset_key.rsplit("/", 1)[-1]
    table = attrs.get("output_table")
    for sink in attrs.get("sinks") or []:
        if isinstance(sink, dict) and (sink.get("asset_name") in (asset_key, leaf) or len(attrs.get("sinks")) == 1):
            table = sink.get("table")
            break
    out: dict = {"warehouse": True, "table": table, "dialect": str(attrs.get("dialect") or "").lower() or None,
                 "source_kind": "warehouse_pipeline"}
    if attrs.get("database_url_env_var"):
        out["database_url_env_var"] = attrs["database_url_env_var"]
    elif attrs.get("database_url"):
        out["database_url"] = attrs["database_url"]
    else:
        out["reason"] = "The upstream warehouse_pipeline names no connection."
    if not table:
        out["reason"] = "Couldn't tell which table the upstream warehouse_pipeline writes."
    return out


def resolve_warehouse_target(project_dir: Path, src_dir: Path, asset_key: str,
                             components: list | None = None) -> dict:
    """{warehouse: bool, table, dialect, database_url_env_var | url | database_url, schema, reason}.

    `warehouse` False: the upstream produces a DataFrame (the polars_pipeline path applies). `warehouse` True with a
    `reason`: it lives in a warehouse but can't be mapped to warehouse_pipeline fields, so the caller keeps the
    SqlTransformer path. `url` (no env var yet) is what save_target_connection() writes to `.env`."""
    # 1. dbt models: the table is <profile schema>.<model>, the connection is the dbt profile's.
    if "/" in asset_key and asset_key.split("/", 1)[0] in _DBT_PREFIXES:
        prof = dbt_profile_target(project_dir)
        if prof is None:
            return {"warehouse": True, "reason": "No dbt profiles.yml found in the project to connect with."}
        out = {"warehouse": True, "source_kind": "dbt", **prof}
        out["table"] = f"{prof.get('schema') or 'main'}.{asset_key.rsplit('/', 1)[-1]}"
        return out

    found = _defs_yaml_for_asset(src_dir, asset_key)
    parsed = found[1] if found else None
    if parsed is None:
        # Not a defs.yaml component; fall back to the project's own copy (execution_mode etc.).
        for c in components or []:
            attrs = getattr(c, "attributes", None) or {}
            if attrs.get("asset_name") == asset_key:
                parsed = {"type": getattr(c, "component_type", None), "attributes": attrs}
                break
    if parsed is None:
        return {"warehouse": False}
    cls = component_class(parsed.get("type"))
    attrs = parsed.get("attributes") or {}

    # 2. Another warehouse_pipeline: same table, dialect and connection. One that hands a DataFrame downstream
    #    (return_dataframe) is still a table; reading the table keeps the work in the warehouse.
    if cls == "WarehousePipelineComponent":
        return _warehouse_pipeline_target(attrs, asset_key, project_dir)

    # 3. Designer's SqlTransformer / SqlJoin: <output_schema>.<asset_name>, connected however it is.
    if cls in ("SqlTransformerComponent", "SqlJoinComponent"):
        table = f"{attrs.get('output_schema') or 'main'}.{attrs.get('asset_name') or asset_key.rsplit('/', 1)[-1]}"
        if attrs.get("resource_key"):
            return {"warehouse": True, "table": table, "reason": (
                f"The upstream connects through the Dagster resource '{attrs['resource_key']}', which warehouse_pipeline "
                "can't use (it needs a connection URL).")}
        if attrs.get("connection_url_env_var"):
            env_name = attrs["connection_url_env_var"]
            url = read_env_file(project_dir).get(env_name) or os.environ.get(env_name)
            dialect = dialect_from_url(url)
            out = {"warehouse": True, "table": table, "database_url_env_var": env_name, "dialect": dialect}
            if not dialect:
                out["reason"] = f"Couldn't tell the SQL dialect: {env_name} isn't set in the project's .env."
            return out
        if attrs.get("connection_url"):
            url = attrs["connection_url"]
            out = {"warehouse": True, "table": table, "url": url, "dialect": dialect_from_url(url)}
            if not out["dialect"]:
                out["reason"] = "Couldn't tell the SQL dialect from the upstream's connection URL."
            return out
        prof = dbt_profile_target(project_dir)
        if prof is None:
            return {"warehouse": True, "table": table, "reason": "The upstream names no connection and there's no dbt profile."}
        return {"warehouse": True, "source_kind": "sql_transformer", **prof, "table": table}

    # 4. A component computing in the warehouse with no DataFrame (execution_mode: sql): no table we can name.
    if attrs.get("execution_mode") == "sql":
        return {"warehouse": True, "reason": "The upstream runs in the warehouse but doesn't say which table it writes."}
    return {"warehouse": False}


def save_target_connection(project_dir: Path, target: dict) -> dict:
    """The connection attributes for a new warehouse_pipeline: `database_url_env_var` (writing a derived URL to
    `.env` first), or the upstream's own literal `database_url` when that's all it has."""
    if target.get("database_url_env_var"):
        return {"database_url_env_var": target["database_url_env_var"]}
    if target.get("url"):
        return {"database_url_env_var": ensure_env_var(project_dir, target["url"])}
    if target.get("database_url"):
        return {"database_url": target["database_url"]}
    raise ValueError("No connection to save.")


def connection_url(project_dir: Path, attrs: dict) -> str | None:
    """The URL a warehouse_pipeline's attributes point at, reading `.env` the way `dg` does."""
    if attrs.get("database_url"):
        return str(attrs["database_url"])
    name = attrs.get("database_url_env_var")
    if not name:
        return None
    return read_env_file(project_dir).get(name) or os.environ.get(name)


def output_table_for(upstream_table: str, asset_name: str) -> str:
    """The new asset's table: next to its upstream (same schema / database prefix)."""
    parts = upstream_table.split(".")
    return ".".join([*parts[:-1], asset_name]) if len(parts) > 1 else asset_name
