"""API endpoints for environment variable management."""

import re
from pathlib import Path
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..core.config import settings
from ..services.project_service import project_service
from ..services.dagster_plus_client import (
    query as dagster_plus_query,
    SECRETS_QUERY,
    SECRET_VALUE_QUERY,
    CREATE_SECRET_MUTATION,
    UPDATE_SECRET_MUTATION,
    DELETE_SECRET_MUTATION,
    DagsterPlusError,
)
from ..services.dagster_plus_token import project_token as project_dagster_plus_token

from ..services.warehouse_recipe_service import read_env_file, write_env_file

router = APIRouter(prefix="/env", tags=["env"])


class EnvVariable(BaseModel):
    """Environment variable model."""
    key: str
    value: str
    is_sensitive: bool = False


class CloudSecretScopes(BaseModel):
    """Mirrors Dagster+'s SecretScopesInput -- the granularity the user
    asked for (deployment / branch / local), distinct from `location_names`
    below which further restricts to specific code locations within
    whichever of these scopes is chosen."""
    full_deployment_scope: bool = False
    all_branch_deployments_scope: bool = False
    specific_branch_deployment_scope: str | None = None
    local_deployment_scope: bool = False


class CloudEnvVariable(EnvVariable):
    """A Dagster+ secret -- extends EnvVariable (same key/value/is_sensitive
    shape the frontend's table already renders) with the scope info that's
    meaningless for local .env vars but core to how Dagster+ secrets work."""
    id: str
    scopes: CloudSecretScopes
    location_names: list[str] = []
    can_edit: bool = True
    can_view: bool = True


class SaveCloudSecretRequest(BaseModel):
    key: str
    # None when changing one: the value it has stays.
    value: str | None = None
    scopes: CloudSecretScopes
    location_names: list[str] = []


class EnvVarsResponse(BaseModel):
    """Response model for environment variables."""
    variables: list[EnvVariable]


class EnvVarsUpdate(BaseModel):
    """Request model for updating environment variables."""
    variables: list[EnvVariable]


# List of keywords that indicate a sensitive variable
SENSITIVE_KEYWORDS = [
    "password", "secret", "key", "token", "api_key", "apikey",
    "auth", "credential", "private", "passphrase", "salt"
]


def is_sensitive_variable(key: str) -> bool:
    """Check if a variable key indicates sensitive data."""
    key_lower = key.lower()
    return any(keyword in key_lower for keyword in SENSITIVE_KEYWORDS)


@router.get("/{project_id}")
async def get_env_vars(project_id: str) -> EnvVarsResponse:
    """
    Get environment variables for a project.

    Args:
        project_id: Project ID

    Returns:
        List of environment variables
    """
    # Get project path
    project_file = (settings.projects_dir / f"{project_id}.json").resolve()
    if not project_file.exists():
        raise HTTPException(status_code=404, detail=f"Project {project_id} not found")

    # Read project metadata to get directory name
    import json
    with open(project_file, 'r') as f:
        project_data = json.load(f)

    directory_name = project_data.get("directory_name", project_id)
    project_path = (settings.projects_dir / directory_name).resolve()

    if not project_path.exists():
        raise HTTPException(status_code=404, detail=f"Project directory not found")

    # Read .env file
    env_file = project_path / ".env"
    variables = []

    if env_file.exists():
        try:
            variables = [EnvVariable(key=k, value=v, is_sensitive=is_sensitive_variable(k))
                         for k, v in read_env_file(env_file.parent).items()]
        except Exception as e:
            raise HTTPException(
                status_code=500,
                detail=f"Failed to read .env file: {str(e)}"
            )

    return EnvVarsResponse(variables=variables)


