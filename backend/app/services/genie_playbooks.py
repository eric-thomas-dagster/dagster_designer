"""Playbooks for Genie: canned patterns for common asks, adapted from the DCC Agent on the community-components site.

A matching playbook does two things. Its hint goes into the planner prompt ("weight this heavily"), and the components it
names are guaranteed to be in the catalog the model sees, with their real schemas, instead of depending on the keyword
prefilter. Migration asks (an existing Airflow / ADF / RunMyJobs / StreamSets project) are not a "pick components" job at
all, so they are answered with a pointer to the published migration skill, deterministically and in code.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

SKILLS_BASE = "https://github.com/eric-thomas-dagster/dagster-community-components-cli/blob/main/skills"


@dataclass(frozen=True)
class Playbook:
    name: str
    match: re.Pattern[str]
    hint: str
    boost_ids: tuple[str, ...] = field(default_factory=tuple)


def _rx(p: str) -> re.Pattern[str]:
    return re.compile(p, re.IGNORECASE)


PLAYBOOKS: tuple[Playbook, ...] = (
    Playbook(
        "salesforce-to-warehouse",
        _rx(r"salesforce|sfdc"),
        "Salesforce Ingestion has a `destination` field (dlt destinations: bigquery, snowflake, postgres, filesystem, ...), "
        "so Salesforce -> warehouse can be ONE component, not a source plus a sink. Only use a DataFrame path with a "
        "separate warehouse sink if the user wants validation before the write, and say so in a note.",
        ("salesforce_ingestion", "salesforce_resource", "dataframe_to_bigquery", "dataframe_to_snowflake"),
    ),
    Playbook(
        "github-to-warehouse",
        _rx(r"\bgithub\b"),
        "For GitHub issues, PRs or commits prefer the GitHub ingestion component with `destination` set, which writes "
        "directly. Add a separate validation step only if the user asks for it.",
        ("github_ingestion", "github_resource", "dataframe_to_bigquery", "dataframe_to_snowflake"),
    ),
    Playbook(
        "stripe-to-warehouse",
        _rx(r"\bstripe\b"),
        "Stripe Ingestion supports `destination` for loading straight into a warehouse. Recommend that single-component "
        "shape unless the user wants intermediate validation.",
        ("stripe_ingestion", "dataframe_to_bigquery", "dataframe_to_snowflake"),
    ),
    Playbook(
        "dbt-transformation",
        _rx(r"\bdbt\b"),
        "dbt runs are their own component. If the user mentions freshness or test failures, add a freshness check and an alert.",
    ),
    Playbook(
        "sql-source-to-warehouse",
        _rx(r"(postgres|mysql|mssql|oracle|db2|redshift|snowflake)\s*(to|→|->|into)\s*(bigquery|snowflake|redshift|postgres|databricks)"),
        "Cross-warehouse copies use `database_replication` (row-level, ongoing) or `database_tables_migration` (schema-first, "
        "one-shot). Prefer replication for periodic sync, migration for a one-time lift.",
        ("database_replication", "database_tables_migration"),
    ),
    Playbook(
        "sensor-driven-ingest",
        _rx(r"(when|whenever|on).{0,30}(new|dropped|arrives|lands|uploaded).{0,30}(file|s3|gcs|azure|blob)"),
        "Event-driven file ingestion uses a filesystem or object-store monitor component to trigger a materialization of the "
        "downstream ingest asset.",
        ("filesystem_monitor", "s3_monitor"),
    ),
    Playbook(
        "ml-scoring",
        _rx(r"(score|predict|inference|classifier|model).{0,30}(nightly|daily|hourly|batch)"),
        "For batch ML scoring: pull features with an ingestion component, score with a model asset, and write predictions "
        "back with a DataFrame-to-warehouse sink.",
        ("dataframe_to_bigquery", "dataframe_to_snowflake", "dataframe_to_postgres"),
    ),
)

MIGRATIONS: tuple[tuple[str, str, re.Pattern[str]], ...] = (
    ("migrating-airflow-to-dagster", "Airflow / MWAA / Cloud Composer / Astronomer",
     _rx(r"\bairflow\b|\bmwaa\b|cloud composer|astronomer|\bdags?\b.{0,20}(migrat|port|convert|move)|(migrat|port|convert|move).{0,20}\bdags?\b")),
    ("migrating-adf-to-dagster", "Azure Data Factory / Synapse pipelines / Fabric Data Factory",
     _rx(r"azure data factory|\badf\b.{0,20}(migrat|port|convert|move)|(migrat|port|convert|move).{0,20}\badf\b|synapse pipeline|fabric data factory")),
    ("migrating-runmyjobs-to-dagster", "Redwood RunMyJobs / SAP CPS",
     _rx(r"runmyjobs|run my jobs|redwood (server|cps)|\bsap cps\b")),
    ("migrating-streamsets-to-dagster", "StreamSets Data Collector / Transformer / Control Hub",
     _rx(r"streamsets|stream sets|data collector.{0,30}(migrat|port|convert|move)|(migrat|port|convert|move).{0,30}data collector|control hub")),
)


def matching_playbooks(task: str) -> list[Playbook]:
    return [p for p in PLAYBOOKS if p.match.search(task or "")]


def hints_block(playbooks: list[Playbook]) -> str:
    """Text for the planner prompt, or '' when nothing matched."""
    if not playbooks:
        return ""
    return "Playbook hints (established patterns for this kind of ask; weight them heavily):\n" + "\n".join(f"- {p.hint}" for p in playbooks)


def boosted_components(playbooks: list[Playbook], components: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The playbooks' named components that exist in this catalog (unknown ids are skipped, never invented)."""
    wanted = {i for p in playbooks for i in p.boost_ids}
    return [c for c in components if c.get("id") in wanted]


def migration_notes(task: str) -> list[str]:
    """One note per migration skill the ask matches. A migration is a multi-phase project, not a component list."""
    return [
        f"This looks like a migration from {label}. A published skill walks through it "
        f"(inventory, classify, translate, validate, cut over): {name} -- {SKILLS_BASE}/{name}/SKILL.md. "
        f"Load it together with dagster-expert. The components below are only helpers for the migration."
        for name, label, rx in MIGRATIONS
        if rx.search(task or "")
    ]
