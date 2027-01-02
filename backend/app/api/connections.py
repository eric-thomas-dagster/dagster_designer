"""The Connections page: a project's shared accounts and databases, whether each works, and copying one from another project."""
import asyncio
import re
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from ..services import agent_tools, cloud_sign_in, component_dependencies, connection_form, connections, google_app, key_help, library_versions, plus_change, server_sign_in, table_notes, web_service_tools
from ..services.mcp_tools import env_names
from ..services.project_service import project_service
from ..services.warehouse_recipe_service import read_env_file
from ..services.local_only import local_only

router = APIRouter(prefix="/connections", tags=["connections"])


def _project(project_id: str):
    project = project_service.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="That project isn't there any more.")
    return project


def _step(project, step: str):
    found = next((c for c in project.components if c.id == step and connections.is_connection(c)), None)
    if found is None:
        raise HTTPException(status_code=404, detail="That connection isn't there any more.")
    return found


async def _server(project, step: str):
    types = await agent_tools.server_types()
    found = next((c for c in project.components if c.id == step and agent_tools.is_server(c, types)), None)
    if found is None:
        raise HTTPException(status_code=404, detail="That server isn't there any more.")
    return found


async def _describe(project) -> list[dict[str, Any]]:
    await connections.learn_default_keys(project)
    saved = read_env_file(project_service._get_project_dir(project))
    by_step = {c.id: c for c in project.components}
    out = []
    servers = await agent_tools.server_types()
    for row in connections.in_project(project):
        c = by_step[row["step"]]
        if agent_tools.is_server(c, servers):
            continue  # listed with the tools for agents
        out.append({
            **row, "component_type": c.component_type, "service": connections.title_of(c),
            "keys": [{"name": n, "filled_in": bool(connections.has_value(saved, n))} for n in sorted(env_names(c.attributes))],
            "can_test": connections.test_with(c) is not None,
            "catalog_id": (await connections.catalog_entry(c) or {}).get("id"),
        })
    return out


@router.get("/{project_id}")
async def list_connections(project_id: str) -> dict[str, Any]:
    return {"connections": await _describe(_project(project_id))}


@router.get("/{project_id}/live")
async def live_connections(project_id: str) -> dict[str, Any]:
    """What a Dagster+ deployment connects to."""
    from ..services import live_resources
    from ..services.dagster_plus_client import SECRETS_QUERY, DagsterPlusError, query
    from ..services.dagster_plus_token import project_token
    from ..services.genie_service import fetch_manifest
    project = _project(project_id)
    if not project.is_dagster_plus:
        raise HTTPException(status_code=400, detail="This project isn't on Dagster+.")
    where = (project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project))
    found, keys, catalog = await asyncio.gather(
        query(*where, live_resources.CONNECTIONS_QUERY, region=project.dagster_plus_region),
        query(*where, SECRETS_QUERY, region=project.dagster_plus_region), fetch_manifest(), return_exceptions=True)
    if isinstance(found, BaseException):
        if not isinstance(found, DagsterPlusError):
            raise found
        raise HTTPException(status_code=502, detail=f"Dagster+ didn't answer: {found}")
    said = found.get("repositoriesOrError") or {}
    if said.get("__typename") != "RepositoryConnection":
        raise HTTPException(status_code=502, detail=said.get("message") or "Dagster+ didn't say what this deployment connects to.")
    secrets = None if isinstance(keys, BaseException) else (keys.get("secretsOrError") or {}).get("secrets")
    names = {} if isinstance(catalog, BaseException) else live_resources.service_names(catalog)
    return {"connections": live_resources.connections(found, secrets, names)}


LiveKind = Literal["connection", "asset", "check", "schedule", "sensor", "job"]


class LiveThing(BaseModel):
    code_location: str
    name: str
    kind: LiveKind = "connection"
    asset: str = ""  # a check's


class LiveChange(LiveThing):
    attributes: dict[str, Any]


def _on_plus(project_id: str) -> Any:
    project = _project(project_id)
    if not project.is_dagster_plus:
        raise HTTPException(status_code=400, detail="This project isn't on Dagster+.")
    return project


@router.get("/{project_id}/live/settings")
async def live_settings(project_id: str, code_location: str, name: str, kind: LiveKind = "connection", asset: str = "") -> dict[str, Any]:
    """What its repository says about something live, to change it or take it out."""
    from ..services import connection_change
    from ..services.dagster_plus_client import DagsterPlusError
    try:
        now = await connection_change.look(_on_plus(project_id), code_location, name, kind, asset)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {k: now[k] for k in ("component", "type", "attributes", "url", "repository", "used_by", "together", "path")}


