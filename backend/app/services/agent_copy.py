"""Running agents on Dagster+ from here: changing an answer of the live one, and running a changed one in its pull request's own copy.

Both run there, with the keys the deployment has. Nothing of the agent runs on this computer."""
import asyncio
import logging
from typing import Any

from . import agent_steps, plus_change, plus_live
from .dagster_plus_client import ASSET_TO_RUN_QUERY, DagsterPlusError
from .mcp_protocol import ToolError

logger = logging.getLogger(__name__)
INPUT_TAG = "agentic/input"
_jobs: dict[str, dict[str, Any]] = {}
_tasks: set[asyncio.Task] = set()


def _asker(project: Any, deployment: str | None = None) -> Any:
    return lambda gql, values: plus_change._ask(project, gql, deployment, values)


async def change_answer(project: Any, agent: dict[str, Any], step: str, words: str) -> str:
    """Has the live agent change what it said in its last run, and gives the id of the run that does it. ValueError: in words for the person."""
    if not agent["complete"]:
        raise ValueError("Its component library is too old for this. Upgrade it and publish the agent again.")
    last = await agent_steps.read_last_run(_asker(project), agent["assets"], INPUT_TAG)
    said = (last or {}).get("steps") or {}
    if (said.get(step) or {}).get("cut"):
        raise ValueError("Dagster+ only keeps the start of an answer this long, so it can't be changed from here. Change the instructions instead.")
    # An earlier answer that isn't all there is left out: that step runs again.
    whole = {i: s["text"] for i, s in said.items() if s.get("state") == "done" and s.get("text") and not s.get("cut")}
    config = agent_steps.change_config({"asset_name_prefix": agent["name"], "steps": agent["steps"]}, step, words, whole)
    try:
        return await _start(project, agent, {"dagster/partition": last.get("partition"), INPUT_TAG: last.get("input")}, config)
    except ToolError as e:
        if '"change"' in str(e) or "'change'" in str(e):
            raise ValueError("This agent runs on an older component library, which can't change an answer yet. Upgrade it and publish the agent again.") from None
        raise ValueError(str(e)) from None


async def run(project: Any, agent: dict[str, Any], given: str, tag: str = INPUT_TAG) -> str:
    """Runs the live agent, on what somebody typed if it takes that, and gives the id of the run. For the same partition as last time, if it has them."""
    last = await agent_steps.read_last_run(_asker(project), agent["assets"], tag)
    try:
        return await _start(project, agent, {"dagster/partition": (last or {}).get("partition"), tag: given.strip()})
    except ToolError as e:
        raise ValueError(str(e)) from None


async def _start(project: Any, agent: dict[str, Any], tags: dict[str, str | None], config: dict[str, Any] | None = None) -> str:
    node = (await plus_change._ask(project, ASSET_TO_RUN_QUERY, None, {"assetKey": {"path": agent["assets"][0].split("/")}})).get("assetNodeOrError") or {}
    if not node.get("repository"):
        raise ValueError("Dagster+ doesn't have this agent any more.")
    params = {"selector": {"repositoryLocationName": agent["code_location"], "repositoryName": node["repository"]["name"], "pipelineName": "__ASSET_JOB",
                           "assetSelection": [{"path": a.split("/")} for a in agent["assets"]]},
              "mode": "default", **({"runConfigData": config} if config else {}), "executionMetadata": {"tags": [{"key": k, "value": v} for k, v in tags.items() if v]}}
    try:
        return await plus_live._launch(project, project.dagster_plus_deployment, params)
    except plus_live._NotStarted:
        raise ValueError("Nothing ran: Dagster+ didn't answer in time. Try again in a minute.") from None


def status(draft_id: str) -> dict[str, Any] | None:
    return _jobs.get(draft_id)


async def _compare(job: dict[str, Any], project: Any, agent: dict[str, Any], location: str, repo: str, number: int) -> None:
    try:
        now = await plus_change.progress(project, location, repo, number)
        if now["state"] != "ready":
            raise ToolError("Its copy on Dagster+ isn't ready yet.")
        live = await agent_steps.read_last_run(_asker(project), agent["assets"], INPUT_TAG)
        job["live"] = live
        tags = {INPUT_TAG: live["input"]} if live and live.get("input") else None
        out = await plus_live.try_out(project, location, number, agent["assets"], (live or {}).get("partition"), tags)
        if not out.get("ok"):
            said = next((p["said"] for p in out.get("problems") or [] if p.get("said")), out.get("means") or "It didn't finish.")
            job.update(state="failed", error=said, open=out.get("open"))
            return
        job.update(copy=await agent_steps.read_last_run(_asker(project, now["deployment"]), agent["assets"], INPUT_TAG), open=out.get("open"), state="done")
    except (ToolError, plus_change.ChangeError, DagsterPlusError) as e:
        job.update(state="failed", error=str(e))
    except Exception as e:  # noqa: BLE001 -- the person is waiting for an answer
        logger.exception("Comparing in a copy went wrong")
        job.update(state="failed", error=f"Something went wrong: {type(e).__name__}.")


def compare(draft_id: str, project: Any, agent: dict[str, Any], location: str, repo: str, number: int) -> dict[str, Any]:
    """Runs the agent in the copy of this pull request, and puts what it said next to the live one's last answers. One at a time for each draft."""
    going = _jobs.get(draft_id)
    if going and going["state"] == "running":
        return going
    job = _jobs[draft_id] = {"state": "running", "error": None, "live": None, "copy": None, "open": None, "agent": agent["name"], "steps": [str(s.get("id")) for s in agent["steps"]]}
    task = asyncio.create_task(_compare(job, project, agent, location, repo, number))
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
    return job
