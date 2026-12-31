"""Share a table as an app: a page where colleagues answer a few questions and get the matching rows, as a table and a
file for their spreadsheet.

It becomes these steps from Eric's component library: a `pandas_pipeline` that filters the table by what somebody asked,
a `static_site` page (site_type tool) whose button runs it, and `static_site_publish` that puts the page online.
The host, its key, who may open the pages and the Dagster+ address are a `site_hosting_resource`: made with the first
app, used by every later one. The app
adds them the way it adds a template, in one go. `build_app_steps` is pure; it only ever holds the names of keys.
"""

from __future__ import annotations

import re
from types import SimpleNamespace
from typing import Any, Literal, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, field_validator

from app.api.monitor_site import _ASSET_NAME, _ENV_NAME, PROTECTION_MODES, PUBLISH_COMPONENT, TARGETS, MonitorSiteProtection, build_publish_step
from app.services.dagster_plus_client import _graphql_url
from app.services.project_service import project_service

router = APIRouter(prefix="/share-app", tags=["share-app"])

# The library version whose page can run any step and show its rows.
NEEDS = "0.10.343"
How = Literal["between", "is", "contains", "at_least", "at_most"]


class AppQuestion(BaseModel):
    column: str
    how: How
    label: str = ""
    # `is`: what can be picked. `numbers`: the column holds numbers, so 2 and 2.0 are the same.
    options: list[str] = []
    numbers: bool = False


class ShareAppRequest(BaseModel):
    title: str
    intro: str = ""
    name: str
    asset_key: str
    questions: list[AppQuestion] = Field(max_length=12)
    columns: list[str] = []
    button: str = ""
    max_rows: int = Field(1000, ge=1, le=5000)
    # What is this app's own on the host: `vercel_project`, or `site_id` on Netlify.
    target_config: dict[str, Any] = {}
    # The project's hosting to use, or `new_hosting` to set it up.
    hosting: Optional[str] = None
    new_hosting: Optional["AppHosting"] = None
    group_name: Optional[str] = None

    @field_validator("name")
    @classmethod
    def _name(cls, v):
        if not _ASSET_NAME.match(v or ""):
            raise ValueError("must have only letters, digits and underscores, and not start with a digit")
        return v


class AppHosting(BaseModel):
    """Everything about being online that is the same for every app."""
    target: str = "vercel"
    settings: dict[str, Any] = {}
    protection: MonitorSiteProtection = MonitorSiteProtection()
    organization: str
    region: Literal["us", "eu"] = "us"
    deployment: str = "prod"
    location_name: str
    token_env_var: str = "DAGSTER_API_TOKEN"

    @field_validator("token_env_var")
    @classmethod
    def _key_name(cls, v):
        if not _ENV_NAME.match(v or ""):
            raise ValueError("must be the name of a key, not the key itself")
        return v


ShareAppRequest.model_rebuild()
HOSTING = "site_hosting"
# The host settings that belong to one site: they stay on its own step.
OWN = {"vercel": ["vercel_project", "vercel_production"], "netlify": ["site_id"], "cloudflare_pages": ["cloudflare_project"],
       "aws_lambda": ["lambda_function_name"], "azure_static_web_apps": ["azure_static_web_app"], "cloud_run": ["cloud_run_service"]}


def _hosting_step(h: AppHosting, own: dict[str, Any]) -> dict[str, Any]:
    """The connection. Checked the way one publish step is, so a mistake shows here and not on the first publish."""
    if not h.organization.strip() or not h.location_name.strip():
        raise ValueError("Say which Dagster+ organization and project the app uses")
    whole = SimpleNamespace(target=h.target, target_config={**h.settings, **own}, public_url=None, token_env_var=h.token_env_var, protection=h.protection, group_name=None)
    made = build_publish_step(whole, "page", "online")
    drop = {"asset_name", "upstream_asset_key", "vercel_env", "function_env", *OWN[h.target]}
    return {"component_id": "site_hosting_resource", "instance_name": HOSTING, "needs_version": NEEDS, "attributes": {
        "resource_key": HOSTING, **{k: v for k, v in made.items() if k not in drop},
        "graphql_url": _graphql_url(h.organization, h.deployment, h.region), "location_name": h.location_name.strip(), "token_env_var": h.token_env_var}}


