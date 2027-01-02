"""Thin GraphQL client for Dagster+ deployments.

Every Dagster+ org has a GraphQL endpoint at either:
  • `https://<org>.dagster.cloud/graphql` (top-level; multi-deployment orgs)
  • `https://<org>.dagster.cloud/<deployment>/graphql` (per-deployment)

Authenticated with a user token via the `Dagster-Cloud-Api-Token`
header. This module gives us a single place to build the URL, attach
the header, and issue queries -- all of the read-only surfaces
(assets, checks, runs, lineage) call into it.

Questions about the whole deployment take Dagster+ 3 to 10 seconds, and
several pages ask the same ones. Those that only say what is deployed
(_DEPLOYED) are asked once a minute at most; see `query`.
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from typing import Any

import httpx


class DagsterPlusError(RuntimeError):
    """Raised when a GraphQL call fails (auth, network, or GraphQL errors).
    Preserved separately from generic RuntimeError so callers can
    surface a helpful "check your token / connection" message."""


def _region_host_suffix(region: str | None) -> str:
    """Dagster+ hosts every org, the MCP server, and agents under
    `dagster.cloud` for the US region and `eu.dagster.cloud` for the EU
    region (e.g. `mcp.agent.dagster.cloud` vs `mcp.agent.eu.dagster.cloud`,
    `<org>.dagster.cloud` vs `<org>.eu.dagster.cloud`) -- always the same
    "insert `eu.` right before `dagster.cloud`" pattern. `dg plus login
    --region eu` is the CLI's equivalent explicit switch; we mirror that
    same two-value concept rather than trying to infer region from the
    org name."""
    return "eu.dagster.cloud" if (region or "us").strip().lower() == "eu" else "dagster.cloud"


def _graphql_url(org: str, deployment: str, region: str | None = None) -> str:
    """Build the org's GraphQL endpoint. Trims accidental whitespace +
    protocol so users can paste the URL or the bare org. When the
    deployment is empty (or 'none'), we hit the top-level org
    endpoint -- some orgs (esp. Hybrid setups) expose GraphQL there
    rather than at the per-deployment path."""
    o = (org or "").strip().replace("https://", "").replace("http://", "").split("/", 1)[0]
    d = (deployment or "").strip()
    # Users sometimes paste the full host -- strip common suffixes
    # (including the EU variant) so re-adding the right one below is
    # never doubled up.
    for suffix in (".eu.dagster.cloud", ".dagster.cloud", ".dagster.plus"):
        if o.endswith(suffix):
            o = o.rsplit(suffix, 1)[0]
    host_suffix = _region_host_suffix(region)
    if not d or d.lower() in ("none", "-"):
        return f"https://{o}.{host_suffix}/graphql"
    return f"https://{o}.{host_suffix}/{d}/graphql"


# These only say what is deployed, which changes when somebody deploys. Nothing about runs, or whether a schedule is on.
_DEPLOYED = {"DagsterPlusAssetsThere", "DagsterPlusConnections", "DesignerAssetNodes", "DesignerPrimitives", "JobNames", "CodeLocations"}
_KEPT_FOR = 60.0
_kept: dict[tuple, tuple[float, str]] = {}  # the answer as text, so that whoever gets it can change theirs
_asking: dict[tuple, asyncio.Task] = {}


def forget(org: str | None, deployment: str | None) -> None:
    """Ask again what is deployed there: the person wants to see it as it is now, or Designer changed something."""
    for key in [k for k in _kept if k[:2] == (org or "", deployment or "")]:
        del _kept[key]
    for key in [k for k in _asking if k[:2] == (org or "", deployment or "")]:
        del _asking[key]


async def query(
    org: str,
    deployment: str,
    token: str,
    gql: str,
    variables: dict | None = None,
    timeout: float = 30.0,
    region: str | None = None,
) -> dict[str, Any]:
    """Run a GraphQL query against the deployment. Returns the top-level
    `data` object or raises DagsterPlusError with a helpful message.
    What is deployed (_DEPLOYED) is kept for a minute, and asked once when several pages want it at the same time."""
    name = re.match(r"\s*query\s+(\w+)", gql)
    if not name or name[1] not in _DEPLOYED:
        try:
            return await _query(org, deployment, token, gql, variables, timeout, region)
        finally:
            if _changes(gql):
                forget(org, deployment)
    key = (org or "", deployment or "", region, token, gql, json.dumps(variables or {}, sort_keys=True))
    at, text = _kept.get(key, (0.0, ""))
    if text and time.monotonic() - at < _KEPT_FOR:
        return json.loads(text)
    asking = _asking.get(key)
    if asking is None or asking.done() or asking.get_loop() is not asyncio.get_running_loop():
        async def ask() -> str:
            said = json.dumps(await _query(org, deployment, token, gql, variables, max(timeout, 60.0), region))
            if _asking.get(key) is asyncio.current_task():  # Not when something changed while it was asked.
                for old in [k for k, (then, _) in _kept.items() if time.monotonic() - then > _KEPT_FOR]:
                    del _kept[old]
                _kept[key] = (time.monotonic(), said)
            return said

        asking = _asking[key] = asyncio.create_task(ask())
        asking.add_done_callback(lambda t: (t.cancelled() or t.exception(), _asking.pop(key) if _asking.get(key) is t else None))
    return json.loads(await asyncio.shield(asking))


def _changes(gql: str) -> bool:
    return bool(re.search(r"\bmutation\b", re.sub(r"#.*", "", gql)))


async def _query(org: str, deployment: str, token: str, gql: str, variables: dict | None, timeout: float, region: str | None) -> dict[str, Any]:
    if not org or not token:
        raise DagsterPlusError("You aren't signed in to Dagster+ here. Sign in under Settings, then refresh." if org else "This project doesn't say which Dagster+ organization it belongs to.")
    url = _graphql_url(org, deployment, region)
    # Handle POST redirects ourselves. httpx's follow_redirects=True
    # sometimes returns HTML from the redirect target when the POST
    # body isn't re-issued cleanly. Manually chase up to 3 3xx hops.
    headers = {"Dagster-Cloud-Api-Token": token, "content-type": "application/json"}
    body = {"query": gql, "variables": variables or {}}
    # A read can be asked again after a hiccup. A change can't: it may have gone through.
    again = not _changes(gql)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
        try:
            try:
                r = await client.post(url, headers=headers, json=body)
            except (httpx.ConnectError, httpx.RemoteProtocolError, httpx.ReadError):
                if not again:
                    raise
                again, r = False, None
            if r is None or (again and r.status_code in (502, 503, 504)):
                await asyncio.sleep(1)
                r = await client.post(url, headers=headers, json=body)
            hops = 0
            while r.status_code in (301, 302, 303, 307, 308) and hops < 3:
                loc = r.headers.get("location") or r.headers.get("Location")
                if not loc:
                    break
                if loc.startswith("/"):
                    from urllib.parse import urlsplit
                    base = urlsplit(url)
                    loc = f"{base.scheme}://{base.netloc}{loc}"
                url = loc
                r = await client.post(url, headers=headers, json=body)
                hops += 1
        except httpx.HTTPError as e:
            raise DagsterPlusError(
                f"Couldn't reach Dagster+ at {url}: {e}. Check your org name, deployment, and network."
            ) from e
    if r.status_code == 401 or r.status_code == 403:
        raise DagsterPlusError("Dagster+ rejected the token -- verify it's a valid user token with read access.")
    if r.status_code >= 400:
        raise DagsterPlusError(f"Dagster+ returned HTTP {r.status_code}: {r.text[:400]}")
    body = r.json()
    if body.get("errors"):
        # GraphQL surfaces query-level errors even on HTTP 200. Fold
        # them into one string so the frontend can surface it.
        msgs = "; ".join(e.get("message", "") for e in body["errors"])
        raise DagsterPlusError(f"GraphQL errors: {msgs}")
    return body.get("data") or {}


async def probe_default_deployment(org: str, token: str, timeout: float = 10.0, region: str | None = None) -> str | None:
    """Hit the org-level /graphql and read the deployment name out of
    the 3xx redirect target. This is the only authoritative signal for
    "what is this org's default deployment" -- the fullDeployments
    GraphQL query returns deploymentType='PRODUCTION' for every full
    deployment, so it can't distinguish `data-eng-prod` from
    `data-eng-dev` on its own.

    Returns the deployment name (e.g. 'data-eng-prod') or None if the
    org endpoint didn't redirect (unusual) or the target URL wasn't
    parseable."""
    if not org or not token:
        return None
    url = _graphql_url(org, "", region)
    headers = {"Dagster-Cloud-Api-Token": token, "content-type": "application/json"}
    body = {"query": "query { __typename }", "variables": {}}
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
            r = await client.post(url, headers=headers, json=body)
            if r.status_code not in (301, 302, 303, 307, 308):
                return None
            loc = r.headers.get("location") or r.headers.get("Location")
            if not loc:
                return None
            # Redirect target looks like:
            #   https://hooli.dagster.cloud/data-eng-prod/graphql
            #   /data-eng-prod/graphql (relative)
            from urllib.parse import urlsplit
            path = urlsplit(loc).path if "://" in loc else loc
            # Strip leading slash and trailing "/graphql" -> deployment name
            path = path.strip("/")
            if path.endswith("/graphql"):
                path = path[: -len("/graphql")].strip("/")
            return path or None
    except httpx.HTTPError:
        return None


def org_base_url(org: str, region: str | None = None) -> str:
    """The org's web UI base URL (not GraphQL) -- e.g.
    `https://hooli.dagster.cloud` or `https://hooli.eu.dagster.cloud`.
    Shared by every "Open in Dagster+" deep link on the backend so the
    region-suffix logic lives in exactly one place."""
    o = (org or "").strip().replace("https://", "").replace("http://", "").split("/", 1)[0]
    for suffix in (".eu.dagster.cloud", ".dagster.cloud", ".dagster.plus"):
        if o.endswith(suffix):
            o = o.rsplit(suffix, 1)[0]
    return f"https://{o}.{_region_host_suffix(region)}"


# Field name per MetadataEntry.__typename -> the (type tag, value key) a
# caller should read. Kept alongside METADATA_ENTRY_FIELDS (below) since
# they have to stay in sync -- add a case here whenever a new inline
# fragment is added there.
_METADATA_TYPE_MAP: dict[str, tuple[str, str]] = {
    "FloatMetadataEntry": ("float", "floatValue"),
    "IntMetadataEntry": ("int", "intValue"),
    "TextMetadataEntry": ("text", "text"),
    "MarkdownMetadataEntry": ("markdown", "mdStr"),
    "UrlMetadataEntry": ("url", "url"),
    "PathMetadataEntry": ("path", "path"),
    "JsonMetadataEntry": ("json", "jsonString"),
    "BoolMetadataEntry": ("bool", "boolValue"),
    "TimestampMetadataEntry": ("timestamp", "timestamp"),
}


def normalize_metadata_entries(raw_entries: list[dict] | None) -> list[dict]:
    """Flattens the GraphQL union shape (queried via METADATA_ENTRY_FIELDS)
    into {label, description, type, value} -- one shape the frontend can
    render generically regardless of which of the ~20 MetadataEntry
    variants it came from. Types not in _METADATA_TYPE_MAP (Table,
    TableSchema, Notebook, PythonArtifact, Asset/Job/PipelineRun refs,
    CodeReferences) come back as type='other' with value=None; the
    label/description alone is still shown."""
    out: list[dict] = []
    for e in (raw_entries or []):
        typename = e.get("__typename")
        mapped = _METADATA_TYPE_MAP.get(typename)
        entry_type, value = (mapped[0], e.get(mapped[1])) if mapped else ("other", None)
        out.append({
            "label": e.get("label") or "",
            "description": e.get("description"),
            "type": entry_type,
            "value": value,
        })
    return out


# Dagster's own standard instrumentation key, present on nearly every
# check/materialization -- deprioritized below in favor of whatever
# domain metric (row/null counts, ratios, etc.) the check actually
# reported, since that's almost always the more interesting number.
_LOW_PRIORITY_NUMERIC_LABELS = {"Execution Duration"}


def numeric_metadata_value(raw_entries: list[dict] | None) -> tuple[float, str] | None:
    """First float/int metadata entry, as (value, label) -- used to seed
    a monitor/check's numeric-metric chart the same way a dbt test's
    `failures` count does locally. Returns None if the check/materialization
    didn't report any numeric metadata."""
    from ..core.metadata_numeric import entry_number
    numeric = []
    for e in normalize_metadata_entries(raw_entries):
        n = entry_number(e)
        if n is not None:
            numeric.append((e, n))
    preferred = next((x for x in numeric if x[0]["label"] not in _LOW_PRIORITY_NUMERIC_LABELS), None)
    chosen = preferred or (numeric[0] if numeric else None)
    if chosen is None:
        return None
    entry, number = chosen
    return number, (entry["label"] or entry["type"])


