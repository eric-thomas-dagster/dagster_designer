"""Publish a monitor site: one guided step that writes two components from Eric's component library into a project.

- the site: `ingestion_monitor_site` (assets: health, row counts and their expected band, previews, Run now) or
  `asset_check_monitor_site` (asset checks: thresholds, history, pass rate). Both write a folder with `index.html` and
  `api/*.js` functions that read the Dagster GraphQL API on every load.
- the host: `static_site_publish`, whose `upstream_asset_key` is the site's asset, so materializing both builds the
  folder and deploys it.

The monitor sites have server functions, so only the hosts that run them are offered (vercel, netlify,
cloudflare_pages, aws_lambda, azure_static_web_apps, cloud_run). Credentials are only ever env var NAMES: the request
model refuses anything that doesn't look like one, so a pasted secret can't reach the YAML.

`build_monitor_site_components` is pure (tests cover the YAML it produces); the endpoint installs both components the
way the palette does (install-via-cli, template only) and then writes each instance through /templates/configure, which
validates it with dg and records it in project.components.
"""

from __future__ import annotations

import re
from typing import Any, Literal, Optional

import yaml
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from app.services.project_service import project_service
from app.services.local_only import local_only

router = APIRouter(prefix="/monitor-site", tags=["monitor-site"])

SITE_COMPONENTS = {
    "assets": ("ingestion_monitor_site", "dagster_community_components.IngestionMonitorSiteComponent"),
    "checks": ("asset_check_monitor_site", "dagster_community_components.AssetCheckMonitorSiteComponent"),
}
PUBLISH_COMPONENT = ("static_site_publish", "dagster_community_components.StaticSitePublishComponent")

_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ASSET_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


# One entry per host that can run the monitor sites' functions. `fields` are the target's own attributes in the order
# the dialog shows them; `kind: env_var` fields hold a variable NAME. `protection` lists the modes static_site_publish
# supports on that host ('vercel_team' and 'signin' are Vercel's own vercel_protection / vercel_signin).
TARGETS: dict[str, dict[str, Any]] = {
    "vercel": {
        "label": "Vercel",
        "fields": [
            {"name": "vercel_project", "label": "Project name", "required": True, "placeholder": "acme-monitor",
             "help": "Created on the first deploy if it doesn't exist."},
            {"name": "vercel_team_id", "label": "Team ID", "help": "Only when the project belongs to a team."},
            {"name": "vercel_token_env_var", "label": "Access token", "kind": "env_var", "default": "VERCEL_TOKEN"},
            {"name": "vercel_production", "label": "Deploy to production", "kind": "boolean", "default": True,
             "help": "Off makes a preview deployment."},
        ],
        "protection": ["none", "vercel_team", "signin"],
        "secrets_attr": "vercel_env",
    },
    "netlify": {
        "label": "Netlify",
        "fields": [
            {"name": "site_id", "label": "Site ID", "required": True, "placeholder": "my-site.netlify.app"},
            {"name": "netlify_token_env_var", "label": "Access token", "kind": "env_var", "default": "NETLIFY_AUTH_TOKEN"},
        ],
        "protection": ["none", "password", "managed"],
        "secrets_attr": "function_env",
    },
    "cloudflare_pages": {
        "label": "Cloudflare Pages",
        "fields": [
            {"name": "cloudflare_project", "label": "Pages project", "required": True, "placeholder": "acme-monitor",
             "help": "Created on the first deploy; the site is https://<project>.pages.dev."},
            {"name": "cloudflare_account_id", "label": "Account ID", "help": "Default: env var CLOUDFLARE_ACCOUNT_ID."},
            {"name": "cloudflare_token_env_var", "label": "API token", "kind": "env_var", "default": "CLOUDFLARE_API_TOKEN"},
        ],
        "protection": ["none", "password", "cloudflare_access", "managed"],
        "secrets_attr": "function_env",
    },
    "aws_lambda": {
        "label": "AWS Lambda",
        "fields": [
            {"name": "lambda_function_name", "label": "Function name", "required": True, "placeholder": "acme-monitor",
             "help": "Created on the first deploy. AWS credentials come from the standard AWS env vars or profile."},
            {"name": "lambda_role_arn", "label": "Execution role ARN", "help": "Needed when the function is created."},
            {"name": "region", "label": "AWS region", "placeholder": "us-east-1"},
        ],
        "protection": ["none", "password", "managed"],
        "secrets_attr": "function_env",
    },
    "azure_static_web_apps": {
        "label": "Azure Static Web Apps",
        "fields": [
            {"name": "azure_static_web_app", "label": "Static Web App name", "required": True},
            {"name": "azure_resource_group", "label": "Resource group", "required": True,
             "help": "The publisher creates and manages the app through Azure Resource Manager (DefaultAzureCredential), "
                     "which is how the site's functions get the Dagster token."},
            {"name": "azure_subscription_id", "label": "Subscription ID", "help": "Default: env var AZURE_SUBSCRIPTION_ID."},
            {"name": "azure_location", "label": "Region", "default": "eastus2"},
            {"name": "azure_sku", "label": "Plan", "kind": "select", "options": ["Free", "Standard"], "default": "Free",
             "help": "Password and Entra sign-in need Standard."},
        ],
        "protection": ["none", "password", "azure_entra", "managed"],
        "secrets_attr": "function_env",
    },
    "cloud_run": {
        "label": "Google Cloud Run",
        "fields": [
            {"name": "cloud_run_service", "label": "Service name", "required": True,
             "help": "Deployed with `gcloud run deploy --source`; gcloud must be on the machine."},
            {"name": "gcp_project", "label": "Google Cloud project", "help": "Default: gcloud's."},
            {"name": "cloud_run_region", "label": "Region", "default": "us-central1"},
        ],
        "protection": ["none", "password", "iap", "managed"],
        "secrets_attr": "function_env",
    },
}

