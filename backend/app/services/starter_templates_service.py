"""Outcome-based starter projects: pick "Daily sales summary" (or another outcome) and get a working project in one click.

Every starter is built from community-library components (pandas_pipeline, cron_schedule) and reads its sample data from a
public HTTPS URL, never a path on this computer -- so the project runs here straight away AND deploys to Dagster+ as is.
The sample CSVs live in this repository (samples/starters/) and are served by GitHub; swapping in your own data is a
matter of changing one URL (a Google Sheet published as CSV works too).

The results are the assets themselves (stored by Dagster's IO manager, with a preview of the rows on each materialization).
No CSV side-copies: pandas_pipeline's file sinks don't create their folder, and a path that has to exist on disk is exactly
what doesn't carry over to Dagster+.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

import yaml

# Override for forks, mirrors or testing a branch before its data reaches main.
DATA_BASE_URL = os.environ.get(
    "DESIGNER_STARTER_DATA_BASE",
    "https://raw.githubusercontent.com/eric-thomas-dagster/dagster_designer/main/samples/starters",
).rstrip("/")

# What every starter needs on top of dagster itself. fsspec + aiohttp are how pandas_pipeline reads an https:// source.
# aws-encryption-sdk is what pandas_pipeline lists for encrypted files: left out, it was installed on its own a moment later.
PACKAGES = ["dagster-community-components", "pandas", "duckdb", "fsspec", "aiohttp", "aws-encryption-sdk"]

PANDAS_PIPELINE = "dagster_community_components.PandasPipelineComponent"
CRON_SCHEDULE = "dagster_community_components.CronScheduleComponent"

_SCHEMA_URL = "https://raw.githubusercontent.com/eric-thomas-dagster/dagster-component-templates/main/{path}/schema.json"
_SCHEMA_PATHS = {PANDAS_PIPELINE: "assets/transforms/pandas_pipeline", CRON_SCHEDULE: "schedules/cron_schedule"}


# with_columns `expressions:` (SQL) can only ADD a column: reusing an existing name leaves a duplicate `<name>_1`.
# Overwriting one (rounding a total) goes through `python_expressions:` instead.


def _url(name: str) -> str:
    return f"{DATA_BASE_URL}/{name}"


def _url_source(name: str, file: str, description: str, group: str) -> dict:
    """An asset that reads a CSV from a URL as is."""
    return {
        "asset_name": name,
        "description": description,
        "group_name": group,
        "source": {"kind": "url", "url": _url(file), "format": "csv"},
        "operations": [],
        "include_preview_metadata": True,
        "kinds": ["csv", "pandas"],
    }


def _schedule(name: str, cron: str, asset_keys: list[str], tz: str, description: str) -> dict:
    return {
        "schedule_name": name,
        "cron_expression": cron,
        "asset_keys": asset_keys,
        "execution_timezone": tz,
        "default_status": "STOPPED",
        "description": description,
    }


def _daily_sales(tz: str) -> list[tuple[str, str, dict]]:
    group = "sales"
    return [
        ("sales_orders", PANDAS_PIPELINE, {
            **_url_source("sales_orders", "orders.csv",
                          "Every order, read from a CSV on the web. Point the URL at your own export to use real data.", group),
            "operations": [{"op": "with_columns", "expressions": {"revenue": "round(quantity * unit_price, 2)"}}],
        }),
        ("daily_sales_summary", PANDAS_PIPELINE, {
            "asset_name": "daily_sales_summary",
            "description": "Orders, units sold and revenue for each day, newest first.",
            "group_name": group,
            "steps": [{
                "id": "summary",
                "source": {"kind": "upstream", "upstream_asset_key": "sales_orders"},
                "operations": [
                    {"op": "group_by", "group_by": ["order_date"], "aggregations": {
                        "orders": {"col": "order_id", "agg": "count"},
                        "units": {"col": "quantity", "agg": "sum"},
                        "revenue": {"col": "revenue", "agg": "sum"},
                    }},
                    {"op": "with_columns", "python_expressions": {"revenue": "df['revenue'].round(2)"}},
                    {"op": "sort", "by": ["order_date"], "descending": True},
                ],
            }],
            "include_preview_metadata": True,
            "kinds": ["pandas"],
        }),
        ("daily_sales_refresh", CRON_SCHEDULE, _schedule(
            "daily_sales_refresh", "0 7 * * *", ["sales_orders", "daily_sales_summary"], tz,
            "Refreshes the daily sales summary every morning at 7:00. Turn it on when you're ready.",
        )),
    ]


def _clean_spreadsheet(tz: str) -> list[tuple[str, str, dict]]:
    group = "contacts"
    return [
        ("contacts_raw", PANDAS_PIPELINE, _url_source("contacts_raw", "messy_contacts.csv",
            "A contact list exactly as exported: stray spaces, mixed capitals, duplicates and blank rows.", group)),
        ("contacts_clean", PANDAS_PIPELINE, {
            "asset_name": "contacts_clean",
            "description": "The same list with tidy column names, trimmed and consistently capitalized text, and no "
                           "duplicates or rows without an email address.",
            "group_name": group,
            "steps": [{
                "id": "clean",
                "source": {"kind": "upstream", "upstream_asset_key": "contacts_raw"},
                "operations": [
                    {"op": "rename", "mapping": {"Full Name": "name", "E-mail": "email", "Phone": "phone",
                                                 "City": "city", "Signed Up": "signed_up"}},
                    {"op": "with_columns", "python_expressions": {
                        "name": "df['name'].str.strip().str.title()",
                        "email": "df['email'].str.strip().str.lower()",
                        "city": "df['city'].str.strip().str.title()",
                    }},
                    {"op": "drop_nulls", "subset": ["email"]},
                    {"op": "unique", "subset": ["email"], "keep": "first"},
                    {"op": "sort", "by": ["name"]},
                ],
            }],
            "include_preview_metadata": True,
            "kinds": ["pandas"],
        }),
    ]


def _weekly_report(tz: str) -> list[tuple[str, str, dict]]:
    group = "weekly_report"
    return [
        ("report_data", PANDAS_PIPELINE, _url_source("report_data", "orders.csv",
            "The data behind the report. To use a Google Sheet: File > Share > Publish to web, choose CSV, and paste "
            "that link in place of this URL.", group)),
        ("weekly_report", PANDAS_PIPELINE, {
            "asset_name": "weekly_report",
            "description": "Orders and revenue for each week (weeks start on Monday), newest first.",
            "group_name": group,
            "steps": [{
                "id": "weekly",
                "source": {"kind": "upstream", "upstream_asset_key": "report_data"},
                "operations": [
                    {"op": "with_columns", "expressions": {
                        "week_starting": "strftime(date_trunc('week', CAST(order_date AS DATE)), '%Y-%m-%d')",
                        "revenue": "quantity * unit_price",
                    }},
                    {"op": "group_by", "group_by": ["week_starting"], "aggregations": {
                        "orders": {"col": "order_id", "agg": "count"},
                        "revenue": {"col": "revenue", "agg": "sum"},
                    }},
                    {"op": "with_columns", "python_expressions": {"revenue": "df['revenue'].round(2)"}},
                    {"op": "sort", "by": ["week_starting"], "descending": True},
                ],
            }],
            "include_preview_metadata": True,
            "kinds": ["pandas"],
        }),
        ("weekly_report_schedule", CRON_SCHEDULE, _schedule(
            "weekly_report_schedule", "0 8 * * 1", ["report_data", "weekly_report"], tz,
            "Rebuilds the weekly report every Monday at 8:00. Turn it on when you're ready.",
        )),
    ]


def _combine_files(tz: str) -> list[tuple[str, str, dict]]:
    group = "combined"
    return [
        ("customers", PANDAS_PIPELINE, _url_source("customers", "customers.csv", "The first file: one row per customer.", group)),
        ("orders", PANDAS_PIPELINE, _url_source("orders", "orders.csv", "The second file: one row per order, with the customer's id.", group)),
        ("orders_with_customers", PANDAS_PIPELINE, {
            "asset_name": "orders_with_customers",
            "description": "Each order next to the customer who placed it, matched on customer_id.",
            "group_name": group,
            "steps": [
                {"id": "orders", "source": {"kind": "upstream", "upstream_asset_key": "orders"}, "operations": []},
                {"id": "customers", "source": {"kind": "upstream", "upstream_asset_key": "customers"}, "operations": []},
                {"id": "combined", "source": {"kind": "ref", "ref": "orders"}, "operations": [
                    {"op": "join", "right": {"ref": "customers"}, "how": "left", "on_columns": ["customer_id"]},
                    {"op": "with_columns", "expressions": {"revenue": "round(quantity * unit_price, 2)"}},
                ]},
            ],
            "primary_step": "combined",
            "include_preview_metadata": True,
            "kinds": ["pandas"],
        }),
    ]


STARTERS: dict[str, dict[str, Any]] = {
    "daily_sales_summary": {
        "title": "Daily sales summary",
        "description": "Orders, units and revenue per day, refreshed every morning.",
        "project_name": "Daily Sales Summary",
        "build": _daily_sales,
    },
    "clean_spreadsheet": {
        "title": "Clean up a spreadsheet",
        "description": "Trim spaces, fix capitals, remove duplicates and blank rows.",
        "project_name": "Clean Up A Spreadsheet",
        "build": _clean_spreadsheet,
    },
    "weekly_report": {
        "title": "Weekly report from a Google Sheet or URL",
        "description": "Totals for each week from any CSV link, rebuilt every Monday.",
        "project_name": "Weekly Report",
        "build": _weekly_report,
    },
    "combine_files": {
        "title": "Combine two files",
        "description": "Match orders to customers and get one combined table.",
        "project_name": "Combine Two Files",
        "build": _combine_files,
    },
}


def list_starters() -> list[dict[str, str]]:
    return [{"id": k, "title": v["title"], "description": v["description"]} for k, v in STARTERS.items()]


def safe_timezone(tz: str | None) -> str:
    """The browser's IANA time zone if it is a real one, else UTC (a bad value would stop the project loading)."""
    if not tz:
        return "UTC"
    try:
        from zoneinfo import ZoneInfo
        ZoneInfo(tz)
        return tz
    except Exception:
        return "UTC"