# --- Query catalog ----------------------------------------------------------
# Small library of common GraphQL queries we run against Dagster+.
# They mirror the ones OSS Dagster's GraphiQL exposes, so users can
# copy them into their own tooling if they want.


PING_QUERY = """
query DagsterPlusPing {
  version
}
"""

# Consolidated per-asset shape — one query gets us the asset key,
# its full lineage (both edges in and out), definition metadata,
# every attached check with latest execution, and any schedules /
# sensors targeting it. Cuts the hydrate call count from 3+ to 2
# (this + the per-repository schedule/sensor listings for the
# Automation tab). Uses assetNodes rather than assetsOrError because
# the latter's definition sub-object is missing `dependencyKeys`
# fields in some deployments -- assetNodes surfaces them cleanly.
ASSETS_QUERY = """
query DagsterPlusAssets {
  assetNodes {
    id
    assetKey { path }
    groupName
    description
    computeKind
    repository {
      name
      location {
        name
      }
    }
    isPartitioned
    isExecutable
    isMaterializable
    isObservable
    requiredResources { resourceKey }
    jobNames
    hasAssetChecks
    # The legacy `freshnessPolicy` field is unpopulated on every asset in
    # every deployment we've checked (superseded by internalFreshnessPolicy
    # -- a union, since Dagster now supports two different policy shapes).
    internalFreshnessPolicy {
      __typename
      ... on TimeWindowFreshnessPolicy { failWindowSeconds warnWindowSeconds }
      ... on CronFreshnessPolicy { deadlineCron lowerBoundDeltaSeconds timezone }
    }
    freshnessStatusInfo {
      freshnessStatus
      freshnessStatusMetadata {
        ... on AssetHealthFreshnessMeta { lastMaterializedTimestamp }
      }
    }
    tags { key value }
    owners {
      __typename
      ... on UserAssetOwner { email }
      ... on TeamAssetOwner { team }
    }
    dependencyKeys { path }
    dependedByKeys { path }
    metadataEntries {
      __typename
      label
      description
      ... on TableSchemaMetadataEntry {
        schema {
          columns {
            name
            type
            description
          }
        }
      }
    }
    # The checks, schedules and sensors of each asset come from the two queries below, asked for at the same time as this
    # one: in one query they took 15 seconds on a deployment of 700 assets.
    automationCondition { label }
  }
}
"""