@router.post("/{project_id}/live/draft")
async def draft_live(project_id: str, body: LiveChange) -> dict[str, Any]:
    """Keeps the change as a draft. Its pull request is only opened when the person says so."""
    from ..services import connection_change
    from ..services.dagster_plus_client import DagsterPlusError
    from .drafts import _no_secrets
    project = _on_plus(project_id)
    _no_secrets(body.attributes)
    try:
        new = await connection_change.draft(project, body.code_location, body.name, body.attributes, body.kind, body.asset)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    return _keep(project, body, new, f"Change {'the connection ' if body.kind == 'connection' else ''}{body.name}")


@router.post("/{project_id}/live/removal")
async def remove_live(project_id: str, body: LiveThing) -> dict[str, Any]:
    """Keeps taking it out as a draft, like a change."""
    from ..services import connection_change
    from ..services.dagster_plus_client import DagsterPlusError
    project = _on_plus(project_id)
    try:
        new = await connection_change.removal(project, body.code_location, body.name, body.kind, body.asset)
    except (plus_change.ChangeError, DagsterPlusError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    return _keep(project, body, new, f"Remove {body.name}")


def _keep(project: Any, thing: LiveThing, new: dict[str, Any], title: str) -> dict[str, Any]:
    from ..services import drafts_service
    return drafts_service.create_draft(
        project_id=project.id, location_name=thing.code_location, deployment_name=project.dagster_plus_deployment, component_type=new["type"], component_id=thing.name,
        title=title, attributes=new["difference"], edit=new["edit"]).model_dump()


@router.get("/{project_id}/keys")
async def saved_keys(project_id: str) -> dict[str, Any]:
    """The names of the project's saved keys, never their values. On Dagster+, the ones its code can read there."""
    project = _project(project_id)
    if project.is_dagster_plus:
        from ..services.dagster_plus_client import SECRETS_QUERY, DagsterPlusError, query
        from ..services.dagster_plus_token import project_token
        try:
            said = (await query(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project), SECRETS_QUERY,
                                region=project.dagster_plus_region)).get("secretsOrError") or {}
        except DagsterPlusError as e:
            raise HTTPException(status_code=502, detail=f"Dagster+ didn't say which keys are saved: {e}")
        return {"keys": [{"name": n, "filled_in": True} for n in sorted({s["secretName"] for s in said.get("secrets") or []})]}
    saved = read_env_file(project_service._get_project_dir(project))
    return {"keys": [{"name": n, "filled_in": connections.has_value(saved, n)} for n in sorted(saved)]}


class NewKeyRequest(BaseModel):
    component_type: str = ""
    field: str = ""
    value: str
    name: str | None = None  # the very name it is kept under, for a key that something else reads


@router.post("/{project_id}/keys")
async def keep_key(project_id: str, request: NewKeyRequest) -> dict[str, Any]:
    try:
        if request.name:
            connections.save_key(project_service._get_project_dir(_project(project_id)), request.name, connections.one_line(request.value.strip()))
            return {"name": request.name}
        return {"name": connection_form.keep_secret(project_service._get_project_dir(_project(project_id)), request.component_type,
                                                    request.field, request.value)}
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.get("/{project_id}/values")
async def values_to_pick(project_id: str, what: str, connection: str, inside: str | None = None, search: str | None = None) -> dict[str, Any]:
    """The real names and ids behind a connection, so nobody has to type a channel's id: {values, found}, or {error}."""
    project = _project(project_id)
    if what not in connections.KINDS:
        raise HTTPException(status_code=400, detail=f"There is no list of {what}.")
    if getattr(project, "is_dagster_plus", False) and (service := connections.SERVICES.get(what)):
        # A live connection's key stays on Dagster+. One with the same name on this computer does as well.
        connection = connections.key_here(project, service) or ""
        if not connection:
            return {"values": [], "found": 0, "error": "This connection’s key is only on Dagster+, so the list can’t be shown here."}
    try:
        found = await connections.look_up(project, what, connection=connection, inside=inside, search=search)
    except connections.LookupProblem as e:
        return {"values": [], "found": 0, "error": str(e)}
    return {"values": found["values"], "found": found["found"]}


class KeyRequest(BaseModel):
    name: str
    value: str