PROTECTION_MODES: dict[str, dict[str, Any]] = {
    "none": {"label": "None", "help": "Anyone with the URL can open the site and use Run now. Not recommended."},
    "vercel_team": {"label": "Vercel login (your team)", "help": "vercel_protection: all. Needs a Vercel plan that allows protecting production."},
    "signin": {"label": "Company sign-in", "help": "Google Workspace or any OpenID Connect provider, for emails at your domains. Any Vercel plan."},
    "password": {"label": "Password", "help": "A browser password prompt on every path (12+ characters)."},
    "cloudflare_access": {"label": "Cloudflare Access", "help": "Zero Trust application for your email domains (free up to 50 users)."},
    "azure_entra": {"label": "Entra sign-in", "help": "Only accounts in your Microsoft Entra tenant (Standard plan)."},
    "iap": {"label": "Identity-Aware Proxy", "help": "IAP on the Cloud Run service, for your email domains."},
    "managed": {"label": "I protect it on the host", "help": "You set up protection yourself; recorded in the asset's metadata."},
}


def _clean_list(values: Optional[list[str]]) -> list[str]:
    return [v.strip() for v in (values or []) if isinstance(v, str) and v.strip()]


class MonitorSiteSelection(BaseModel):
    keys: list[str] = []
    groups: list[str] = []
    kinds: list[str] = []
    key_prefixes: list[str] = []


class MonitorSiteDisplay(BaseModel):
    site_title: Optional[str] = None
    tagline: Optional[str] = None
    accent: Optional[str] = None
    theme: Optional[Literal["auto", "light", "dark"]] = None
    lookback_days: Optional[int] = Field(None, ge=1, le=90)
    refresh_seconds: Optional[int] = Field(None, ge=0, le=3600)
    run_now: Optional[bool] = None
    show_preview_metadata: Optional[bool] = None
    band_sigmas: Optional[float] = Field(None, gt=0, le=10)
    # No expected band on the charts and no out-of-band flags: written as `expected_band: null` (the library's "off").
    band_off: bool = False