CHECKS_BY_ASSET_QUERY = """
query DagsterPlusChecksByAsset {
  assetNodes {
    assetKey { path }
    assetChecksOrError(limit: 1000) {
      __typename
      ... on AssetChecks {
        checks {
          name
          description
          jobNames
          blocking
          canExecuteIndividually
          executionForLatestMaterialization {
            id
            runId
            status
            timestamp
            evaluation {
              timestamp
              severity
              description
              success
            }
          }
        }
      }
      # AssetChecksOrError union in the Dagster+ schema does NOT
      # include PythonError -- adding it fails query-wide with
      # "Fragment cannot be spread here". Migration / user-code /
      # agent-upgrade error types would go here if we cared to
      # surface them separately; for now we treat non-AssetChecks
      # responses as "no checks available."
    }
  }
}
"""

# Every repository's schedules and sensors at once. One request each took 2 for every code location.
AUTOMATIONS_QUERY = """
query DagsterPlusAutomations {
  repositoriesOrError {
    __typename
    ... on RepositoryConnection {
      nodes {
        name
        location { name }
        schedules {
          name description cronSchedule executionTimezone pipelineName
          assetSelection { assetKeys { path } }
          scheduleState { status }
        }
        sensors {
          name description sensorType
          targets { pipelineName }
          metadata { assetKeys { path } }
          assetSelection { assetKeys { path } }
          sensorState { status }
        }
      }
    }
    ... on PythonError { message }
  }
}
"""

