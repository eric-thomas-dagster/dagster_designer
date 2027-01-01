"""The tasks of a job as Dagster tells them: one level at a time, with groups."""
import asyncio
from types import SimpleNamespace

from app.services import automations


def _handle(i, *after, kind="SolidDefinition"):
    return {"handleID": i, "solid": {"name": i.rpartition(".")[2], "definition": {"__typename": kind, "name": i.rpartition(".")[2] + "_op", "description": None},
                                     "inputs": [{"dependsOn": [{"solid": {"name": a}}]} for a in after]}}


def test_lines_go_through_a_group_to_the_tasks_at_its_ends(monkeypatch):
    handles = [_handle("check"), _handle("clean", "check", kind="CompositeSolidDefinition"), _handle("clean.purge"), _handle("clean.vacuum", "purge"), _handle("tell", "clean", "check")]
    asked = []

    async def ask(project, query, variables=None):
        asked.append(variables)
        if query is automations._WHERE_JOBS:
            return {"repositoriesOrError": {"nodes": [{"name": "r", "location": {"name": w}, "jobs": [{"name": "nightly"}]} for w in ("a", "b")]}}
        return {"pipelineOrError": {"__typename": "Pipeline", "solidHandles": handles}}

    async def ready(project, as_loaded=False): pass
    monkeypatch.setattr(automations, "_ask", ask)
    monkeypatch.setattr(automations, "_ready", ready)
    found = asyncio.run(automations.tasks(SimpleNamespace(), "nightly", "b"))
    assert {t["id"]: t["after"] for t in found} == {"check": [], "clean.purge": ["check"], "clean.vacuum": ["clean.purge"], "tell": ["clean.vacuum", "check"]}
    assert asked[-1]["job"] == {"repositoryLocationName": "b", "repositoryName": "r", "pipelineName": "nightly"}
    assert asyncio.run(automations.tasks(SimpleNamespace(), "other")) == []