class MonitorSiteProtection(BaseModel):
    mode: str = "none"
    password_env_var: Optional[str] = None
    user: Optional[str] = None
    allowed_email_domains: list[str] = []
    allowed_emails: list[str] = []
    issuer: Optional[str] = None
    client_id_env_var: Optional[str] = None
    client_secret_env_var: Optional[str] = None
    session_secret_env_var: Optional[str] = None
    azure_tenant_id: Optional[str] = None
    managed_by: Optional[str] = None


class MonitorSiteRequest(BaseModel):
    site_kind: Literal["assets", "checks"] = "assets"
    site_name: str = "monitor_site"
    publish_name: Optional[str] = None
    group_name: Optional[str] = None
    graphql_url: str
    token_env_var: str = "DAGSTER_CLOUD_API_TOKEN"
    selection: MonitorSiteSelection = MonitorSiteSelection()
    display: MonitorSiteDisplay = MonitorSiteDisplay()
    target: str
    target_config: dict[str, Any] = {}
    public_url: Optional[str] = None
    protection: MonitorSiteProtection = MonitorSiteProtection()

    @field_validator("site_name", "publish_name")
    @classmethod
    def _asset_name(cls, v):
        if v is not None and not _ASSET_NAME.match(v):
            raise ValueError("must be a valid asset name: letters, digits and underscores, not starting with a digit")
        return v

    @field_validator("token_env_var")
    @classmethod
    def _env_name(cls, v):
        if not _ENV_NAME.match(v or ""):
            raise ValueError("must be the NAME of an environment variable (e.g. DAGSTER_CLOUD_API_TOKEN), not its value")
        return v