# Which assets belong to agents and knowledge bases, and which can ask one. Then more is asked about only those: everything about
# every asset takes twice as long. One question for all these pages, so that it is asked once.
ASSETS_THERE_QUERY = """
query DagsterPlusAssetsThere {
  assetNodes { assetKey { path } isMaterializable kinds tags { key value } dependencyKeys { path } repository { name location { name } }
    partitionDefinition { dimensionTypes { name dynamicPartitionsDefinitionName } } }
}
"""

AGENTS_QUERY = """
query DagsterPlusAgents($keys: [AssetKeyInput!]) {
  assetNodes(assetKeys: $keys) {
    assetKey { path }
    repository { location { name } }
    requiredResources { resourceKey }
    kinds
    tags { key value }
    metadataEntries {
      label
      ... on TextMetadataEntry { text }
      ... on JsonMetadataEntry { jsonString }
    }
  }
}
"""


DEPLOYMENTS_QUERY = """
query DagsterPlusDeployments {
  fullDeployments {
    deploymentName
    deploymentId
    deploymentType
    deploymentStatus
  }
}
"""


REPOSITORIES_QUERY = """
query DagsterPlusRepositories {
  repositoriesOrError {
    __typename
    ... on RepositoryConnection {
      nodes {
        name
        location { name }
      }
    }
    ... on PythonError { message }
  }
}
"""