def _asked(name: str) -> str:
    return "@{pipeline().parameters.%s}" % name    # becomes a quoted value, so what somebody types can't change the query


def _question(q: AppQuestion, n: int) -> tuple[list[dict[str, Any]], dict[str, Any], str]:
    """(what the page asks, the values the step takes, which rows stay). A question left empty keeps every row."""
    if not q.column.strip() or "@" in q.column:
        raise ValueError(f"The column {q.column!r} can't be asked about")
    column, label = '"' + q.column.replace('"', '""') + '"', (q.label or q.column).strip()
    name = (re.sub(r"\W+", "_", q.column, flags=re.ASCII).strip("_").lower() or "column")[:24]
    name = f"q{n}_{name}"
    text, number = {"type": "string", "default": ""}, {"type": "float", "default": None}
    if q.how == "between":
        start, end = f"{name}_from", f"{name}_until"
        return ([{"name": start, "label": f"{label}, from", "type": "date"}, {"name": end, "label": f"{label}, until", "type": "date"}],
                {start: text, end: dict(text)},
                f"({_asked(start)} = '' OR TRY_CAST({column} AS DATE) >= TRY_CAST({_asked(start)} AS DATE)) AND "
                f"({_asked(end)} = '' OR TRY_CAST({column} AS DATE) <= TRY_CAST({_asked(end)} AS DATE))")
    if q.how in ("at_least", "at_most"):
        sign = ">=" if q.how == "at_least" else "<="
        return ([{"name": name, "label": label, "type": "number"}], {name: number},
                f"({_asked(name)} IS NULL OR TRY_CAST({column} AS DOUBLE) {sign} {_asked(name)})")
    if q.how == "contains":
        return ([{"name": name, "label": label, "type": "text"}], {name: text},
                f"({_asked(name)} = '' OR contains(lower(CAST({column} AS VARCHAR)), lower({_asked(name)})))")
    options = list(dict.fromkeys(o for o in q.options if o.strip() and "|" not in o))
    if not options:
        raise ValueError(f"{label}: there is nothing to pick from")
    same = (f"TRY_CAST({column} AS DOUBLE) = TRY_CAST({_asked(name)} AS DOUBLE)" if q.numbers
            else f"CAST({column} AS VARCHAR) = {_asked(name)}")
    return ([{"name": name, "label": label, "type": "select", "options": ["|Any", *options]}], {name: text},
            f"({_asked(name)} = '' OR {same})")


def build_app_steps(req: ShareAppRequest, hosting_target: str = "vercel") -> list[dict[str, Any]]:
    """The steps, as the items `install-batch` takes. `hosting_target`: the host of the hosting it uses. ValueError says what is missing."""
    title = req.title.strip()
    if not title:
        raise ValueError("Give the app a title")
    if not req.questions:
        raise ValueError("Pick at least one thing people can choose")
    if not req.new_hosting and not req.hosting:
        raise ValueError("Say where the app goes online")
    target = req.new_hosting.target if req.new_hosting else hosting_target
    if target not in OWN:
        raise ValueError(f"An app can't run on {target}")
    own = {k: v.strip() if isinstance(v, str) else v for k, v in req.target_config.items() if k in OWN[target]}
    if not own.get(OWN[target][0]):
        raise ValueError(f"{TARGETS[target]['label']}: {next(f['label'] for f in TARGETS[target]['fields'] if f['name'] == OWN[target][0])} is required")
    connection = [_hosting_step(req.new_hosting, own)] if req.new_hosting else []
    key = HOSTING if req.new_hosting else req.hosting
    report, page, online = req.name, f"{req.name}_app", f"{req.name}_online"
    fields: list[dict[str, Any]] = []
    values: dict[str, Any] = {}
    rules: list[str] = []
    for n, q in enumerate(req.questions, 1):
        f, v, rule = _question(q, n)
        fields += f
        values |= v
        rules.append(rule)
    group = {"group_name": req.group_name} if req.group_name else {}
    found: list[dict[str, Any]] = [{"op": "filter", "predicate": " AND ".join(rules)}]
    if req.columns:
        found.append({"op": "select", "columns": req.columns})
    tool: dict[str, Any] = {
        "asset_key": report, "source_asset_keys": [req.asset_key], "fields_as": "run_config", "rows_from": "rows", "total_from": "total",
        "submit_label": req.button.strip() or "Show me", "result_label": "Download for Excel (CSV)", "fields": fields,
    }
    if req.columns:
        tool["result_columns"] = req.columns
    site = {"asset_name": page, "site_type": "tool", "output_dir": f"build/apps/{req.name}", "site_title": title, "hosting_resource_key": key, "tool": tool, **group}
    if req.intro.strip():
        site["intro"] = req.intro.strip()
    online_step = {"asset_name": online, "upstream_asset_key": page, "hosting_resource_key": key, "target": target, **own, **group}
    return [
        *connection,
        {"component_id": "pandas_pipeline", "instance_name": report, "attributes": {
            "asset_name": report, "description": f"The rows somebody asked for in the app {title}.", "parameters": values,
            "steps": [
                {"id": "found", "source": {"kind": "upstream", "upstream_asset_key": req.asset_key}, "operations": found},
                {"name": "result", "op": "lookup", "input": "found", "first_row_only": False, "max_rows": req.max_rows},
            ],
            "outputs": {"rows": "@activity('result').output.value", "total": "@activity('found').output.rowCount"}, **group}},
        {"component_id": "static_site", "instance_name": page, "attributes": site, "needs_version": NEEDS},
        {"component_id": PUBLISH_COMPONENT[0], "instance_name": online, "attributes": online_step, "needs_version": NEEDS},
    ]


