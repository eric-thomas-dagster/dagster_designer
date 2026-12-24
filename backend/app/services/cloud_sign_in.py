"""Letting a project on Dagster+ use a sign-in: a second one, kept in the deployment's own storage and renewed there.

It has to be a second sign-in. Renewing one ends the copy before it, so a sign-in shared by this computer and Dagster+ would
stop working in one of the two.
"""
import json
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from ..core.uv_binary import project_subprocess_env
from . import component_dependencies, library_versions, server_sign_in
from .connections import LookupProblem

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "keep_sign_in.py"
SINCE = "0.10.292"  # before it, Notion can't read a stored sign-in, and one that ran out keeps the project from loading
RENEWER = "mcp_token_refresher"
_OFTEN = [(1440, "0 0 * * *", "once a day"), (720, "0 */12 * * *", "twice a day"), (360, "0 */6 * * *", "every 6 hours"),
          (180, "0 */3 * * *", "every 3 hours"), (60, "0 * * * *", "every hour"), (30, "*/30 * * * *", "every 30 minutes")]


def account(project: Any) -> dict[str, str] | None:
    """The Dagster+ account to use: the project's own, else the signed-in one. With its token, so for the server only."""
    from ..api.dagster_plus_auth import signed_in_account
    from .dagster_plus_token import project_token
    token = project_token(project)
    if getattr(project, "dagster_plus_org", None) and token:
        return {"organization": project.dagster_plus_org, "region": project.dagster_plus_region, "token": token}
    return signed_in_account()


def state_of(attributes: dict[str, Any], folder: Path | None, latest: str | None) -> str:
    """'kept', 'possible', or 'next_update' while no released library can do it."""
    if attributes.get("state_key"):
        return "kept"
    have = library_versions.installed_version(folder) if folder else None
    newest = latest if not have or library_versions.is_newer(latest, have) else have
    return "possible" if newest and not library_versions.is_newer(SINCE, newest) else "next_update"


def prepare(folder: Path, latest: str | None) -> str | None:
    """Brings the project's library up to what this needs. Says what went wrong if it couldn't."""
    if not library_versions.is_newer(SINCE, library_versions.installed_version(folder)):
        return None
    pin = component_dependencies.package_pin(folder)
    if pin:
        return f"This needs dagster-community-components {SINCE} or later, and the project is pinned to {pin}. Upgrade it first."
    ok, why = component_dependencies.upgrade_package(folder, None)
    if not ok:
        return f"The component library couldn't be updated: {why}"
    return f"The component library is too old for this, and {SINCE} isn't out yet." if library_versions.is_newer(SINCE, library_versions.installed_version(folder)) else None


def renewer_of(project: Any, key: str | None) -> Any:
    """The step that renews the sign-in kept under this key."""
    return next((c for c in project.components if key and (c.component_type or "").endswith("McpTokenRefresherComponent")
                 and (c.attributes or {}).get("state_key") == key), None)


def how_often(seconds: float) -> tuple[str, str]:
    """(cron, words): well before it runs out, and no more often than needed, because every renewal is a run."""
    return next(((cron, words) for minutes, cron, words in _OFTEN if minutes * 60 <= seconds * 0.6), ("*/15 * * * *", "every 15 minutes"))


def org_url(organization: str, region: str | None) -> str:
    from .dagster_plus_client import _region_host_suffix
    return f"https://{organization}.{_region_host_suffix(region)}"


def keep(python: Path, project_folder: Path, job: dict[str, Any], to: dict[str, str], deployment: str, key: str) -> tuple[str, str]:
    """Stores the finished sign-in in the deployment and forgets it here. Returns how often it has to be renewed."""
    folder = Path(server_sign_in.folder_of(job["id"])).expanduser()
    tokens = json.loads((folder / "tokens.json").read_text(encoding="utf-8"))
    request = {"url": org_url(to["organization"], to["region"]), "organization": to["organization"], "token": to["token"], "deployment": deployment,
               "folder": str(folder), "key": key, "server": job["url"]}
    try:
        done = subprocess.run([str(python), str(SCRIPT)], cwd=str(project_folder), env=project_subprocess_env(project_folder), input=json.dumps(request),
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired as e:
        raise LookupProblem("Dagster+ didn't answer in time. Try again.") from e
    line = next((x for x in reversed(done.stdout.splitlines()) if x.startswith("@@DONE ")), None)
    answer = json.loads(line[7:]) if line else {"error": "The upload couldn't be started."}
    if answer.get("status") in (401, 403):
        raise LookupProblem(f"Your Dagster+ account may not store things in {deployment}. Ask someone who can edit it.")
    if "error" in answer:
        raise LookupProblem(f"The sign-in couldn't be saved to Dagster+: {answer['error']}")
    shutil.rmtree(folder, ignore_errors=True)
    return how_often(tokens.get("expires_at", 0) - time.time())
