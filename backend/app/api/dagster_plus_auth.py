"""Signing in to Dagster+ through the browser (see services/dagster_plus_login.py for the protocol).

The signed-in account lives in the environment, like the AI keys:
  * DAGSTER_CLOUD_API_TOKEN   the user token (the name the Dagster+ CLIs use). On the desktop the shell keeps it in the
                              OS keychain and hands it to the backend at launch; elsewhere it is saved in the data dir's .env.
  * DAGSTER_CLOUD_ORGANIZATION, DAGSTER_PLUS_REGION   who and where; not secrets, always saved in .env.

The token is never returned by any endpoint except `/finish`, once, so the desktop app can put it in the keychain.
"""
from __future__ import annotations

import os

from dotenv import set_key, unset_key
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..core.config import settings
from ..services.dagster_plus_login import login_manager

router = APIRouter(prefix="/dagster-plus/auth", tags=["dagster-plus-auth"])

TOKEN_ENV = "DAGSTER_CLOUD_API_TOKEN"
ORG_ENV = "DAGSTER_CLOUD_ORGANIZATION"
REGION_ENV = "DAGSTER_PLUS_REGION"


def _env_path():
    return settings.data_dir / ".env"


def _save(name: str, value: str | None) -> None:
    path = _env_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.touch(exist_ok=True)
    if value:
        set_key(str(path), name, value)
    else:
        unset_key(str(path), name)


def signed_in_account() -> dict | None:
    """The signed-in Dagster+ account, token included, for server-side use only; None when nobody is signed in."""
    token = (os.environ.get(TOKEN_ENV) or "").strip()
    org = (os.environ.get(ORG_ENV) or "").strip()
    if not token or not org:
        return None
    return {"organization": org, "region": (os.environ.get(REGION_ENV) or "us").strip().lower() or "us", "token": token}


class StartRequest(BaseModel):
    region: str = "us"


class StartResponse(BaseModel):
    login_id: str
    url: str


class StatusResponse(BaseModel):
    status: str  # pending | done | error | expired | cancelled | unknown
    organization: str | None = None
    error: str | None = None


class FinishRequest(BaseModel):
    # False = keep the token only in the running backend (the desktop app has just put it in the keychain).
    persist: bool = True


class FinishResponse(BaseModel):
    organization: str
    region: str
    # Present only so the desktop app can store it in the OS keychain. Never shown, never logged.
    token: str


class SessionResponse(BaseModel):
    signed_in: bool
    organization: str | None = None
    region: str | None = None
    deployments: list[str] = []
    error: str | None = None


@router.post("/start", response_model=StartResponse)
async def start_login(request: StartRequest) -> StartResponse:
    """Start a browser sign-in: returns the Dagster+ page for the frontend to open in the system browser."""
    attempt = login_manager.start(request.region)
    return StartResponse(login_id=attempt.id, url=attempt.url)


@router.get("/login/{login_id}", response_model=StatusResponse)
async def login_status(login_id: str) -> StatusResponse:
    attempt = login_manager.get(login_id)
    if not attempt:
        return StatusResponse(status="unknown")
    return StatusResponse(status=attempt.status, organization=attempt.organization, error=attempt.error)


@router.post("/login/{login_id}/finish", response_model=FinishResponse)
async def finish_login(login_id: str, request: FinishRequest) -> FinishResponse:
    """Make the finished sign-in the signed-in account. Works once per sign-in."""
    attempt = login_manager.claim(login_id)
    if not attempt or not attempt.token or not attempt.organization:
        raise HTTPException(status_code=409, detail="This sign-in isn't finished, or was already used.")
    token, org, region = attempt.token, attempt.organization, attempt.region
    attempt.token = None
    os.environ[TOKEN_ENV] = token
    os.environ[ORG_ENV] = org
    os.environ[REGION_ENV] = region
    _save(ORG_ENV, org)
    _save(REGION_ENV, region)
    # Always drop a token an earlier sign-in left in .env; write the new one only when asked to.
    _save(TOKEN_ENV, token if request.persist else None)
    return FinishResponse(organization=org, region=region, token=token)