def _hostings(project) -> list[dict[str, str]]:
    return [{"key": (c.attributes or {}).get("resource_key") or HOSTING, "target": (c.attributes or {}).get("target") or "vercel"}
            for c in (project.components or []) if c.component_type.endswith(".SiteHostingResourceComponent")]


@router.get("/{project_id}/options")
async def app_options(project_id: str):
    """The hosting this project already has, and what a new one asks."""
    from app.services.plus_keys import location_of

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return {
        "hostings": _hostings(project),
        "location_name": location_of(project),
        "targets": [{"id": k, "label": v["label"], "own": [f for f in v["fields"] if f["name"] == OWN[k][0]],
                     "fields": [f for f in v["fields"] if f["name"] not in OWN[k]], "protection": v["protection"]} for k, v in TARGETS.items()],
        "protection_modes": PROTECTION_MODES,
    }


KINDS = {"tool": "Form", "chat": "Chat", "dashboard": "Dashboard", "blog": "Blog", "landing": "Page", "directory": "Directory", "changelog": "Changelog", "map": "Map", "workbook": "Dashboard", "hitl": "Approvals"}
_PAGE, _ONLINE = re.compile(r"^Static (\w+) site rendered into "), re.compile(r"^Static files published to ")
_MADE_QUERY = """
query DesignerApps($keys: [AssetKeyInput!]!) {
  assetNodes(assetKeys: $keys) { assetKey { path } assetMaterializations(limit: 1) { timestamp metadataEntries {
    label ... on TextMetadataEntry { text } ... on UrlMetadataEntry { url } ... on BoolMetadataEntry { boolValue } } } }
}
"""


def _made(nodes: list[dict]) -> dict[str, dict[str, Any]]:
    """{asset: {at, <metadata>}} of the last time each was made."""
    out = {}
    for n in nodes:
        for m in (n.get("assetMaterializations") or [])[:1]:
            entries = {e["label"]: next((e[k] for k in ("url", "text", "boolValue") if e.get(k) is not None), None) for e in m.get("metadataEntries") or []}
            out["/".join(n["assetKey"]["path"])] = {**entries, "at": float(m["timestamp"]) / 1000}
    return out


