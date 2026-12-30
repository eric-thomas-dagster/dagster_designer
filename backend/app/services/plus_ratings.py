"""What people thought of a deployed agent's answers. It is kept on Dagster+, as an event on the agent's own asset: everyone who opens the
deployment sees it, and Dagster+ knows who said it. No run is started for it."""
import asyncio
from datetime import datetime, timezone
from typing import Any

from . import plus_change
from .dagster_plus_client import report_observation

RUN, GOOD, NOTE, VERSION = "designer/run", "designer/good", "designer/note", "designer/agent_version"
# The run's receipt in the deployment's own receipt store, for an agent that has `receipts` on.
RECEIPT = "designer/receipt_id"
# Where it was said, when not here: the sensor of plus_receipts tells what the receipt store has from Slack and the like.
FROM = "designer/from"
EACH = 200
_QUERY = """
query DesignerRatings($keys: [AssetKeyInput!], $limit: Int) {
  assetNodes(assetKeys: $keys) { assetKey { path } assetObservations(limit: $limit) { timestamp metadataEntries { label ... on TextMetadataEntry { text } } } }
}
"""


def receipt_of(run: dict[str, Any] | None) -> str | None:
    said = [e.get("text") for m in (run or {}).get("assetMaterializations") or [] for e in m.get("metadataEntries") or [] if e.get("label") == "receipt_id"]
    return next((s for s in said if s and s != "unrecorded"), None)


async def rate(project: Any, run_id: str, asset: str, good: bool | None, note: str = "", version: str | None = None, receipt: str | None = None) -> None:
    """None takes it back: what was said before stays in the history, and the last word counts."""
    from .dagster_plus_token import project_token
    said = {True: "yes", False: "no", None: "taken back"}[good]
    text = {True: "Did its job", False: "Didn't do its job", None: "Rating taken back"}[good] + f" in run {run_id[:8]}" + (f": {note.strip()[:300]}" if note.strip() and good is not None else "")
    about = {RUN: run_id, GOOD: said, **({NOTE: note.strip()[:2000]} if note.strip() and good is not None else {}), **({VERSION: version} if version else {}), **({RECEIPT: receipt} if receipt else {})}
    await report_observation(project.dagster_plus_org or "", project.dagster_plus_deployment or "", project_token(project), asset.split("/"), text, about, region=project.dagster_plus_region)


def read(nodes: list[dict[str, Any]]) -> dict[str, dict[str, dict[str, Any]]]:
    """{agent: {run: {good, note, at}}}. `good` is None where it was taken back."""
    out: dict[str, dict[str, dict[str, Any]]] = {}
    for n in nodes:
        for o in sorted(n.get("assetObservations") or [], key=lambda o: float(o["timestamp"])):
            says = {e["label"]: e.get("text") for e in o.get("metadataEntries") or []}
            if says.get(RUN) and says.get(GOOD):
                out.setdefault("/".join(n["assetKey"]["path"]), {})[says[RUN]] = {"good": {"yes": True, "no": False}.get(says[GOOD]), "note": says.get(NOTE) or "", "at": datetime.fromtimestamp(float(o["timestamp"]) / 1000, timezone.utc).isoformat(), **({"from": says[FROM]} if says.get(FROM) else {})}
    return out


async def ratings(project: Any, agents: list[list[str]], here: dict[str, dict[str, dict[str, Any]]]) -> dict[str, dict[str, dict[str, Any]]]:
    """By the first asset of each agent. `agents`: what each saves; a rating can be on any of it. `here`: what was rated on this computer before
    ratings went to Dagster+. What Dagster+ has about a run counts more."""
    assets = [a for saves in agents for a in saves]
    parts = await asyncio.gather(*(plus_change._ask(project, _QUERY, None, {"keys": [{"path": a.split("/")} for a in assets[i:i + 20]], "limit": EACH}) for i in range(0, len(assets), 20)))
    there = read([n for p in parts for n in p.get("assetNodes") or []])
    out = {}
    for saves in agents:
        of = dict(here.get(saves[0], {}))
        for run, said in sorted((x for a in saves for x in there.get(a, {}).items()), key=lambda x: x[1]["at"]):
            of[run] = said
        if kept := {r: s for r, s in of.items() if s["good"] is not None}:
            out[saves[0]] = kept
    return out