@router.post("/{project_id}/{step}/key")
async def save_key(project_id: str, step: str, request: KeyRequest) -> dict[str, Any]:
    project = _project(project_id)
    if request.name not in env_names(_step(project, step).attributes):
        raise HTTPException(status_code=400, detail=f"This connection doesn't use a key called {request.name}.")
    try:
        connections.save_key(project_service._get_project_dir(project), request.name, connections.one_line(request.value.strip()))
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return {"saved": True}


@router.post("/{project_id}/{step}/test")
async def test_connection(project_id: str, step: str) -> dict[str, Any]:
    project = _project(project_id)
    what = connections.test_with(_step(project, step))
    if what is None:
        raise HTTPException(status_code=400, detail="This kind of connection can't be tried from here. Run a step that uses it.")
    connections.forget_lists()  # whether it works now
    try:
        found = await connections.look_up(project, what, connection=step)
    except connections.MayNotList:  # as a bot that only posts
        return {"ok": True, "message": "It works. It isn't allowed to list your channels, so type a channel's ID where one is asked: in Slack, open the channel's details, at the bottom."}
    except connections.LookupProblem as e:
        return {"ok": False, "message": str(e)}
    names = [str(v.get("name")) for v in found["values"][:3]]
    return {"ok": True, "message": f"It works. Found {connections.counted(found['found'], found['what'])}" + (f", such as {', '.join(names)}." if names else ".")}


@router.get("/{project_id}/agent-tools")
async def list_agent_tools(project_id: str) -> dict[str, Any]:
    """The MCP servers this project has registered, and the ones it could add."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    saved = read_env_file(project_service._get_project_dir(project))
    by_step = {c.id: c for c in project.components}
    return {"offered": await agent_tools.offered(project_service._get_project_dir(project)),
            "servers": [{**row, "missing": [n for n in sorted(env_names(by_step[row["step"]].attributes)) if not connections.has_value(saved, n)]}
                        for row in await agent_tools.in_project(project, project_service._get_project_dir(project))]}


class TableNotesRequest(BaseModel):
    connection: str
    repository: str
    branch: str = ""
    folder: str = "context"


class SaveTableNotesRequest(TableNotesRequest):
    tables: list[dict[str, Any]]
    metrics: list[dict[str, Any]] = []
    # Tables that were unticked. Whatever else is in the folder stays.
    gone: list[str] = []
    version: str
    pull_request: bool = False


async def _github_key(project_id: str, connection: str) -> tuple[str, str]:
    """The key of a GitHub connection, and the name it is saved under."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    env = connections._Env(project_service._get_project_dir(project))
    try:
        component = connections._pick(project, {"Github"}, connection)
        if component is None:
            raise connections.LookupProblem("That GitHub connection isn't there any more.")
        _, token = connections._token(project, env, connections.SERVICES["github_repositories"], connection)
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=env.hide(str(e))) from None
    return token, str((component.attributes or {}).get("token_env_var") or "GITHUB_TOKEN")


@router.post("/{project_id}/table-notes")
async def read_table_notes(project_id: str, request: TableNotesRequest) -> dict[str, Any]:
    """What a repository already says about tables and key numbers."""
    token, name = await _github_key(project_id, request.connection)
    try:
        return {**await table_notes.read(token, request.repository, request.branch, request.folder), "token_env_var": name}
    except plus_change.ChangeError as e:
        raise HTTPException(status_code=400, detail=str(e)) from None


@router.put("/{project_id}/table-notes")
async def save_table_notes(project_id: str, request: SaveTableNotesRequest) -> dict[str, Any]:
    token, _ = await _github_key(project_id, request.connection)
    try:
        return await table_notes.save(token, request.repository, request.branch, request.folder, request.tables, request.metrics, request.gone,
                                      request.version, request.pull_request)
    except plus_change.ChangeError as e:
        raise HTTPException(status_code=400, detail=str(e)) from None


class SignInRequest(BaseModel):
    form: str
    url: str | None = None
    for_dagster_plus: bool = False
    # Only for Google. Left out: the client of an earlier sign-in.
    client_id: str | None = None
    client_secret: str | None = None
    access: str | None = None
    own_client: bool = False  # not Designer's own app, though there is one
    step: str | None = None  # the server this signs in again