@router.post("/persist", response_model=SessionResponse)
async def persist_token() -> SessionResponse:
    """Save the running backend's token to .env (when the keychain couldn't take it)."""
    account = signed_in_account()
    if not account:
        raise HTTPException(status_code=400, detail="Not signed in to Dagster+.")
    _save(TOKEN_ENV, account["token"])
    return SessionResponse(signed_in=True, organization=account["organization"], region=account["region"])


@router.post("/login/{login_id}/cancel")
async def cancel_login(login_id: str) -> dict:
    login_manager.cancel(login_id)
    return {"ok": True}


@router.get("/session", response_model=SessionResponse)
async def session(check: bool = False) -> SessionResponse:
    """Who is signed in. With `check=true`, also asks Dagster+ for the org's deployments, which proves the token works."""
    account = signed_in_account()
    if not account:
        return SessionResponse(signed_in=False)
    out = SessionResponse(signed_in=True, organization=account["organization"], region=account["region"])
    if check:
        from ..services.dagster_plus_client import DEPLOYMENTS_QUERY, DagsterPlusError, query

        try:
            data = await query(account["organization"], "", account["token"], DEPLOYMENTS_QUERY, region=account["region"])
            out.deployments = [d.get("deploymentName") for d in (data.get("fullDeployments") or []) if d.get("deploymentName")]
        except DagsterPlusError as e:
            out.error = str(e).replace(account["token"], "***")
        except Exception as e:
            out.error = type(e).__name__
    return out


@router.post("/logout", response_model=SessionResponse)
async def logout() -> SessionResponse:
    for name in (TOKEN_ENV, ORG_ENV, REGION_ENV):
        os.environ.pop(name, None)
        _save(name, None)
    return SessionResponse(signed_in=False)


# ---- Reuse the sign-in `dg plus login` (or `dagster-cloud config setup`) already saved on this computer ----

class CliSignInResponse(BaseModel):
    available: bool
    organization: str | None = None
    region: str | None = None


def _cli_config():
    """The Dagster+ sign-in dg / dagster-cloud saved (~/.dg.toml or ~/.dagster_cloud_cli/config), or None."""
    try:
        from dagster_shared.plus.config import DagsterPlusCliConfig
        if not DagsterPlusCliConfig.exists():
            return None
        cfg = DagsterPlusCliConfig.get()
    except Exception:
        return None
    if not (cfg.organization and cfg.user_token):
        return None
    region = "eu" if "eu.dagster.cloud" in (cfg.url or "") else "us"
    return cfg.organization, region, cfg.user_token


@router.get("/cli", response_model=CliSignInResponse)
async def cli_sign_in() -> CliSignInResponse:
    """Whether dg is signed in on this computer, and as which org. Never returns the token."""
    found = _cli_config()
    if not found:
        return CliSignInResponse(available=False)
    return CliSignInResponse(available=True, organization=found[0], region=found[1])


@router.post("/cli/use", response_model=FinishResponse)
async def use_cli_sign_in(request: FinishRequest) -> FinishResponse:
    """Make dg's saved sign-in the signed-in account, exactly as finishing a browser sign-in does."""
    found = _cli_config()
    if not found:
        raise HTTPException(status_code=404, detail="dg isn't signed in to Dagster+ on this computer. Run `dg plus login`, or sign in here.")
    org, region, token = found
    os.environ[TOKEN_ENV] = token
    os.environ[ORG_ENV] = org
    os.environ[REGION_ENV] = region
    _save(ORG_ENV, org)
    _save(REGION_ENV, region)
    _save(TOKEN_ENV, token if request.persist else None)
    return FinishResponse(organization=org, region=region, token=token)