@router.put("/{project_id}")
async def update_env_vars(project_id: str, update: EnvVarsUpdate):
    """
    Update environment variables for a project.

    Args:
        project_id: Project ID
        update: Updated environment variables

    Returns:
        Success message
    """
    # Get project path
    project_file = (settings.projects_dir / f"{project_id}.json").resolve()
    if not project_file.exists():
        raise HTTPException(status_code=404, detail=f"Project {project_id} not found")

    # Read project metadata to get directory name
    import json
    with open(project_file, 'r') as f:
        project_data = json.load(f)

    directory_name = project_data.get("directory_name", project_id)
    project_path = (settings.projects_dir / directory_name).resolve()

    if not project_path.exists():
        raise HTTPException(status_code=404, detail=f"Project directory not found")

    names = [var.key.strip() for var in update.variables]
    if bad := [n for n in names if not re.fullmatch(r"[^\s=#'\"]+", n)]:  # these would spoil the lines after it
        raise HTTPException(status_code=400, detail=f"'{bad[0]}' can't be a name. Use letters, numbers and _.")

    # Write .env file
    env_file = project_path / ".env"

    try:
        write_env_file(project_path, dict(zip(names, (var.value for var in update.variables))))

        return {"message": "Environment variables updated successfully"}

    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to write .env file: {str(e)}"
        )


class DagsterPlusScope(BaseModel):
    """Which deployment, and optionally which code location."""
    deployment: str | None = None
    code_location: str | None = None


def _dagster_plus_creds(project, deployment: str | None = None) -> tuple[str, str, str, str]:
    """Organization, deployment, token, region: a Dagster+ project's own, else a deployment of the signed-in account."""
    if not project.is_dagster_plus:
        from .dagster_plus_auth import signed_in_account
        account = signed_in_account()
        if not account or not deployment:
            raise HTTPException(status_code=400, detail="Sign in to Dagster+ first.")
        return account["organization"], deployment, account["token"], account["region"]
    return (
        project.dagster_plus_org or "",
        project.dagster_plus_deployment or "",
        project_dagster_plus_token(project),
        project.dagster_plus_region,
    )


async def _fetch_cloud_secrets(project, code_location: str | None, deployment: str | None = None) -> list[CloudEnvVariable]:
    """The saved keys of a deployment and where each applies, without their values."""
    org, deployment, token, region = _dagster_plus_creds(project, deployment)
    try:
        data = await dagster_plus_query(org, deployment, token, SECRETS_QUERY, region=region)
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch secrets from Dagster+: {e}")
    result = data.get("secretsOrError") or {}
    if result.get("__typename") != "Secrets":
        raise HTTPException(status_code=502, detail=result.get("message") or "Dagster+ returned an unexpected response for secrets.")
    out: list[CloudEnvVariable] = []
    for s in (result.get("secrets") or []):
        locations = s.get("locationNames") or []
        # Deployment-wide secrets apply everywhere; location-scoped ones
        # only to their listed code location(s). No code_location filter
        # (deployment-level view) shows everything.
        if code_location and not s.get("fullDeploymentScope") and code_location not in locations:
            continue
        out.append(CloudEnvVariable(
            key=s.get("secretName", ""),
            value="",
            is_sensitive=True,
            id=s.get("id", ""),
            scopes=CloudSecretScopes(
                full_deployment_scope=bool(s.get("fullDeploymentScope")),
                all_branch_deployments_scope=bool(s.get("allBranchDeploymentsScope")),
                specific_branch_deployment_scope=s.get("specificBranchDeploymentScope"),
                local_deployment_scope=bool(s.get("localDeploymentScope")),
            ),
            location_names=locations,
            can_edit=bool(s.get("canEditSecret", True)),
            can_view=bool(s.get("canViewSecretValue")),
        ))
    return out


async def _cloud_secret_value(project, secret_id: str, deployment: str | None = None) -> str:
    org, deployment, token, region = _dagster_plus_creds(project, deployment)
    try:
        found = (await dagster_plus_query(org, deployment, token, SECRET_VALUE_QUERY, region=region)).get("secretsOrError") or {}
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Dagster+ didn't answer: {e}")
    secret = next((x for x in found.get("secrets") or [] if x["id"] == secret_id), None)
    if not secret:
        raise HTTPException(status_code=404, detail=found.get("message") or "That key isn't there any more.")
    if not secret.get("canViewSecretValue"):
        raise HTTPException(status_code=403, detail="You don't have permission to see this value.")
    return secret.get("secretValue") or ""


