import pytest
import yaml
from pydantic import ValidationError

from app.api.monitor_site import (
    TARGETS,
    MonitorSiteRequest,
    build_monitor_site_components,
    monitor_site_yaml,
)

GRAPHQL = "https://acme.dagster.cloud/prod/graphql"


def _req(**kw):
    base = {"graphql_url": GRAPHQL, "target": "vercel", "target_config": {"vercel_project": "acme-monitor"}}
    base.update(kw)
    return MonitorSiteRequest(**base)


def _docs(req):
    return [yaml.safe_load(d) for d in monitor_site_yaml(req).split("---\n") if d.strip()]


def test_site_and_publish_are_wired_together():
    site, pub = _docs(_req(site_name="ops_monitor", selection={"keys": ["raw/orders"], "groups": ["ingestion", " "]},
                           display={"site_title": "Ops", "show_preview_metadata": True, "lookback_days": 14, "band_sigmas": 2.5}))
    assert site["type"] == "dagster_community_components.IngestionMonitorSiteComponent"
    assert pub["type"] == "dagster_community_components.StaticSitePublishComponent"
    s, p = site["attributes"], pub["attributes"]
    assert s["asset_name"] == "ops_monitor" and s["graphql_url"] == GRAPHQL
    assert s["selection"] == {"keys": ["raw/orders"], "groups": ["ingestion"]}
    assert s["show_preview_metadata"] is True and s["lookback_days"] == 14 and s["expected_band"] == {"sigmas": 2.5}
    assert s["output_dir"] == "build/monitor_sites/ops_monitor"
    assert p["asset_name"] == "ops_monitor_published" and p["upstream_asset_key"] == "ops_monitor"
    assert p["target"] == "vercel" and p["vercel_project"] == "acme-monitor"
    # the Dagster token reaches the host's functions by name only
    assert p["vercel_env"] == {"DAGSTER_CLOUD_API_TOKEN": "DAGSTER_CLOUD_API_TOKEN"}
    assert p["vercel_token_env_var"] == "VERCEL_TOKEN"
    assert "vercel_production" not in p  # the default stays out of the YAML


def test_check_site_uses_the_check_monitor_component():
    site, _ = _docs(_req(site_kind="checks"))
    assert site["type"] == "dagster_community_components.AssetCheckMonitorSiteComponent"


def test_only_the_chosen_targets_fields_are_written():
    _, pub = _docs(_req(target="cloud_run", target_config={"cloud_run_service": "mon", "gcp_project": "acme"},
                        protection={"mode": "iap", "allowed_email_domains": ["acme.com"]}))
    p = pub["attributes"]
    assert p["cloud_run_service"] == "mon" and p["gcp_project"] == "acme"
    assert not any(k.startswith("vercel") for k in p)
    assert p["function_env"] == {"DAGSTER_CLOUD_API_TOKEN": "DAGSTER_CLOUD_API_TOKEN"}
    assert p["protection"] == {"mode": "iap", "allowed_email_domains": ["acme.com"]}
    with pytest.raises(ValueError, match="no field"):
        build_monitor_site_components(_req(target="cloud_run", target_config={"cloud_run_service": "m", "bucket": "x"}))


def test_vercel_signin_turns_off_vercel_login():
    _, pub = _docs(_req(protection={"mode": "signin", "allowed_email_domains": ["acme.com"]}))
    p = pub["attributes"]
    assert p["vercel_protection"] == "off"
    assert p["vercel_signin"] == {
        "allowed_email_domains": ["acme.com"],
        "client_id_env_var": "SIGNIN_CLIENT_ID",
        "client_secret_env_var": "SIGNIN_CLIENT_SECRET",
        "session_secret_env_var": "SIGNIN_SESSION_SECRET",
    }
    with pytest.raises(ValueError, match="email domain"):
        build_monitor_site_components(_req(protection={"mode": "signin"}))


def test_password_protection_and_unsupported_modes():
    _, pub = _docs(_req(target="netlify", target_config={"site_id": "s"},
                        protection={"mode": "password", "password_env_var": "MONITOR_SITE_PASSWORD"}))
    assert pub["attributes"]["protection"] == {"mode": "password", "password_env_var": "MONITOR_SITE_PASSWORD"}
    with pytest.raises(ValueError, match="supports protection"):
        build_monitor_site_components(_req(protection={"mode": "password"}))  # Vercel uses its own modes


def test_secrets_are_refused_wherever_a_name_belongs():
    with pytest.raises(ValidationError):
        _req(token_env_var="dg_user_abc123-secret")
    with pytest.raises(ValueError, match="NAME of an environment variable"):
        build_monitor_site_components(_req(target_config={"vercel_project": "p", "vercel_token_env_var": "abc-123 secret"}))
    with pytest.raises(ValueError, match="NAME of an environment variable"):
        build_monitor_site_components(_req(target="netlify", target_config={"site_id": "s"},
                                           protection={"mode": "password", "password_env_var": "hunter2!hunter2"}))


def test_required_fields_and_static_only_targets():
    with pytest.raises(ValueError, match="Project name is required"):
        build_monitor_site_components(_req(target_config={}))
    with pytest.raises(ValueError, match="server functions"):
        build_monitor_site_components(_req(target="s3", target_config={}))
    assert set(TARGETS) == {"vercel", "netlify", "cloudflare_pages", "aws_lambda", "azure_static_web_apps", "cloud_run"}


def test_host_specific_protection_rules_fail_early():
    with pytest.raises(ValueError, match="Google Cloud project"):
        build_monitor_site_components(_req(target="cloud_run", target_config={"cloud_run_service": "m"},
                                           protection={"mode": "iap", "allowed_email_domains": ["acme.com"]}))
    swa = {"azure_static_web_app": "w", "azure_resource_group": "rg"}
    with pytest.raises(ValueError, match="Standard plan"):
        build_monitor_site_components(_req(target="azure_static_web_apps", target_config=swa, protection={"mode": "password"}))
    _, pub = _docs(_req(target="azure_static_web_apps", target_config={**swa, "azure_sku": "Standard"},
                        protection={"mode": "azure_entra", "azure_tenant_id": "0f0e0d0c-1111-2222-3333-444455556666"}))
    assert pub["attributes"]["protection"]["client_secret_env_var"] == "AZURE_SIGNIN_CLIENT_SECRET"


def test_band_off_is_written_as_null_and_overrides_a_width():
    site, _ = _docs(_req(display={"band_off": True, "band_sigmas": 2.5}))
    assert "expected_band" in site["attributes"] and site["attributes"]["expected_band"] is None
    site, _ = _docs(_req(display={}))
    assert "expected_band" not in site["attributes"]  # unset: the component's default band