def _google_client(form: dict[str, Any], request: SignInRequest, step: Any) -> dict[str, Any] | None:
    if "scopes" not in form:
        return None
    before = server_sign_in.google_client((step.attributes or {}).get("oauth_dir") if step else None)
    client_id, secret = (request.client_id or "").strip(), (request.client_secret or "").strip()
    if client_id and not client_id.endswith(".apps.googleusercontent.com"):
        raise HTTPException(status_code=400, detail="That doesn't look like a client ID from Google. It ends in .apps.googleusercontent.com.")
    if client_id and not secret and client_id != before.get("client_id"):
        raise HTTPException(status_code=400, detail="Paste the client secret too.")
    ours = google_app.client(request.form)
    # Signing in again keeps the client it had: Google ties what was allowed to it.
    built_in = ours and not client_id and not request.own_client and (before.get("built_in") if step else True)
    if built_in:
        before = {**before, **ours}
    if not client_id and not before.get("client_id"):
        raise HTTPException(status_code=400, detail="Paste the client ID and the client secret first.")
    client = {"client_id": client_id or before["client_id"], "client_secret": secret or before.get("client_secret")}
    asked = form["scopes"].get(request.access or "") or (before.get("scopes") if step else None)
    return {**client, "scopes": asked or form["scopes"][agent_tools.LOOK], **({"built_in": True} if built_in else {})}


@router.post("/{project_id}/sign-in")
async def start_sign_in(project_id: str, request: SignInRequest) -> dict[str, str]:
    """Opens the service's sign-in page in the browser. Ask `/sign-in/{id}` how it went."""
    project = _project(project_id)
    form = agent_tools.FORMS.get(request.form) or {}
    url = form.get("sign_in") or (request.url or "").strip()
    if "sign_in" not in form or not re.match(r"https?://[^\s/]+", url):
        raise HTTPException(status_code=400, detail="The web address has to start with https:// or http://.")
    google = _google_client(form, request, await _server(project, request.step) if request.step else None)
    folder = project_service._get_project_dir(project)
    latest = (await library_versions.pypi_info() or {}).get("latest") if request.for_dagster_plus else None

    def prepare() -> str | None:
        why = cloud_sign_in.prepare(folder, latest) if request.for_dagster_plus else None
        if why:
            return why
        library = component_dependencies.ensure_package_provides(folder, form["component"])
        if library["blocked"] or library["failed"]:
            return library["blocked"] or f"The component library couldn't be updated: {library['failed']}"
        since = agent_tools.SINCE.get(request.form)
        if since and library_versions.is_newer(since, library_versions.installed_version(folder)):
            return f"This needs dagster-community-components {since} or later. Upgrade it first, under Packages."
        failed = component_dependencies.ensure_dependencies(folder, [form["component"]], [(form["component"], {})])["failed"]
        return f"What the sign-in needs couldn't be installed: {failed}" if failed else None
    return {"id": server_sign_in.start(project_service._get_project_python_path(project), folder, url, prepare, google)}


@router.get("/sign-in/{job_id}")
async def sign_in_status(job_id: str) -> dict[str, Any]:
    found = server_sign_in.status(job_id)
    if found is None:
        raise HTTPException(status_code=404, detail="That sign-in isn't running any more. Start it again.")
    return found


@router.delete("/sign-in/{job_id}")
async def cancel_sign_in(job_id: str) -> dict[str, bool]:
    server_sign_in.cancel(job_id)
    return {"ok": True}


@router.get("/{project_id}/deployments")
async def deployments(project_id: str) -> dict[str, Any]:
    """The Dagster+ deployments this project could be published to: {organization, deployments, chosen, last_published}."""
    from ..services.github_publish import last_published
    from ..services.dagster_plus_client import DEPLOYMENTS_QUERY, DagsterPlusError, query
    project = _project(project_id)
    account = cloud_sign_in.account(project)
    if account is None:
        return {"organization": None, "deployments": [], "chosen": None, "last_published": None}
    try:
        data = await query(account["organization"], "", account["token"], DEPLOYMENTS_QUERY, region=account["region"])
    except DagsterPlusError as e:
        raise HTTPException(status_code=502, detail=str(e).replace(account["token"], "***")) from e
    names = [d["deploymentName"] for d in data.get("fullDeployments") or [] if d.get("deploymentName")]
    wanted = project.dagster_plus_deployment
    last = last_published(project_service._get_project_dir(project), account["organization"])
    return {"organization": account["organization"], "deployments": names, "chosen": wanted if wanted in names else next(iter(names), None),
            "last_published": last if last in names else None}


class KeepRequest(BaseModel):
    sign_in: str  # a finished sign-in that is only for Dagster+
    deployment: str