def render_defs_yaml(component_type: str, attributes: dict) -> str:
    attributes = {k: v for k, v in attributes.items() if not k.startswith("_")}
    header = ""
    if component_type in _SCHEMA_PATHS:
        header = f"# yaml-language-server: $schema={_SCHEMA_URL.format(path=_SCHEMA_PATHS[component_type])}\n"
    body = yaml.safe_dump({"type": component_type, "attributes": attributes}, sort_keys=False, allow_unicode=True, width=120)
    return header + body


def add_starter_files(defs_dir: Path, starter_id: str, timezone: str | None) -> list[Path]:
    """Writes one ``<defs_dir>/<name>/defs.yaml`` per component of the starter and returns the folders."""
    starter = STARTERS[starter_id]
    tz = safe_timezone(timezone)
    written = []
    for folder, component_type, attributes in starter["build"](tz):
        target = defs_dir / folder
        target.mkdir(parents=True, exist_ok=True)
        (target / "defs.yaml").write_text(render_defs_yaml(component_type, attributes), encoding="utf-8")
        written.append(target)
    return written


def add_packages(pyproject: Path, packages: list[str] = PACKAGES) -> list[str]:
    """Adds `packages` to the [project] dependencies of a freshly scaffolded pyproject.toml (the background `uv sync`
    then installs them with everything else). Text edit on purpose: re-dumping with `toml` reorders [tool.dg] into a
    shape dg refuses to parse. Returns the packages added."""
    text = pyproject.read_text(encoding="utf-8")
    m = re.search(r"(?ms)^\[project\].*?^dependencies\s*=\s*\[(.*?)\]", text)
    if not m:
        return []
    existing = {re.split(r"[<>=!~\[; ]", d.strip().strip("\"'"), maxsplit=1)[0].lower().replace("_", "-")
                for d in m.group(1).split(",") if d.strip()}
    added = [p for p in packages if p.lower() not in existing]
    if not added:
        return []
    body = m.group(1).rstrip()
    if body and not body.endswith(","):
        body += ","
    body += "".join(f'\n    "{p}",' for p in added) + "\n"
    pyproject.write_text(text[: m.start(1)] + body + text[m.end(1):], encoding="utf-8")
    return added


