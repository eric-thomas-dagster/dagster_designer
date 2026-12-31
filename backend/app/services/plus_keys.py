"""Send a project's keys and passwords to Dagster+, the way `dg plus create env` does. Values never go anywhere else."""
import os
import tomllib
from typing import Any

from .dagster_plus_client import SECRETS_QUERY, DagsterPlusError, query

SEND_KEY = """
mutation CreateOrUpdateSecretForScopes($secretName: String!, $secretValue: String!, $scopes: SecretScopesInput!, $locationName: String) {
  createOrUpdateSecretForScopes(secretName: $secretName, secretValue: $secretValue, scopes: $scopes, locationName: $locationName) {
    __typename
    ... on SecretAlreadyExistsError { message }
    ... on TooManySecretsError { message }
    ... on InvalidSecretInputError { message }
    ... on UnauthorizedError { message }
    ... on PythonError { message }
  }
}
"""


def keys_of(project: Any) -> dict[str, str]:
    """The keys the project's steps name, with their values on this computer; "" for one nobody filled in."""
    from . import mcp_tools
    from .warehouse_recipe_service import read_env_file
    saved = read_env_file(mcp_tools.project_service._get_project_dir(project))
    return {s["name"]: saved.get(s["name"]) or os.environ.get(s["name"]) or "" for s in mcp_tools._secrets(project)}


def location_of(project: Any) -> str | None:
    """What the project is called on Dagster+, once it has been published."""
    from . import mcp_tools
    try:
        settings = tomllib.loads((mcp_tools.project_service._get_project_dir(project) / "pyproject.toml").read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return None
    return settings.get("tool", {}).get("dg", {}).get("project", {}).get("code_location_name")


async def _there(org: str, region: str, token: str, deployment: str, location: str) -> set[str] | None:
    """The names this code location can already read; None when Dagster+ won't tell."""
    try:
        found = (await query(org, deployment, token, SECRETS_QUERY, region=region)).get("secretsOrError") or {}
    except DagsterPlusError:
        return None
    if found.get("__typename") != "Secrets":
        return None
    return {s["secretName"] for s in found.get("secrets") or []
            if s.get("fullDeploymentScope") and (not s.get("locationNames") or location in s["locationNames"])}


async def already_there(project: Any, org: str, region: str, token: str, deployment: str, location: str) -> list[str] | None:
    """The project's keys that Dagster+ has already, by name."""
    there = await _there(org, region, token, deployment, location)
    return None if there is None else sorted(there & set(keys_of(project)))


async def send(project: Any, org: str, region: str, token: str, deployment: str, location: str, *, wanted: bool = True) -> dict[str, Any]:
    """Give one code location of a full deployment the project's keys. One that is there already stays as it is: somebody may
    have put another value there on purpose. `still_needed` are the ones a person has to add; not `wanted` only finds those out."""
    keys = keys_of(project)
    there = await _there(org, region, token, deployment, location) if keys else set()
    out: dict[str, Any] = {"sent": [], "kept": sorted(set(keys) & (there or set())), "still_needed": [], "problem": None}
    for name, value in keys.items():
        if name in out["kept"]:
            continue
        if not wanted or not value:
            out["still_needed"].append(name)
            continue
        if there is None:
            # Without knowing what is there, sending could replace a value that somebody chose.
            out["still_needed"].append(name)
            out["problem"] = "Dagster+ didn't say which keys it has already, so none were sent. You may not have permission to manage them."
            continue
        try:
            said = (await query(org, deployment, token, SEND_KEY, {
                "secretName": name, "secretValue": value, "locationName": location,
                "scopes": {"fullDeploymentScope": True, "allBranchDeploymentsScope": False, "localDeploymentScope": False},
            }, region=region)).get("createOrUpdateSecretForScopes") or {}
            problem = None if said.get("__typename") == "CreateOrUpdateSecretSuccess" else said.get("message") or "Dagster+ didn't take it."
        except DagsterPlusError as e:
            problem = str(e)
        if problem:
            out["still_needed"].append(name)
            for hidden in (token, *filter(None, keys.values())):
                problem = problem.replace(hidden, "***")
            out["problem"] = problem
        else:
            out["sent"].append(name)
    return out