@router.post("/{project_id}/agent-tools/{step}/dagster-plus")
async def use_on_dagster_plus(project_id: str, step: str, request: KeepRequest) -> dict[str, str]:
    """Stores a sign-in in a Dagster+ deployment, has the server read it there, and adds the job that renews it."""
    from .templates_registry import (BatchInstallItem, BatchInstallRequest, UpdateComponentAttributesRequest, install_components_batch,
                                     update_component_instance_attributes)
    from . import branding
    project = _project(project_id)
    server = await _server(project, step)
    form = await agent_tools.sign_in_form(server)
    if form is None:
        raise HTTPException(status_code=400, detail="This one doesn't use a sign-in.")
    job = server_sign_in.finished(request.sign_in, form["sign_in"] or str((server.attributes or {}).get("url") or ""))
    account = cloud_sign_in.account(project)
    if job is None or account is None:
        raise HTTPException(status_code=400, detail="Sign in first." if account else "Sign in to Dagster+ first.")
    folder, name = project_service._get_project_dir(project), agent_tools.key_of(server)
    key = (server.attributes or {}).get("state_key") or f"{project.directory_name}_{name}_sign_in"
    try:
        cron, words = await asyncio.to_thread(cloud_sign_in.keep, project_service._get_project_python_path(project), folder, job, account, request.deployment, key)
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    renewer = cloud_sign_in.renewer_of(project, key)
    if renewer:
        await update_component_instance_attributes(renewer.id, UpdateComponentAttributesRequest(project_id=project.id, attributes={**renewer.attributes, "cron_schedule": cron}))
    else:
        taken, wanted, i = {c.id for c in project.components}, f"renew_{name}_sign_in", 2
        made = wanted
        while made in taken:
            made, i = f"{wanted}_{i}", i + 1
        r = await install_components_batch(BatchInstallRequest(project_id=project.id, items=[BatchInstallItem(
            component_id=cloud_sign_in.RENEWER, instance_name=made,
            attributes={"job_name": made, "state_key": key, "cron_schedule": cron, "only_in_dagster_plus": True,
                        "description": f"Renews the sign-in {name} uses on Dagster+, so it keeps working."})]))
        if not r.get("ok") or r.get("valid") is False:
            raise HTTPException(status_code=400, detail="The sign-in was saved to Dagster+, but the job that renews it couldn't be added to this project.")
    if (server.attributes or {}).get("state_key") != key:
        await update_component_instance_attributes(server.id, UpdateComponentAttributesRequest(project_id=project.id, attributes={**(server.attributes or {}), "state_key": key}))
        await branding.sign_in_changed(project_id)
    return {"deployment": request.deployment, "renewed": words}


@router.get("/{project_id}/{step}/steps")
async def steps_for_connection(project_id: str, step: str) -> dict[str, Any]:
    """The steps that can use this connection."""
    return {"steps": await connections.steps_for(_step(_project(project_id), step))}


class WebServiceRequest(BaseModel):
    address: str


@router.post("/{project_id}/web-service")
async def look_at_web_service(project_id: str, request: WebServiceRequest) -> dict[str, Any]:
    """What a web service can do, from its own description: {url, title, can, key}, or a plain reason why it can't be used."""
    folder = project_service._get_project_dir(_project(project_id))
    try:
        found = await web_service_tools.look(request.address)
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    found["key"]["next_update"] = found["key"]["prefix"] == "" and library_versions.is_newer(web_service_tools.PLAIN_KEY_SINCE, library_versions.installed_version(folder))
    return found