# Asset checks are best fetched through assetNodes, which lets us
# also pull hasAssetChecks + jobNames + a cursor-friendly limit.
# There is no top-level assetChecksOrError
# at the deployment layer.
ASSET_NODES_WITH_CHECKS_QUERY = """
query DagsterPlusAssetNodes($checkLimit: Int) {
  assetNodes {
    assetKey { path }
    groupName
    jobNames
    hasAssetChecks
    assetChecksOrError(limit: $checkLimit) {
      __typename
      ... on AssetChecks {
        checks {
          name
          description
          assetKey { path }
          jobNames
          blocking
          canExecuteIndividually
          executionForLatestMaterialization {
            id
            runId
            status
            timestamp
            evaluation {
              timestamp
              severity
              description
              success
            }
          }
        }
      }
      ... on PythonError { message }
    }
    targetingInstigators {
      __typename
      ... on Schedule {
        id
        name
        cronSchedule
        pipelineName
      }
      ... on Sensor {
        id
        name
        sensorType
        targets { pipelineName }
      }
    }
  }
}
"""


# Shared selection set for MetadataEntry -- Dagster's typed metadata
# system (the same "attach a float/text/markdown/url/json/table value to
# a materialization or check result" concept the real Dagster+ UI
# renders). Covers the common scalar-ish types; anything else (Table,
# TableSchema, Notebook, PythonArtifact, Asset/Job/PipelineRun refs,
# CodeReferences) falls back to just label/description, which is still
# informative even without the type-specific payload.
METADATA_ENTRY_FIELDS = """
    __typename
    label
    description
    ... on FloatMetadataEntry { floatValue }
    ... on IntMetadataEntry { intValue }
    ... on TextMetadataEntry { text }
    ... on MarkdownMetadataEntry { mdStr }
    ... on UrlMetadataEntry { url }
    ... on PathMetadataEntry { path }
    ... on JsonMetadataEntry { jsonString }
    ... on BoolMetadataEntry { boolValue }
    ... on TimestampMetadataEntry { timestamp }
"""

ASSET_CHECK_HISTORY_QUERY = """
query DagsterPlusAssetCheckHistory(
  $assetKey: AssetKeyInput!, $checkName: String!, $limit: Int!, $cursor: String
) {
  assetCheckExecutions(
    assetKey: $assetKey, checkName: $checkName, limit: $limit, cursor: $cursor
  ) {
    id
    runId
    status
    timestamp
    stepKey
    evaluation {
      timestamp
      checkName
      success
      severity
      description
      metadataEntries {""" + METADATA_ENTRY_FIELDS + """
      }
    }
  }
}
"""


RUNS_QUERY = """
query DagsterRuns($limit: Int!, $cursor: String, $filter: RunsFilter) {
  runsOrError(limit: $limit, cursor: $cursor, filter: $filter) {
    __typename
    ... on Runs {
      results {
        runId
        status
        startTime
        endTime
        pipelineName
        assetSelection { path }
        tags { key value }
        stats {
          ... on RunStatsSnapshot {
            stepsSucceeded
            stepsFailed
            materializations
          }
        }
      }
    }
    ... on PythonError { message stack }
  }
}
"""


# Deliberately NOT expanding notificationService/alertTargets into inline
# fragments beyond __typename -- Dagster+'s concrete types there (e.g.
# WebhookAlertPolicyNotification.webhookUrl vs the very similarly-named
# but wrong webhookURL) are easy to get subtly wrong, and __typename alone
# is enough to humanize into "Slack" / "Email" / etc for a read-only view.
ALERT_POLICIES_QUERY = """
query DagsterPlusAlertPolicies {
  alertPolicies {
    id
    name
    description
    enabled
    eventTypes
    notificationService { __typename }
    alertTargets { __typename }
    source
    mutedUntil
  }
}
"""