def _scopes_to_graphql_input(scopes: CloudSecretScopes) -> dict:
    return {
        "fullDeploymentScope": scopes.full_deployment_scope,
        "allBranchDeploymentsScope": scopes.all_branch_deployments_scope,
        "specificBranchDeploymentScope": scopes.specific_branch_deployment_scope,
        "localDeploymentScope": scopes.local_deployment_scope,
    }


async def _create_cloud_secret(project, req: SaveCloudSecretRequest, deployment: str | None = None) -> None:
    if req.value is None:
        raise HTTPException(status_code=400, detail="Give the key a value.")
    org, deployment, token, region = _dagster_plus_creds(project, deployment)
    try:
        data = await dagster_plus_query(
            org, deployment, token, CREATE_SECRET_MUTATION,
            variables={
                "name": req.key,
                "value": req.value,
                "scopes": _scopes_to_graphql_input(req.scopes),
                "locationNames": req.location_names or None,
            },
            region=region,
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to create secret: {e}")
    result = data.get("createSecret") or {}
    if result.get("__typename") == "CreateOrUpdateSecretSuccess":
        return
    raise HTTPException(status_code=400, detail=result.get("message") or "Failed to create secret.")


async def _update_cloud_secret(project, secret_id: str, req: SaveCloudSecretRequest, deployment: str | None = None) -> None:
    # Dagster+ wants the value with every change, also one of where the key applies.
    value = req.value if req.value is not None else await _cloud_secret_value(project, secret_id, deployment)
    org, deployment, token, region = _dagster_plus_creds(project, deployment)
    try:
        data = await dagster_plus_query(
            org, deployment, token, UPDATE_SECRET_MUTATION,
            variables={
                "id": secret_id,
                "name": req.key,
                "value": value,
                "scopes": _scopes_to_graphql_input(req.scopes),
                "locationNames": req.location_names or None,
            },
            region=region,
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to update secret: {e}")
    result = data.get("updateSecret") or {}
    if result.get("__typename") == "CreateOrUpdateSecretSuccess":
        return
    raise HTTPException(status_code=400, detail=result.get("message") or "Failed to update secret.")


async def _delete_cloud_secret(project, secret_id: str, deployment: str | None = None) -> None:
    org, deployment, token, region = _dagster_plus_creds(project, deployment)
    try:
        data = await dagster_plus_query(
            org, deployment, token, DELETE_SECRET_MUTATION, variables={"id": secret_id},
            region=region,
        )
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=f"Failed to delete secret: {e}")
    result = data.get("deleteSecret") or {}
    if result.get("__typename") == "DeleteSecretSuccess":
        return
    raise HTTPException(status_code=400, detail=result.get("message") or "Failed to delete secret.")


def _any_project(project_id: str):
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


@router.get("/{project_id}/dagster-plus-scope")
async def get_dagster_plus_scope(project_id: str):
    """The Dagster+ deployments whose env vars can be managed from this project: the one it is connected to, or for a project
    on this computer, those of the signed-in account."""
    project = _any_project(project_id)
    if project.is_dagster_plus:
        names = [project.dagster_plus_deployment] if project.dagster_plus_deployment else []
        return {"deployments": names, "authenticated": bool(names), "sends_from_here": False}
    from .dagster_plus_auth import session
    account = await session(check=True)
    return {"deployments": account.deployments, "authenticated": account.signed_in, "sends_from_here": True, "error": account.error}


@router.post("/{project_id}/scoped-fetch")
async def scoped_fetch_from_plus(project_id: str, scope: DagsterPlusScope):
    """The env vars of one deployment, without touching the local .env."""
    return {"variables": await _fetch_cloud_secrets(_any_project(project_id), scope.code_location, scope.deployment)}


class SendKeysRequest(BaseModel):
    deployment: str
    location_name: str
    # Blank = the signed-in account.
    organization: str = ""
    region: str = "us"
    api_token: str = ""


@router.get("/{project_id}/keys")
async def project_keys(project_id: str, deployment: str = "", location_name: str = ""):
    """The names of the keys this project uses and whether they are filled in here; never the values. With a deployment of the
    signed-in account, also which of them are there already (`there`; null when Dagster+ won't tell)."""
    from ..services import plus_keys
    from ..services.dagster_plus_token import account_token_for
    from .dagster_plus_auth import signed_in_account
    project = _any_project(project_id)
    account = signed_in_account() if deployment else None
    token = account_token_for(account["organization"]) if account else None
    there = await plus_keys.already_there(project, account["organization"], account["region"], token, deployment, location_name) if token else None
    return {"there": there, "keys": [{"name": n, "filled_in": bool(v)} for n, v in plus_keys.keys_of(project).items()], "location_name": plus_keys.location_of(project)}


@router.post("/{project_id}/send-keys")
async def send_keys(project_id: str, request: SendKeysRequest):
    """Put this project's keys in Dagster+, for its own code location. Keys that are there already stay as they are."""
    from ..services import plus_keys
    from ..services.dagster_plus_token import account_token_for
    from .dagster_plus_auth import signed_in_account
    project = _any_project(project_id)
    account = signed_in_account() or {}
    org = request.organization.strip() or account.get("organization") or ""
    token = request.api_token.strip() or account_token_for(org)
    if not token:
        raise HTTPException(status_code=400, detail="Sign in to Dagster+ first.")
    region = request.region if request.organization.strip() else account["region"]
    return await plus_keys.send(project, org, region, token, request.deployment.strip(), request.location_name.strip())


class BringKeysRequest(BaseModel):
    deployment: str
    names: list[str]
    only_missing: bool = False  # leave alone what this project has already


def _here(project_id: str, deployment: str):
    """The project, and how to ask the deployment. Of a Dagster+ project it's the sandbox on this computer that gets the keys."""
    project = _any_project(project_id)
    org, deployment, token, region = _dagster_plus_creds(project, deployment)
    return project, org, region, token, deployment


@router.get("/{project_id}/bring-keys")
async def keys_to_bring(project_id: str, deployment: str):
    """The keys of a deployment this project could have here too, and which it has already. Never the values."""
    from ..services import plus_keys
    try:
        return {"keys": await plus_keys.offered(*_here(project_id, deployment))}
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/bring-keys")
async def bring_keys(project_id: str, request: BringKeysRequest):
    """Copy the named keys of a deployment into this project's .env."""
    from ..services import plus_keys
    try:
        return {"copied": await plus_keys.bring(*_here(project_id, request.deployment), request.names, only_missing=request.only_missing)}
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.post("/{project_id}/cloud-secrets/{secret_id}/value")
async def see_cloud_secret(project_id: str, secret_id: str, deployment: str | None = None):
    """The value of one key, for somebody who pressed the eye."""
    return {"value": await _cloud_secret_value(_any_project(project_id), secret_id, deployment)}


@router.post("/{project_id}/cloud-secrets")
async def create_cloud_secret(project_id: str, request: SaveCloudSecretRequest, deployment: str | None = None):
    """Create a new Dagster+ secret with an explicit scope (deployment /
    branch / local, optionally restricted to specific code locations) --
    see CloudSecretScopes. Returns the full refreshed deployment-wide list
    so the UI stays in sync with whatever Dagster+ actually stored."""
    project = _any_project(project_id)
    await _create_cloud_secret(project, request, deployment)
    return {"variables": await _fetch_cloud_secrets(project, None, deployment)}


@router.put("/{project_id}/cloud-secrets/{secret_id}")
async def update_cloud_secret(project_id: str, secret_id: str, request: SaveCloudSecretRequest, deployment: str | None = None):
    """Updates value AND scope -- Dagster+'s mutation requires both even
    for a pure value change, so the frontend always resubmits the secret's
    current scope unless the user explicitly changed it."""
    project = _any_project(project_id)
    await _update_cloud_secret(project, secret_id, request, deployment)
    return {"variables": await _fetch_cloud_secrets(project, None, deployment)}


@router.delete("/{project_id}/cloud-secrets/{secret_id}")
async def delete_cloud_secret(project_id: str, secret_id: str, deployment: str | None = None):
    project = _any_project(project_id)
    await _delete_cloud_secret(project, secret_id, deployment)
    return {"variables": await _fetch_cloud_secrets(project, None, deployment)}