@router.get("/{project_id}/agent-tools/{step}/tools")
async def server_tools(project_id: str, step: str, fresh: bool = False) -> dict[str, Any]:
    """Starts the server and says what it offers: {name, tools} or {error}."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    return await agent_tools.tools_of(project, await _server(project, step), project_service._get_project_python_path(project),
                                      project_service._get_project_dir(project), fresh)


@router.get("/{project_id}/elsewhere")
async def in_other_projects(project_id: str) -> dict[str, Any]:
    """Connections set up in the person's other projects that this one doesn't have."""
    here = _project(project_id)
    have = {(connections._type(c), connections.key_of(c)) for c in here.components if connections.is_connection(c)}
    out, types, names = [], await agent_tools.server_types(), {o["id"]: o for o in await agent_tools.offered()}
    for row in project_service.list_projects_summary():
        rid = row.get("id") if isinstance(row, dict) else row.id
        cloud = row.get("is_dagster_plus") if isinstance(row, dict) else getattr(row, "is_dagster_plus", False)
        if rid == project_id or cloud:
            continue
        other = project_service.get_project(rid)
        for c in (other.components if other else []):
            pair = (connections._type(c), connections.key_of(c))
            if connections.is_connection(c) and pair not in have:
                have.add(pair)
                server = agent_tools.is_server(c, types)
                out.append({"project_id": rid, "project": other.name, "step": c.id, "connection": pair[1], "component_type": c.component_type,
                            "for_agents": server, **(await agent_tools.words_for(c, names) if server else {"service": connections.title_of(c), "about": ""})})
    return {"connections": out}


class CopyRequest(BaseModel):
    from_project: str
    step: str


@router.post("/{project_id}/copy")
async def copy_connection(project_id: str, request: CopyRequest) -> dict[str, Any]:
    """Set up here a connection that works in another project, with its keys."""
    from .templates_registry import BatchInstallItem, BatchInstallRequest, install_components_batch
    here, there = _project(project_id), _project(request.from_project)
    source = _step(there, request.step)
    folder = project_service._get_project_dir(here)
    theirs, ours = read_env_file(project_service._get_project_dir(there)), read_env_file(folder)
    keys = {n: theirs[n] for n in env_names(source.attributes) if theirs.get(n)}
    clash = [n for n, v in keys.items() if ours.get(n) and ours[n] != v]
    if clash:
        raise HTTPException(status_code=409, detail=f"This project already has a different value for {', '.join(clash)}, so nothing was copied. "
                                                    "Add the connection here with a differently named key instead.")
    entry = await connections.catalog_entry(source)
    if entry is None:
        raise HTTPException(status_code=400, detail="This connection was written by hand, so it can't be copied from here.")
    taken = {c.id for c in here.components}
    name = base = re.sub(r"\W+", "_", source.id)
    i = 2
    while name in taken:
        name, i = f"{base}_{i}", i + 1
    try:
        settings = agent_tools.bring_files(dict(source.attributes or {}), project_service._get_project_dir(there), folder)
    except connections.LookupProblem as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    # Keys first: a connection that reads one while loading would fail the check without it.
    for n, v in keys.items():
        if not ours.get(n):
            try:
                connections.save_key(folder, n, v)
            except connections.LookupProblem as e:
                raise HTTPException(status_code=400, detail=str(e)) from e
    r = await install_components_batch(BatchInstallRequest(project_id=here.id, items=[
        BatchInstallItem(component_id=entry["id"], instance_name=name, attributes=settings)]))
    if not r.get("ok") or r.get("valid") is False:
        raise HTTPException(status_code=400, detail="The connection couldn't be added: the project stops loading with it, so it was taken out again.")
    return {"step": name}


async def _schema(component_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    from ..services.genie_service import _fetch_schema, fetch_manifest
    offered = {o["id"] for o in await agent_tools.offered()}
    entry = next((c for c in (await fetch_manifest()).get("components", []) if c["id"] == component_id and (c.get("category") == "resource" or component_id in offered or component_id == web_service_tools.COMPONENT or agent_tools.signs_in(component_id) or component_id in agent_tools.SINCE)), None)
    schema = await _fetch_schema(entry["schema_url"]) if entry and entry.get("schema_url") else None
    if entry is None or not schema:
        raise HTTPException(status_code=404, detail="That connection's form couldn't be loaded. Check your internet connection and try again.")
    return entry, schema


def _name_for(service: str) -> str:
    """'Display & Video 360' -> 'display_video_360'"""
    name = re.sub(r"[^a-z0-9]+", "_", service.lower()).strip("_")
    return f"_{name}" if name[:1].isdigit() else name


def _free(base: str, taken: set[str]) -> str:
    name, i = base, 2
    while name in taken:
        name, i = f"{base}_{i}", i + 1
    return name


@router.get("/{project_id}/form/{component_id}")
async def connection_form_for(project_id: str, component_id: str, step: str | None = None, service: str | None = None) -> dict[str, Any]:
    """The form for a new connection, or filled in with an existing one's settings. Never includes a secret."""
    project = _project(project_id)
    await connections.learn_default_keys(project)
    saved = read_env_file(project_service._get_project_dir(project))
    taken = {agent_tools.key_of(c) for c in project.components if (c.attributes or {}).get(agent_tools.SELF) or connections.key_of(c) != c.id}
    if component_id in agent_tools.FORMS:
        fields = [dict(f) for f in agent_tools.FORMS[component_id]["fields"]]
        if step:
            now = (await _server(project, step)).attributes or {}
            values, has_key = agent_tools.values_of(component_id, now, saved)
        else:
            general = component_id in agent_tools.NO_NAME_YET
            values, has_key = {} if general else {"resource_key": _free(re.sub(r"_(server|sign_in)$", "", component_id), taken)}, False
        for f in fields:
            f["saved"] = f["secret"] and has_key
        about = agent_tools.FORMS[component_id]
        extra = {"sign_in": {"done": bool(step), "tools": server_sign_in.tools_of(now.get("oauth_dir")) or now.get("allow") or [] if step else []}} if "sign_in" in about else {}
        if "scopes" in about:
            before = server_sign_in.google_client(values.pop("oauth_dir", None))
            ours = google_app.client(component_id)
            if ours and (before.get("built_in") if step else True):
                extra["sign_in"]["built_in"] = {"verified": ours["verified"]}
            extra["sign_in"]["client"] = None if before.get("built_in") else before.get("client_id")
            extra["key_help"] = key_help.google(about["name"], about["sign_in"], server_sign_in.GOOGLE_PORT)
            values["access"] = agent_tools.CHANGE if step and before.get("scopes") == about["scopes"][agent_tools.CHANGE] else agent_tools.LOOK
        return {**extra, "fields": fields, "values": {**{f["name"]: f["default"] for f in fields if f["default"]}, **values}}
    _entry, schema = await _schema(component_id)
    names_itself = agent_tools.SELF in schema["attributes"]
    schema = agent_tools.form_schema(schema)
    fields = connection_form.fields(schema)
    if names_itself or _entry.get("category") != "resource":  # tools for agents work as they come: ask only for what they can't do without
        choose = sum(f["secret"] for f in fields) > 1  # with several keys, a choice says which ones are needed
        for f in fields:
            f["more"] = not f.get("ask") and (f["more"] or not (f["required"] or f["secret"] or f["visible_when"] or (choose and f["options"])))
    current = (await _server(project, step) if names_itself or _entry.get("category") != "resource" else _step(project, step)) if step else None
    now = dict(current.attributes or {}) if current else {}
    values = {}
    for f in fields:
        if f["secret"]:
            f["named"] = True
            names = env_names({f["name"]: now.get(f["name"]) or (None if step else (schema["attributes"][f["name"]].get("default")))})
            f["saved"] = bool(names) and all(connections.has_value(saved, n) for n in names)
            if names or service or "service" not in schema["attributes"]:  # else it's named after the service somebody still has to pick
                f["saves_as"] = next(iter(names), None) or connection_form.usual_name(f["name"], service or connection_form.service_words(_entry["component_type"]))
        elif now.get(f["name"]) is not None:
            values[f["name"]] = now[f["name"]]
        elif f["default"] is not None:
            values[f["name"]] = f["default"]
    if step:  # what is filled in is what somebody comes to look at or change
        for f in fields:
            if f["name"] != "resource_key" and (f.get("saved") or (now.get(f["name"]) not in (None, "", f["default"]))):
                f["more"] = False
        fields.sort(key=lambda f: f["more"])
    if not step:
        if service and "service" in schema["attributes"]:
            values["service"] = service
            values["resource_key"] = _name_for(service)
        values["resource_key"] = _free(str(values.get("resource_key") or component_id), taken)
    elif names_itself:
        values["resource_key"] = agent_tools.key_of(current)
    return {"fields": fields, "values": values, "key_help": key_help.where(component_id)}