# The names of the saved keys and where each applies. Their values are only read one at a time, when somebody asks to see or
# keep one (SECRET_VALUE_QUERY). canViewSecretValue is what the token may do: a value is there even when that is false.
SECRETS_QUERY = """
query DagsterPlusSecrets {
  secretsOrError {
    __typename
    ... on Secrets {
      secrets {
        id
        secretName
        fullDeploymentScope
        allBranchDeploymentsScope
        specificBranchDeploymentScope
        localDeploymentScope
        locationNames
        canViewSecretValue
        canEditSecret
      }
    }
    ... on UnauthorizedError { message }
    ... on PythonError { message }
  }
}
"""

SECRET_VALUE_QUERY = """
query DagsterPlusSecretValue {
  secretsOrError {
    __typename
    ... on Secrets { secrets { id secretValue canViewSecretValue } }
    ... on UnauthorizedError { message }
    ... on PythonError { message }
  }
}
"""


# Fetched alongside the plain `alertPolicies` list (which has `id`, needed
# for mute/delete) -- this one gives the full per-policy document (richer:
# actual Slack channel names / email addresses, not just "this uses Slack")
# and is also the exact shape createOrUpdateAlertPolicyFromDocument expects
# back, so it doubles as what a "raw edit" UI would show pre-filled.
ALERT_POLICIES_DOCUMENT_QUERY = """
query DagsterPlusAlertPoliciesDocument {
  alertPoliciesAsDocumentOrError {
    __typename
    ... on AlertPoliciesAsDocument { document }
    ... on PythonError { message }
    ... on UnauthorizedError { message }
  }
}
"""


# List all custom metrics defined on the deployment. Response shape
# matches the mutation return type -- one CustomMetric per row.
CUSTOM_METRICS_LIST_QUERY = """
query CustomMetricsList {
  customMetrics {
    id
    metadataKey
    displayName
    description
    unitType
  }
}
"""

CREATE_OR_UPDATE_ALERT_POLICY_MUTATION = """
mutation CreateOrUpdateAlertPolicy($document: GenericScalar!) {
  createOrUpdateAlertPolicyFromDocument(document: $document) {
    __typename
    ... on AlertPolicy { id name }
    ... on InvalidAlertPolicyError { message }
    ... on CodeBackedAlertPolicyError { message alertPolicyName }
    ... on PythonError { message }
    ... on UnauthorizedError { message }
  }
}
"""

# Create a new custom metric. We infer the input args from the response
# shape the Dagster+ UI returns: {metadataKey, displayName, description,
# unitType}. Kept as top-level args (not wrapped in an input object)
# since that's the mutation style Dagster GraphQL uses elsewhere.
CREATE_CUSTOM_METRIC_MUTATION = """
mutation CreateCustomMetric($customMetricInput: CustomMetricInput!) {
  createCustomMetric(customMetricInput: $customMetricInput) {
    __typename
    ... on CreateCustomMetricSuccess {
      customMetric {
        id
        metadataKey
        displayName
        unitType
      }
    }
  }
}
"""

DELETE_ALERT_POLICY_MUTATION = """
mutation DeleteAlertPolicy($name: String!) {
  deleteAlertPolicy(alertPolicyName: $name) {
    __typename
    ... on DeleteAlertPolicySuccess { alertPolicyName }
    ... on CodeBackedAlertPolicyError { message alertPolicyName }
    ... on PythonError { message }
    ... on UnauthorizedError { message }
  }
}
"""

SET_ALERT_POLICY_MUTE_MUTATION = """
mutation SetAlertPolicyMute($id: String!, $seconds: Int) {
  setAlertPolicyMuteUntil(alertPolicyId: $id, muteForSeconds: $seconds) {
    __typename
    ... on AlertPolicy { id mutedUntil }
    ... on PythonError { message }
    ... on UnauthorizedError { message }
  }
}
"""


# Read-only names + what consumes them (no values -- see SECRETS_QUERY
# above for those). Kept in case a future "unused secrets" or "what
# references this var" view wants it; not currently called.
UTILIZED_ENV_VARS_QUERY = """
query DagsterPlusUtilizedEnvVars($repositorySelector: RepositorySelector) {
  utilizedEnvVarsOrError(repositorySelector: $repositorySelector) {
    __typename
    ... on EnvVarWithConsumersList {
      results { envVarName envVarConsumers { type name } }
    }
    ... on PythonError { message }
  }
}
"""