def steps_preview(components: list) -> tuple[list, list]:
    """The canvas for a starter whose packages aren't installed yet, from its settings alone: a box per step, and a line
    for each `upstream_asset_key` in them."""
    from ..models.graph import GraphEdge, GraphNode

    def upstreams(value) -> list[str]:
        if isinstance(value, dict):
            own = [value["upstream_asset_key"]] if isinstance(value.get("upstream_asset_key"), str) else []
            return own + [u for v in value.values() for u in upstreams(v)]
        if isinstance(value, list):
            return [u for v in value for u in upstreams(v)]
        return []

    steps = {c.attributes["asset_name"]: c for c in components if c.attributes.get("asset_name")}
    deps = {name: [u for u in dict.fromkeys(upstreams(c.attributes)) if u in steps] for name, c in steps.items()}
    column: dict[str, int] = {}
    for _ in steps:  # enough passes for the longest chain
        for name in steps:
            column[name] = max((column.get(u, 0) + 1 for u in deps[name]), default=0)
    row: dict[int, int] = {}
    nodes, edges = [], []
    for name, c in steps.items():
        x = column[name]
        y = row[x] = row.get(x, -1) + 1
        nodes.append(GraphNode(
            id=name, type="asset", node_kind="asset", source_component=c.id,
            position={"x": 100 + 450 * x, "y": 100 + 180 * y},
            data={
                "label": name, "asset_key": name, "name": name, "description": c.attributes.get("description") or "",
                "group_name": c.attributes.get("group_name") or "default", "kinds": c.attributes.get("kinds") or [],
                "owners": [], "tags": [], "checks": [], "jobs": [], "schedules": [], "sensors": [], "deps": deps[name],
                "component_type": c.component_type, "component_id": c.id, "component_attributes": c.attributes,
            },
        ))
        edges += [GraphEdge(id=f"{u}_to_{name}", source=u, target=name) for u in deps[name]]
    return nodes, edges