def apps_in(nodes: list[dict[str, Any]], made: dict[str, dict[str, Any]], hosting: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """Every page of the project, whichever way it was added. `nodes`: the map's own, with a `component_attributes` for those on this computer.
    A page and the step that publishes it are one app. `hosting`: the settings of each shared connection."""
    def is_page(d):
        return str(d.get("component_type") or "").endswith("StaticSiteComponent") or bool(_PAGE.match(d.get("description") or "")) or "site_type" in made.get(d["asset_key"], {})

    def is_online(d):
        return str(d.get("component_type") or "").endswith("StaticSitePublishComponent") or bool(_ONLINE.match(d.get("description") or ""))
    out = []
    for d in (n for n in nodes if n.get("asset_key") and is_page(n)):
        key, attrs, last = d["asset_key"], d.get("component_attributes") or {}, made.get(d["asset_key"], {})
        site = attrs.get("site_type") or last.get("site_type") or next(iter(_PAGE.findall(d.get("description") or "")), "")
        tool = attrs.get("tool") or {}
        # Only a form whose table comes back is a report app; the others start something.
        kind = "Report app" if site == "tool" and tool.get("rows_from") else KINDS.get(site, "Page")
        online = next((n for n in nodes if n.get("asset_key") and is_online(n) and key in (n.get("deps") or [])), None)
        set_to = (online or {}).get("component_attributes") or {}
        shared = hosting.get(set_to.get("hosting_resource_key") or "", {})
        put = made.get(online["asset_key"], {}) if online else {}
        real = put if str(put.get("dry_run")).lower() != "true" else {}
        out.append({
            "key": key, "title": attrs.get("site_title") or last.get("site_title") or "", "kind": kind, "site_type": site, "runs": tool.get("asset_key"),
            "reads": tool.get("source_asset_keys") or [k for k in d.get("deps") or [] if not is_page({"asset_key": k})],
            "online_key": online["asset_key"] if online else None, "target": set_to.get("target") or shared.get("target") or put.get("target"),
            "who": _who({**shared, **{k: v for k, v in set_to.items() if v}}) if set_to else None,
            "url": real.get("url") or set_to.get("public_url"), "published_at": real.get("at"), "made_at": last.get("at"),
        })
    return sorted(out, key=lambda a: (a["kind"] != "Report app", (a["title"] or a["key"]).lower()))


def _who(s: dict[str, Any]) -> str:
    """Who can open it, in words. Only what the settings say: a login on the host itself isn't in them."""
    signin = s.get("vercel_signin") or s.get("protection") or {}
    if isinstance(signin, dict) and (names := [*(signin.get("allowed_email_domains") or []), *(signin.get("allowed_emails") or [])]):
        return "Sign-in: " + ", ".join(map(str, names[:3])) + (f" and {len(names) - 3} more" if len(names) > 3 else "")
    if signin:
        return "Sign-in or password"
    if s.get("vercel_protection") not in (None, "", "none"):
        return "Your team on the host"
    return "Anyone with the link"


@router.get("/{project_id}/apps")
async def project_apps(project_id: str):
    """The pages this project makes, with their address once they are online. `ready`: whether Dagster could say what was published."""
    from app.api.projects import _run_dagster_graphql

    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    nodes = [n.data for n in (project.graph.nodes if project.graph else []) if n.node_kind == "asset"]
    hosting = {(c.attributes or {}).get("resource_key") or HOSTING: c.attributes or {} for c in (project.components or []) if c.component_type.endswith(".SiteHostingResourceComponent")}
    keys = [d["asset_key"] for d in nodes if d.get("asset_key") and (
        _PAGE.match(d.get("description") or "") or _ONLINE.match(d.get("description") or "") or "html" in (d.get("kinds") or [])
        or str(d.get("component_type") or "").endswith(("StaticSiteComponent", "StaticSitePublishComponent")))]
    got = await _run_dagster_graphql(project, _MADE_QUERY, {"keys": [{"path": k.split("/")} for k in keys]}) if keys else {}
    return {"apps": apps_in(nodes, _made((got or {}).get("assetNodes") or []), hosting), "ready": got is not None}


@router.post("/{project_id}/plan")
async def plan_app(project_id: str, req: ShareAppRequest):
    """The steps to add. Nothing is added here."""
    project = project_service.get_project(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    there = {h["key"]: h["target"] for h in _hostings(project)}
    if not req.new_hosting and req.hosting not in there:
        raise HTTPException(status_code=409, detail="That hosting is no longer in this project. Set it up again.")
    try:
        items = build_app_steps(req, there.get(req.hosting or "", "vercel"))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    taken = {c.id for c in (project.components or [])}
    clash = [i["instance_name"] for i in items if i["instance_name"] in taken]
    if clash:
        raise HTTPException(status_code=409, detail=f"This project already has {', '.join(clash)}. Pick another title or name.")
    return {"items": items}