CREATE_SECRET_MUTATION = """
mutation CreateSecret($name: String!, $value: String!, $scopes: SecretScopesInput!, $locationNames: [String!]) {
  createSecret(secretName: $name, secretValue: $value, scopes: $scopes, locationNames: $locationNames) {
    __typename
    ... on CreateOrUpdateSecretSuccess { secret { id secretName } }
    ... on TooManySecretsError { message }
    ... on InvalidSecretInputError { message }
    ... on SecretAlreadyExistsError { message }
    ... on UnauthorizedError { message }
    ... on PythonError { message }
  }
}
"""

UPDATE_SECRET_MUTATION = """
mutation UpdateSecret($id: String!, $name: String!, $value: String!, $scopes: SecretScopesInput!, $locationNames: [String!]) {
  updateSecret(secretId: $id, secretName: $name, secretValue: $value, scopes: $scopes, locationNames: $locationNames) {
    __typename
    ... on CreateOrUpdateSecretSuccess { secret { id secretName } }
    ... on TooManySecretsError { message }
    ... on InvalidSecretInputError { message }
    ... on SecretAlreadyExistsError { message }
    ... on UnauthorizedError { message }
    ... on PythonError { message }
  }
}
"""

DELETE_SECRET_MUTATION = """
mutation DeleteSecret($id: String!) {
  deleteSecret(secretId: $id) {
    __typename
    ... on DeleteSecretSuccess { secretId }
    ... on UnauthorizedError { message }
    ... on PythonError { message }
  }
}
"""


# Jobs -- listed via repositoriesOrError.nodes[].pipelines rather than a
# dedicated jobs query (Dagster+'s schema still calls them "pipelines"
# internally). __ASSET_JOB entries are Dagster's own auto-generated
# "materialize everything" job for each repo, not something a user
# created -- filtered out by the caller, not here, since that's a display
# decision, not a data-fetching one.
JOBS_QUERY = """
query DagsterPlusJobs {
  repositoriesOrError {
    __typename
    ... on RepositoryConnection {
      nodes {
        name
        location { name }
        pipelines {
          name
          description
          isJob
          schedules { name cronSchedule scheduleState { status } }
          sensors { name sensorState { status } }
        }
      }
    }
    ... on PythonError { message }
  }
}
"""

LAUNCH_RUN_MUTATION = """
mutation LaunchRun($selector: JobOrPipelineSelector!) {
  launchRun(executionParams: { selector: $selector }) {
    __typename
    ... on LaunchRunSuccess { run { runId } }
    ... on RunConfigValidationInvalid { errors { message } }
    ... on PipelineNotFoundError { message }
    ... on InvalidSubsetError { message }
    ... on RunConflict { message }
    ... on UnauthorizedError { message }
    ... on PythonError { message }
    ... on NoModeProvidedError { message }
    ... on ConflictingExecutionParamsError { message }
  }
}
"""


# The runs of the assets asked about, newest first: what they made, and the times they failed. For every asset of a large
# deployment this takes most of a minute, so it's only asked about the ones a page shows.
ASSET_RUNS_QUERY = """
query DagsterPlusAssetRuns($keys: [AssetKeyInput!], $limit: Int!) {
  assetsOrError(assetKeys: $keys) {
    __typename
    ... on AssetConnection {
      nodes {
        key { path }
        assetEventHistory(limit: $limit, eventTypeSelectors: [MATERIALIZATION, FAILED_TO_MATERIALIZE]) {
          results {
            __typename
            ... on MaterializationEvent {
              timestamp
              runId
              metadataEntries {""" + METADATA_ENTRY_FIELDS + """
              }
            }
            ... on FailedToMaterializeEvent { timestamp runId materializationFailureType }
          }
        }
      }
    }
    ... on PythonError { message }
  }
}
"""


# Per-partition materialization status -- covers the two common partition
# shapes (a flat set of static keys, and a time-window cadence like
# daily/hourly). Multi-dimensional partitions come back as a different
# union member (MultiPartitionStatuses) that this doesn't request fields
# for, so the caller sees an empty assetPartitionStatuses object for
# those and falls back to "not supported yet" rather than erroring.
ASSET_PARTITION_STATUS_QUERY = """
query DagsterPlusAssetPartitionStatus($assetKey: AssetKeyInput!) {
  assetNodeOrError(assetKey: $assetKey) {
    __typename
    ... on AssetNode {
      partitionKeys
      assetPartitionStatuses {
        __typename
        ... on DefaultPartitionStatuses {
          materializedPartitions
          failedPartitions
          materializingPartitions
        }
        ... on TimePartitionStatuses {
          ranges {
            startKey
            endKey
            status
          }
        }
      }
    }
  }
}
"""


