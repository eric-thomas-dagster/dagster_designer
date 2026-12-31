"""Send a project's keys and passwords to Dagster+, the way `dg plus create env` does, and copy those of a deployment to a project's .env, the way
`dg plus pull env` does. Values never go anywhere else."""
import asyncio
import os
import re
import subprocess
import tomllib
from pathlib import Path
from typing import Any

from .dagster_plus_client import SECRET_VALUE_QUERY, SECRETS_QUERY, DagsterPlusError, query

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


def _place(project: Any) -> tuple[Path, set[str]]:
    """The folder here that gets the keys, and the names its steps use. A Dagster+ project has only its sandbox on this computer."""
    from . import mcp_tools
    if not project.is_dagster_plus:
        return mcp_tools.project_service._get_project_dir(project), set(keys_of(project))
    import yaml
    from . import designer_loc_service
    sandbox = designer_loc_service.get_state(project.id)
    if not sandbox.is_scaffolded():
        raise ValueError("The sandbox on this computer isn't set up yet. Try again when it is ready.")
    used: set[str] = set()
    for step in designer_loc_service.list_components(project.id):
        try:
            used |= set().union(*(mcp_tools.env_names(d) for d in yaml.safe_load_all(step["attributes_yaml"])), set())
        except yaml.YAMLError:
            pass
    return sandbox.dir(), used


def _fits(s: dict[str, Any], location: str | None) -> int | None:
    """How well a saved key fits this project, higher first; None when it is another one's, or only for branches. One meant for local use goes
    first, then one for this project alone."""
    at = s.get("locationNames") or []
    if not (s.get("localDeploymentScope") or s.get("fullDeploymentScope")) or (at and location not in at):
        return None
    return 2 * bool(s.get("localDeploymentScope")) + bool(at)


def _best(secrets: list[dict[str, Any]], location: str | None) -> dict[str, dict[str, Any]]:
    best: dict[str, dict[str, Any]] = {}
    for s in secrets:
        fits = _fits(s, location)
        if fits is not None and re.fullmatch(r"[^\s=#'\"]+", s["secretName"]) and (s["secretName"] not in best or fits > _fits(best[s["secretName"]], location)):
            best[s["secretName"]] = s
    return best


async def _with_values(org: str, region: str, token: str, deployment: str) -> list[dict[str, Any]]:
    said = await asyncio.gather(query(org, deployment, token, SECRETS_QUERY, region=region), query(org, deployment, token, SECRET_VALUE_QUERY, region=region))
    names, values = ((d.get("secretsOrError") or {}) for d in said)
    if names.get("secrets") is None or values.get("secrets") is None:
        raise DagsterPlusError(names.get("message") or values.get("message") or "Dagster+ didn't say which keys it has.")
    value = {s["id"]: s.get("secretValue") for s in values["secrets"] if s.get("canViewSecretValue")}
    return [{**s, "value": value.get(s["id"])} for s in names["secrets"]]


async def offered(project: Any, org: str, region: str, token: str, deployment: str) -> list[dict[str, Any]]:
    """What a deployment has for this project, next to what is on this computer: [{name, here, for_local, used, can_view}], without any value.
    `here`: "no", "same" or "other"."""
    from .warehouse_recipe_service import read_env_file
    folder, used = _place(project)
    saved = read_env_file(folder)
    return [{"name": n, "here": "no" if not saved.get(n) else "same" if saved[n] == s["value"] else "other", "for_local": bool(s.get("localDeploymentScope")),
             "used": n in used, "can_view": s["value"] is not None}
            for n, s in sorted(_best(await _with_values(org, region, token, deployment), location_of(project)).items())]


def _keep_out_of_git(folder: Path) -> None:
    """Values from a deployment must never go along with a commit."""
    git = lambda *a: subprocess.run(["git", "-C", str(folder), *a], capture_output=True, timeout=20).returncode  # noqa: E731
    try:
        if git("rev-parse", "--is-inside-work-tree") == 0:
            if git("ls-files", "--error-unmatch", ".env") == 0:
                raise ValueError("This project's .env file is kept in git, so keys copied into it would be shared with everyone who has the repository. Take it out of git first.")
            if git("check-ignore", "-q", ".env") == 0:
                return
    except (OSError, subprocess.TimeoutExpired):
        pass
    ignore = folder / ".gitignore"
    text = ignore.read_text(encoding="utf-8") if ignore.exists() else ""
    if ".env" not in text.split():
        ignore.write_text(text + ("" if not text or text.endswith("\n") else "\n") + ".env\n", encoding="utf-8")


async def bring(project: Any, org: str, region: str, token: str, deployment: str, names: list[str], *, only_missing: bool = False) -> list[str]:
    """Copies these keys of a deployment into the project's .env; the rest of the file stays, with `only_missing` also
    what is here under these names. Gives the names that were copied."""
    from .warehouse_recipe_service import read_env_file, write_env_file
    folder, _ = _place(project)
    best = _best(await _with_values(org, region, token, deployment), location_of(project))
    got = {n: best[n]["value"] for n in dict.fromkeys(names) if n in best and best[n]["value"] is not None}
    if only_missing:
        saved = read_env_file(folder)
        got = {n: v for n, v in got.items() if not saved.get(n)}
    if got:
        _keep_out_of_git(folder)
        write_env_file(folder, read_env_file(folder) | got)
    return list(got)
