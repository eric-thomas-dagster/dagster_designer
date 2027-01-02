"""Which assets of a deployment bring data in. Nothing there says so, so it is read from what each asset is made with, called and described as."""
TOOLS = {"fivetran", "airbyte", "dlt", "dlthub", "sling", "stitch", "meltano"}
_KINDS = TOOLS | {"stripe", "salesforce", "hubspot", "shopify", "zendesk", "jira", "slack", "servicenow", "workday", "mailchimp", "marketo",
                  "s3", "gcs", "adls", "sftp", "http", "rest"}
# Any part of the key can say so: RAW_DATA/orders, a/staging/b, foo/stg_bar.
_STAGES = ("raw", "source", "src", "seed", "stg", "staging", "ingest", "landing", "bronze")
_SAYS = ("ingest", "raw source", "external source", "raw table")
# What makes something out of data that is there already, whatever it is called.
_MAKES = {"agent", "llm", "ai", "rag", "eval", "html", "vercel", "dbt"}


def _stage(part: str) -> bool:
    return part in _KINDS or part.startswith(_STAGES)


def brings_in(key: str, kinds: list[str], description: str | None, group: str | None, upstream: bool, made_from: bool) -> bool:
    """`upstream`: something comes before it. `made_from`: something this deployment makes itself does."""
    kinds = [k.lower() for k in kinds]
    if TOOLS & set(kinds):
        return True
    # With something made here before it, "slack" or "s3" is where it goes.
    if made_from or _MAKES & set(kinds):
        return False
    return bool(_KINDS & set(kinds)) or any(_stage(p) for p in key.lower().split("/") if p) or any(s in (description or "").lower() for s in _SAYS) or bool(not upstream and group and _stage(group.lower()))