# Which parts an asset is made in, and what its split is called.
ASSET_PARTS_QUERY = """
query DagsterPlusAssetParts($assetKey: AssetKeyInput!) {
  assetNodeOrError(assetKey: $assetKey) {
    __typename
    ... on AssetNode { isPartitioned partitionKeys partitionDefinition { type description } }
  }
}
"""


# What each asset can be told for one run.
ASSET_RUN_SETTINGS_QUERY = """
fragment DesignerSettingType on ConfigType {
  __typename
  ... on RegularConfigType { givenName }
  ... on EnumConfigType { values { value } }
  ... on ScalarUnionConfigType { scalarType { __typename ... on RegularConfigType { givenName } } }
}
query DagsterPlusRunSettings($assetKeys: [AssetKeyInput!]) {
  assetNodes(assetKeys: $assetKeys) {
    assetKey { path }
    opName
    configField { configType { ... on CompositeConfigType { fields {
      name description isRequired defaultValueAsJson
      configType {
        ...DesignerSettingType
        ... on ArrayConfigType { ofType { ...DesignerSettingType } }
        ... on NullableConfigType { ofType { ...DesignerSettingType ... on ArrayConfigType { ofType { ...DesignerSettingType } } } }
      }
    } } } }
  }
}
"""


# Everything a "materialize this one partition" launch needs to resolve
# a fully-qualified job selector, plus the two fields that answer "what
# happened to this partition last" without re-fetching the whole matrix.
ASSET_PARTITION_DETAIL_QUERY = """
query DagsterPlusAssetPartitionDetail($assetKey: AssetKeyInput!, $partition: String!) {
  assetNodeOrError(assetKey: $assetKey) {
    __typename
    ... on AssetNode {
      jobNames
      repository {
        name
        location { name }
      }
      latestRunForPartition(partition: $partition) {
        runId
        status
        startTime
        endTime
      }
      latestMaterializationByPartition(partitions: [$partition]) {
        timestamp
        runId
      }
    }
  }
}
"""

# Deploy-over-deploy diff history for one asset -- what changed about
# its definition (code version, deps, tags, metadata, partitions def)
# each time its code location was redeployed. Plan-gated in Dagster+, so
# some orgs get a clean empty/error response rather than real data --
# callers should treat that as "unavailable", not surface it as a hard
# failure.
ASSET_DIFF_HISTORY_QUERY = """
query DagsterPlusAssetDiffHistory($assetKey: AssetKeyInput!, $limit: Int!) {
  assetDiffHistory(assetKey: $assetKey, limit: $limit) {
    locationName
    codeLocationDataUploadTimestamp
    gitCommitHash
    lastLoadGitCommitHash
    diffSinceLastLoad {
      changeTypes
      changeDiff {
        codeVersion { old new }
        partitionsDefinition { old new }
        dependencies { addedKeys changedKeys removedKeys }
        tags { addedKeys changedKeys removedKeys }
        metadata { addedKeys changedKeys removedKeys }
      }
    }
  }
}
"""

# Launches a real run scoped to one asset + one partition. Used for
# Dagster+ (cloud) -- local goes through `dg launch --partition`
# instead, which needs no GraphQL mutation. Distinct from the simpler
# LAUNCH_RUN_MUTATION above (selector-only, no partition tag / asset
# selection support) that pipelines.py's plain "run this job" uses.
ASSET_TO_RUN_QUERY = """
query DesignerAssetToRun($assetKey: AssetKeyInput!) {
  assetNodeOrError(assetKey: $assetKey) {
    __typename
    ... on AssetNode { isMaterializable isPartitioned jobNames repository { name location { name } } }
  }
}
"""

LAUNCH_PARTITION_RUN_MUTATION = """
mutation DagsterPlusLaunchPartitionRun($executionParams: ExecutionParams!) {
  launchRun(executionParams: $executionParams) {
    __typename
    ... on LaunchRunSuccess { run { runId } }
    ... on PythonError { message }
    ... on RunConfigValidationInvalid { errors { message } }
    ... on PipelineNotFoundError { message }
    ... on RunConflict { message }
    ... on UnauthorizedError { message }
    ... on InvalidSubsetError { message }
    ... on ConflictingExecutionParamsError { message }
    ... on NoModeProvidedError { message }
    ... on InvalidStepError { invalidStepKey }
    ... on InvalidOutputError { stepKey invalidOutputName }
    ... on PresetNotFoundError { message }
  }
}
"""


