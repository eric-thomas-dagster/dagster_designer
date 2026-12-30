"""A deployment's own receipt store. Designer can't reach it from here, so the two talk through events on the agents' assets: a rating is one,
and so is what an agent looked up. A small sensor in the deployment (receipts_sensor.txt) moves both, and starts no runs."""
import json
from pathlib import Path
from typing import Any

from . import plus_change

SENSOR = "designer_receipts_sensor"
_HAS = "query DesignerReceiptsSensor { repositoriesOrError { ... on RepositoryConnection { nodes { location { name } sensors { name } allTopLevelResourceDetails { name } } } } }"
_TOLD = """
query DesignerLookups($keys: [AssetKeyInput!], $limit: Int) {
  assetNodes(assetKeys: $keys) { assetKey { path } assetObservations(limit: $limit) { metadataEntries { label ... on TextMetadataEntry { text } ... on JsonMetadataEntry { jsonString } } } }
}
"""


async def told(project: Any, assets: list[str], run_id: str) -> dict[str, list[Any]]:
    """What the sensor said about a run: its `lookups`, and the ids of the `receipts` they have in the store."""
    out: dict[str, list[Any]] = {"lookups": [], "receipts": []}
    if not assets:
        return out
    data = await plus_change._ask(project, _TOLD, None, {"keys": [{"path": a.split("/")} for a in assets], "limit": 200})
    for node in data.get("assetNodes") or []:
        for event in node.get("assetObservations") or []:
            says = {e["label"]: e.get("text") or e.get("jsonString") for e in event.get("metadataEntries") or []}
            if says.get("designer/run") == run_id and says.get("designer/lookups"):
                out["lookups"] += json.loads(says["designer/lookups"])
                out["receipts"] += [r for r in (says.get("designer/receipts") or "").split(",") if r]
    out["lookups"].sort(key=lambda seen: seen["at"])
    return out


async def state(project: Any, location: str) -> dict[str, bool]:
    """`store`: it looks like there is one. What it is made of isn't told, so this goes by its name; `plan` looks properly."""
    nodes = ((await plus_change._ask(project, _HAS)).get("repositoriesOrError") or {}).get("nodes") or []
    here = [n for n in nodes if (n.get("location") or {}).get("name") == location]
    return {"store": any("receipt" in r["name"].lower() for n in here for r in n.get("allTopLevelResourceDetails") or []),
            "connected": any(s["name"] == SENSOR for n in here for s in n.get("sensors") or [])}


async def stores(project: Any, location: str, also: str = "") -> tuple[Any, list[tuple[str, str, dict[str, Any]]]]:
    """Its repository, and the receipt stores in it that last: [(path, the file, the store's settings)]. Refuses when there are none, or when `also` is a file it has."""
    from .agent_change import _parts
    from .dagster_plus_token import project_token
    from .plus_live import _steps
    from .promotion_service import _resolve_target_git_branch
    home = await plus_change.home_of(project, location)
    ref = await _resolve_target_git_branch(project.dagster_plus_org or "", project_token(project), project.dagster_plus_deployment, home.default_branch, project.dagster_plus_region)
    async with plus_change.GitHub(home.owner_repo) as gh:
        steps = await _steps(gh, home.defs_subdir, ref)
        if also and await gh.read(f"{home.defs_subdir}/{also}", ref) is not None:
            raise plus_change.ChangeError(f"{home.owner_repo} has this already, in {home.defs_subdir}/{also}. It works once Dagster+ has deployed it.")
    found = [(s["path"], s["text"], d) for s in steps.values() for _, d in _parts(s["text"]) if _is_store(d)]
    if not found:
        raise plus_change.ChangeError(f"{home.owner_repo} has no receipt store among its steps. Add the library's Context Receipt Store, kept in a database online, and connect it to the agents' lookups first.")
    kept = [(path, text, d["attributes"]) for path, text, d in found if lasting(d)]
    if not kept:
        raise plus_change.ChangeError("Its receipt store is a file, which is gone when a run on Dagster+ ends. Keep it in a database online first (its `backend`: sql or bigquery).")
    return home, kept


def _is_store(doc: Any) -> bool:
    return isinstance(doc, dict) and str(doc.get("type") or "").endswith("ContextReceiptStoreComponent")


def lasting(doc: Any) -> bool:
    """A receipt store in a database. A file is gone when a run on Dagster+ ends."""
    return _is_store(doc) and str((doc.get("attributes") or {}).get("backend") or "sqlite").lower() != "sqlite"


async def plan(project: Any, location: str) -> dict[str, str]:
    """The file to add to its repository: {path, before, after, why}. Nothing is sent."""
    home, found = await stores(project, location, "designer_receipts.py")
    return {"path": f"{home.defs_subdir}/designer_receipts.py", "before": "", "after": sensor(str(found[0][2].get("resource_key") or "context_receipts")),
            "why": "Adds a sensor that puts ratings of agents given in Dagster Designer in the receipt store, and says on each agent's asset what it looked up. It starts no runs."}


def sensor(store: str) -> str:
    if not store.isidentifier():
        raise plus_change.ChangeError(f"The receipt store is called '{store}', which can't be used from Python.")
    return (Path(__file__).parent / "receipts_sensor.txt").read_text(encoding="utf-8").replace("__STORE__", store)