def _env_var(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _ENV_NAME.match(value):
        raise ValueError(f"{label} must be the NAME of an environment variable, not its value")
    return value


def build_publish_step(req, site_name: str, publish_name: str) -> dict[str, Any]:
    """The static_site_publish settings that put `site_name`'s folder online. `req` has target, target_config, public_url,
    token_env_var, protection and group_name (the monitor site's request, or an app's)."""
    if req.target not in TARGETS:
        raise ValueError(f"target must be one of {', '.join(TARGETS)} (the monitor sites have server functions)")
    target = TARGETS[req.target]
    publish: dict[str, Any] = {"asset_name": publish_name, "upstream_asset_key": site_name, "target": req.target}
    cfg = req.target_config or {}
    for f in target["fields"]:
        name, kind = f["name"], f.get("kind", "text")
        val = cfg.get(name, f.get("default"))
        if isinstance(val, str):
            val = val.strip()
        if val in (None, ""):
            if f.get("required"):
                raise ValueError(f"{target['label']}: {f['label']} is required")
            continue
        if kind == "env_var":
            val = _env_var(val, f"{target['label']}: {f['label']}")
        elif kind == "boolean":
            val = bool(val)
        elif kind == "select" and val not in f["options"]:
            raise ValueError(f"{target['label']}: {f['label']} must be one of {f['options']}")
        if f.get("default") is not None and val == f["default"] and kind != "env_var":
            continue  # the component's own default; keep the YAML short
        publish[name] = val
    unknown = set(cfg) - {f["name"] for f in target["fields"]}
    if unknown:
        raise ValueError(f"{target['label']} has no field(s) {', '.join(sorted(unknown))}")
    if req.public_url and req.public_url.strip():
        publish["public_url"] = req.public_url.strip()
    # The site's functions read the Dagster token on the host under the same name the site was given.
    publish[target["secrets_attr"]] = {req.token_env_var: req.token_env_var}

    p = req.protection
    if p.mode not in target["protection"]:
        raise ValueError(f"{target['label']} supports protection {', '.join(target['protection'])}, not {p.mode}")
    domains, emails = _clean_list(p.allowed_email_domains), _clean_list(p.allowed_emails)
    if p.mode == "vercel_team":
        publish["vercel_protection"] = "all"
    elif p.mode == "signin":
        if not domains and not emails:
            raise ValueError("Company sign-in needs at least one allowed email domain or address")
        signin: dict[str, Any] = {}
        if domains:
            signin["allowed_email_domains"] = domains
        if emails:
            signin["allowed_emails"] = emails
        if p.issuer and p.issuer.strip():
            signin["issuer"] = p.issuer.strip()
        for key, default in (("client_id_env_var", "SIGNIN_CLIENT_ID"), ("client_secret_env_var", "SIGNIN_CLIENT_SECRET"),
                             ("session_secret_env_var", "SIGNIN_SESSION_SECRET")):
            signin[key] = _env_var(getattr(p, key) or default, f"Sign-in {key}")
        publish["vercel_signin"] = signin
        publish["vercel_protection"] = "off"  # or visitors are asked to log in twice
    elif p.mode != "none":
        prot: dict[str, Any] = {"mode": p.mode}
        if p.mode == "password":
            prot["password_env_var"] = _env_var(p.password_env_var or "SITE_PASSWORD", "Password")
            if p.user and p.user.strip():
                prot["user"] = p.user.strip()
        elif p.mode in ("cloudflare_access", "iap"):
            if not domains and not emails:
                raise ValueError(f"{PROTECTION_MODES[p.mode]['label']} needs at least one allowed email domain or address")
            if domains:
                prot["allowed_email_domains"] = domains
            if emails:
                prot["allowed_emails"] = emails
        elif p.mode == "azure_entra":
            if not re.match(r"^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$", (p.azure_tenant_id or "").strip()):
                raise ValueError("Entra sign-in needs your tenant ID (the directory ID, a GUID)")
            prot["azure_tenant_id"] = p.azure_tenant_id.strip()
            prot["client_id_env_var"] = _env_var(p.client_id_env_var or "AZURE_SIGNIN_CLIENT_ID", "Entra client ID")
            prot["client_secret_env_var"] = _env_var(p.client_secret_env_var or "AZURE_SIGNIN_CLIENT_SECRET", "Entra client secret")
        elif p.mode == "managed":
            if not (p.managed_by and p.managed_by.strip()):
                raise ValueError("Say what protects the site on the host (e.g. Netlify password protection)")
            prot["managed_by"] = p.managed_by.strip()
        if p.mode == "iap" and not publish.get("gcp_project"):
            raise ValueError("Identity-Aware Proxy needs the Google Cloud project")
        if req.target == "azure_static_web_apps" and p.mode in ("password", "azure_entra") and publish.get("azure_sku", "Free") != "Standard":
            raise ValueError(f"{PROTECTION_MODES[p.mode]['label']} on Azure Static Web Apps needs the Standard plan")
        publish["protection"] = prot
    if req.group_name:
        publish["group_name"] = req.group_name
    return publish


def build_monitor_site_components(req: MonitorSiteRequest) -> list[dict[str, Any]]:
    """The two components as [{component_id, type, name, attributes}], site first. Raises ValueError on a request that
    can't produce a working pair (an unknown target, a missing required field, a protection mode the host lacks, or
    anything in a credential slot that isn't an env var name)."""
    if req.target not in TARGETS:
        raise ValueError(f"target must be one of {', '.join(TARGETS)} (the monitor sites have server functions)")
    site_id, site_type = SITE_COMPONENTS[req.site_kind]
    publish_name = req.publish_name or f"{req.site_name}_published"
    if publish_name == req.site_name:
        raise ValueError("the site and the publish step need different asset names")
    if not req.graphql_url.strip().startswith(("http://", "https://")):
        raise ValueError("graphql_url must be the deployment's GraphQL URL, e.g. https://acme.dagster.cloud/prod/graphql")

    # --- the site ---
    selection: dict[str, Any] = {}
    for key in ("keys", "groups", "kinds", "key_prefixes"):
        vals = _clean_list(getattr(req.selection, key))
        if vals:
            selection[key] = vals
    site: dict[str, Any] = {
        "asset_name": req.site_name,
        "output_dir": f"build/monitor_sites/{req.site_name}",
        "graphql_url": req.graphql_url.strip(),
        "token_env_var": req.token_env_var,
    }
    if selection:
        site["selection"] = selection
    d = req.display
    for key in ("run_now", "lookback_days", "refresh_seconds", "show_preview_metadata", "site_title", "tagline",
                "accent", "theme"):
        val = getattr(d, key)
        if isinstance(val, str):
            val = val.strip() or None
        if val is not None:
            site[key] = val
    if d.band_off:
        site["expected_band"] = None  # written as null via configure's keep_null; omitting it means the default band
    elif d.band_sigmas is not None:
        site["expected_band"] = {"sigmas": d.band_sigmas}
    if req.group_name:
        site["group_name"] = req.group_name

    publish = build_publish_step(req, req.site_name, publish_name)

    return [
        {"component_id": site_id, "type": site_type, "name": req.site_name, "attributes": site},
        {"component_id": PUBLISH_COMPONENT[0], "type": PUBLISH_COMPONENT[1], "name": publish_name, "attributes": publish},
    ]


def monitor_site_yaml(req: MonitorSiteRequest) -> str:
    """Both components as defs.yaml documents, for the dialog's review step (each is written to its own folder)."""
    docs = [{"type": c["type"], "attributes": c["attributes"]} for c in build_monitor_site_components(req)]
    return "---\n".join(yaml.safe_dump(d, sort_keys=False, default_flow_style=False) for d in docs)


def _default_graphql_url(project) -> Optional[str]:
    if getattr(project, "is_dagster_plus", False) and getattr(project, "dagster_plus_org", None):
        from app.services.dagster_plus_client import _graphql_url
        return _graphql_url(project.dagster_plus_org, project.dagster_plus_deployment or "prod", project.dagster_plus_region)
    return None


@router.get("/{project_id}/options")
async def monitor_site_options(project_id: str):
    """What the dialog offers: hosts with their fields and protection modes, and the deployment's GraphQL URL when
    Designer knows it (a Dagster+ connection)."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return {
        "targets": [{"id": k, "label": v["label"], "fields": v["fields"], "protection": v["protection"]} for k, v in TARGETS.items()],
        "protection_modes": PROTECTION_MODES,
        "default_graphql_url": _default_graphql_url(project),
    }


@router.post("/{project_id}/preview")
async def preview_monitor_site(project_id: str, req: MonitorSiteRequest):
    try:
        return {"yaml": monitor_site_yaml(req)}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/{project_id}", dependencies=[Depends(local_only)])
async def create_monitor_site(project_id: str, req: MonitorSiteRequest):
    """Install both components (template only) and write each instance through /templates/configure."""
    from app.api.templates_registry import InstallComponentRequest, configure_component, install_component_via_cli
    from app.services import branding

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    try:
        components = [{**c, "attributes": branding.for_new_step(project, c["type"], c["attributes"])} for c in build_monitor_site_components(req)]
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    existing = {c.id for c in (project.components or [])}
    clash = [c["name"] for c in components if c["name"] in existing]
    if clash:
        raise HTTPException(status_code=409, detail=f"The project already has {', '.join(clash)}; pick another name")

    written = []
    for c in components:
        await install_component_via_cli(c["component_id"], InstallComponentRequest(project_id=project_id, template_only=True))
        result = await configure_component(
            c["component_id"],
            InstallComponentRequest(project_id=project_id, config={"name": c["name"], **c["attributes"]},
                                    keep_null=[k for k, v in c["attributes"].items() if v is None]),
        )
        if isinstance(result, dict) and result.get("success") is False:
            done = f" ({', '.join(w['name'] for w in written)} was written)" if written else ""
            detail = result.get("message") or f"Couldn't write {c['name']}"
            if result.get("regenerate_error"):
                detail += f": {result['regenerate_error']}"
            raise HTTPException(status_code=400, detail=detail + done)
        written.append({"name": c["name"], "type": c["type"], "component_id": c["component_id"]})
    return {"components": written, "asset_keys": [c["name"] for c in components]}
