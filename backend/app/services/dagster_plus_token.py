"""Which Dagster+ token a project uses, and keeping the signed-in account's token out of project files.

The signed-in account ("Sign in to Dagster+") lives in the environment: DAGSTER_CLOUD_API_TOKEN plus
DAGSTER_CLOUD_ORGANIZATION. On the desktop the shell keeps the token in the OS keychain and hands it to the backend at
launch; in the web app it is saved in the data dir's .env, which is loaded into the environment.

A project connected with that account stores no token of its own: everything that talks to Dagster+ for it reads the
account's token from the environment (`project_token`). A project connected with some other pasted token (another org,
a scoped token) still keeps that token in its project file, as before. A project file that still holds a copy of the
account's token (connected before this change) has it removed the next time the project is opened.
"""
from __future__ import annotations

import os

TOKEN_ENV = "DAGSTER_CLOUD_API_TOKEN"
ORG_ENV = "DAGSTER_CLOUD_ORGANIZATION"


def account_token_for(org: str | None) -> str | None:
    """The signed-in account's token when it belongs to `org` (case-insensitive), else None."""
    token = (os.environ.get(TOKEN_ENV) or "").strip()
    account_org = (os.environ.get(ORG_ENV) or "").strip().lower()
    if not token or not account_org or (org or "").strip().lower() != account_org:
        return None
    return token


def is_account_token(org: str | None, token: str | None) -> bool:
    """True when `token` is the signed-in account's token for `org`, i.e. it needn't be stored with the project."""
    account = account_token_for(org)
    return bool(account and token and token.strip() == account)


def token_to_store(org: str | None, token: str | None) -> str | None:
    """What a project file should hold for a token it was connected with: nothing for the signed-in account's token."""
    token = (token or "").strip() or None
    return None if is_account_token(org, token) else token


def project_token(project) -> str:
    """The token to use for `project`: its own pasted token, else the signed-in account's when the orgs match, else ""."""
    own = (getattr(project, "dagster_plus_token", None) or "").strip()
    if own:
        return own
    return account_token_for(getattr(project, "dagster_plus_org", None)) or ""
