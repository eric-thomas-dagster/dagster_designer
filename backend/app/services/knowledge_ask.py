"""Asking a deployed knowledge base a question. Nothing outside the deployment can reach its store, so a run of an asset looks: the component
library's `mcp_tool_call`, with the search server the agents there use. Each question is a partition of it, so what was asked and found stays in
Dagster. No AI is involved: it gives the passages an agent would get."""
import json
import re
from typing import Any

from . import plus_change
from .plus_knowledge import _rows
from .plus_ratings import _ADD, TOOL_TAG

COMPONENT, TOOL = "mcp_tool_call", "search_knowledge"
LONGEST = 300
_FIND = """query KnowledgeAskers { assetNodes { assetKey { path } tags { key value } dependencyKeys { path } repository { name location { name } }
  partitionDefinition { dimensionTypes { name dynamicPartitionsDefinitionName } } } }"""
_ANSWER = """
query KnowledgeAnswer($id: ID!, $keys: [AssetKeyInput!], $question: [String!]) {
  runOrError(runId: $id) { ... on Run { status } }
  assetNodes(assetKeys: $keys) { assetMaterializations(limit: 5, partitions: $question) { runId metadataEntries { label ... on JsonMetadataEntry { jsonString } } } }
}
"""


def of(nodes: list[dict[str, Any]], knowledge: str, location: str) -> dict[str, Any] | None:
    """The asset that can ask it: {asset, repository, location, partitions}."""
    for n in nodes:
        where = n.get("repository") or {}
        parts = (n.get("partitionDefinition") or {}).get("dimensionTypes") or []
        if (where.get("location") or {}).get("name") == location and any(t["key"] == TOOL_TAG and t["value"] == TOOL for t in n.get("tags") or []) \
                and ["/".join(d["path"]) for d in n.get("dependencyKeys") or []] == [knowledge] and len(parts) == 1 and parts[0].get("dynamicPartitionsDefinitionName"):
            return {"asset": n["assetKey"]["path"], "repository": where["name"], "location": location, "partitions": parts[0]["dynamicPartitionsDefinitionName"]}
    return None


async def asker(project: Any, location: str, knowledge: str) -> dict[str, Any] | None:
    return of((await plus_change._ask(project, _FIND)).get("assetNodes") or [], knowledge, location)


def together(files: dict[str, str], knowledge: str) -> tuple[dict[str, str], dict[str, tuple[str, dict[str, Any]]], list[str]]:
    """(files that change, steps to add, what it does in words)"""
    from .agent_change import _parts
    from .plus_receipts import _a, _kind
    docs = [d for text in files.values() for _, d in _parts(text) if isinstance(d, dict)]
    if any(_kind(d) == "MCPToolCallComponent" and _a(d).get("tool_name") == TOOL and _a(d).get("deps") == [knowledge] and _a(d).get("partition_type") == "dynamic" for d in docs):
        return {}, {}, []
    server = next((_a(d)["mcp_server_resource_key"] for d in docs if _kind(d) == "KnowledgeSearchServerComponent" and _a(d).get("knowledge_base") == knowledge and _a(d).get("mcp_server_resource_key")), None)
    if server is None:
        raise plus_change.ChangeError(f"No agent in this repository can look things up in {knowledge} yet, so there is no search to ask. Let an agent use it first.")
    name = f"{knowledge.replace('/', '_')}_ask"
    return {}, {name: (COMPONENT, {
        "asset_name": name, "description": f"Looks a question up in {knowledge}, with the search its agents use. Each question is a partition.", "group_name": "knowledge",
        "server_resource_key": server, "tool_name": TOOL, "tool_args": {"query": "{partition_key}", "top_k": 5},
        "partition_type": "dynamic", "dynamic_partition_name": f"{name}_questions", "deps": [knowledge]})}, [
        f"Adds an asset that looks a question up in {knowledge}, with the same search its agents use. Each question is one short run of it.",
        "The question and what it finds are kept in Dagster, where everybody who can see this deployment can read them."]


def tidy(question: str) -> str:
    """As the name of a partition: one line, and no "..."."""
    said = "".join(c if c.isprintable() else " " for c in question)
    return " ".join(re.sub(r"\.{3,}", "…", said).split())


async def ask(project: Any, location: str, knowledge: str, question: str) -> str:
    """Starts looking, and gives the run."""
    from .plus_live import _launch
    said = tidy(question)
    if not said or len(said) > LONGEST:
        raise plus_change.ChangeError(f"Ask it in at most {LONGEST} characters." if said else "Type a question first.")
    to = await asker(project, location, knowledge)
    if to is None:
        raise plus_change.ChangeError(f"Nothing on Dagster+ can ask {knowledge} yet.")
    where = {"repositoryName": to["repository"], "repositoryLocationName": to["location"]}
    added = (await plus_change._ask(project, _ADD, None, {"where": where, "name": to["partitions"], "key": said})).get("addDynamicPartition") or {}
    if added.get("message"):
        raise plus_change.ChangeError(f"Dagster+ didn't take the question: {added['message']}")
    return await _launch(project, project.dagster_plus_deployment, {
        "selector": {**where, "pipelineName": "__ASSET_JOB", "assetSelection": [{"path": to["asset"]}]}, "mode": "default",
        "executionMetadata": {"tags": [{"key": "dagster/partition", "value": said}]}})


def found(made: dict[str, Any]) -> list[dict[str, str]] | None:
    """The passages, the closest first. None: it isn't in there."""
    text = next((e["jsonString"] for e in made.get("metadataEntries") or [] if e.get("label") == "response_preview" and e.get("jsonString")), None)
    try:
        said = json.loads(text or "")
    except ValueError:
        return None
    if not isinstance(said, dict) or "chunks" not in said:
        return None
    return [{"text": str(c.get("text") or ""), "source": str(c.get("doc_id") or c.get("source") or "")} for c in _rows(said["chunks"])]


async def answer(project: Any, location: str, knowledge: str, question: str, run_id: str) -> dict[str, Any]:
    """{status: looking | done | failed, passages, problem}"""
    from .plus_live import _WHY
    to = await asker(project, location, knowledge)
    if to is None:
        return {"status": "failed", "problem": f"Nothing on Dagster+ can ask {knowledge} any more."}
    said = await plus_change._ask(project, _ANSWER, None, {"id": run_id, "keys": [{"path": to["asset"]}], "question": [tidy(question)]})
    status = (said.get("runOrError") or {}).get("status")
    if status in ("FAILURE", "CANCELED"):
        events = ((await plus_change._ask(project, _WHY, None, {"id": run_id})).get("logsForRun") or {}).get("events") or []
        errors = [((e.get("error") or {}).get("cause") or e.get("error") or {}).get("message") for e in events if e["__typename"] == "ExecutionStepFailureEvent"]
        return {"status": "failed", "problem": "Somebody stopped the run." if status == "CANCELED" else next((e[:600] for e in errors if e), "The run on Dagster+ failed before it could look.")}
    made = next((m for n in said.get("assetNodes") or [] for m in n.get("assetMaterializations") or [] if m.get("runId") == run_id), None)
    if made is None:  # what it saved can come a moment after the run
        return {"status": "looking"}
    passages = found(made)
    return {"status": "failed", "problem": "It ran, but what it found can't be read here. Open the run to see it."} if passages is None else {"status": "done", "passages": passages}