class SaveRequest(BaseModel):
    component_id: str
    values: dict[str, Any]
    step: str | None = None
    sign_in: str | None = None  # the sign-in that was just finished


@router.post("/{project_id}/save", dependencies=[Depends(local_only)])
async def save_connection(project_id: str, request: SaveRequest) -> dict[str, Any]:
    from .templates_registry import (BatchInstallItem, BatchInstallRequest, UpdateComponentAttributesRequest, install_components_batch,
                                     update_component_instance_attributes)
    from . import branding
    project = _project(project_id)
    form = request.component_id if request.component_id in agent_tools.FORMS else None
    component_id = agent_tools.FORMS[form].get("component", agent_tools.GENERAL) if form else request.component_id
    _entry, schema = await _schema(component_id)
    await connections.learn_default_keys(project)
    folder = project_service._get_project_dir(project)
    server = bool(form) or agent_tools.SELF in schema["attributes"] or _entry.get("category") != "resource"
    current = (await _server(project, request.step) if server else _step(project, request.step)) if request.step else None
    key = str(request.values.get("resource_key") or "").strip() or str(schema["attributes"].get("resource_key", {}).get("default") or request.component_id)
    if form in agent_tools.NO_NAME_YET and not str(request.values.get("resource_key") or "").strip():
        raise HTTPException(status_code=400, detail="Fill in Name.")
    chosen = str(request.values.get("service") or "") if "service" in schema["attributes"] else ""
    if chosen and current is None and re.fullmatch(r"service_login(_\d+)?", key):  # nobody named it: name it after the service
        taken, base, i = {connections.key_of(c) for c in project.components if connections.is_connection(c)}, _name_for(chosen), 2
        key = base
        while key in taken:
            key, i = f"{base}_{i}", i + 1
    if not re.fullmatch(r"[A-Za-z_]\w*", key):
        raise HTTPException(status_code=400, detail="The name can only have letters, numbers and underscores, and can't start with a number.")
    names = {connections.key_of(c) for c in project.components if c is not current and connections.key_of(c) != c.id}
    names |= {agent_tools.key_of(c) for c in project.components if c is not current and (connections.is_connection(c) or (c.attributes or {}).get(agent_tools.SELF))}
    if key in names:
        raise HTTPException(status_code=409, detail=f"There is already a connection called {key}. Give this one another name.")
    if current is not None and key != agent_tools.key_of(current):
        rows = await agent_tools.in_project(project) if server else connections.in_project(project)
        users = next((r["used_by"] for r in rows if r["step"] == current.id), [])
        if users:
            raise HTTPException(status_code=409, detail=f"{', '.join(users)} use this connection by its name, so the name can't change.")
    try:
        web_service = await web_service_tools.look(str(request.values.get("url") or "")) if form == "web_service" else None
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    env_file = folder / ".env"
    before = env_file.read_bytes() if env_file.exists() else None
    service = chosen or connection_form.service_words(_entry["component_type"])
    try:
        now = dict(current.attributes or {}) if current else None
        if form and "sign_in" in agent_tools.FORMS[form]:
            settings = agent_tools.signed_in_settings(form, request.values, key, request.sign_in, now)
        elif web_service:
            installed = library_versions.installed_version(folder)
            named, secret = connections.given_key(request.values.get("key"), folder)
            settings = web_service_tools.settings(web_service, {**request.values, "key": secret}, key, now, installed, lambda name, value, old: agent_tools.keep(
                folder, name, value, old, named if name == f"{key}_key".upper() else None))
        elif form:
            settings = agent_tools.settings_from(form, request.values, key, folder, now)
        elif server:
            settings = agent_tools.library_settings(schema, service, request.values, key, folder, now)
        else:
            settings = connection_form.settings_from(schema, service, {**request.values, "resource_key": key}, folder, now)
    except connections.LookupProblem as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if current is not None:
        await update_component_instance_attributes(current.id, UpdateComponentAttributesRequest(project_id=project.id, attributes=settings))
        if form in ("notion_sign_in", "google_drive_sign_in"):
            await branding.sign_in_changed(project_id)
        return {"step": current.id, "connection": key, "can_test": not server and connections.ready_to_test(current, settings, folder)}
    settings.setdefault("resource_key", key)
    if not server:
        settings["resource_key"] = key
    taken = {c.id for c in project.components}
    name, i = key, 2
    while name in taken:
        name, i = f"{key}_{i}", i + 1
    why = None
    try:
        r = await install_components_batch(BatchInstallRequest(project_id=project.id, items=[
            BatchInstallItem(component_id=component_id, instance_name=name, attributes=settings)]))
        if not r.get("ok") or r.get("valid") is False:
            why = "The connection couldn't be added: the project stops loading with it, so it was taken out again."
    except HTTPException as e:
        why = str(e.detail.get("message") if isinstance(e.detail, dict) else e.detail)
    if why:
        if before is None:
            env_file.unlink(missing_ok=True)
        else:
            env_file.write_bytes(before)
        raise HTTPException(status_code=400, detail=why)
    if form in ("notion_sign_in", "google_drive_sign_in"):
        await branding.sign_in_changed(project_id)
    made = next((c for c in _project(project_id).components if c.id == name), None)
    return {"step": name, "connection": key, "can_test": not server and made is not None and connections.ready_to_test(made, settings, folder)}
