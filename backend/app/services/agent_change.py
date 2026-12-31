"""Another version of an agent that is live on Dagster+: its own file with only the lines that change, for a draft or for the sandbox."""
import difflib
import re
from collections.abc import Callable
from typing import Any

import yaml

from . import plus_change
from .yaml_patch import patched

_SEVERAL = {"synthesize", "vote", "debate"}  # These read a list of steps.
_BETWEEN = re.compile(r"(?m)^(---[^\n]*\n)")


def _parts(text: str) -> list[tuple[str, Any]]:
    """The file cut at its `---` lines, each part with what it says. Joined again they are the same file."""
    out = []
    for piece in _BETWEEN.split(text.replace("\r\n", "\n")):
        try:
            out.append((piece, None if piece.startswith("---") else yaml.safe_load(piece)))
        except yaml.YAMLError:
            out.append((piece, None))
    return out


def _class(kind: Any) -> str:
    return str(kind or "").split(".")[-1]


def _attributes(doc: Any) -> dict[str, Any]:
    return (doc.get("attributes") or {}) if isinstance(doc, dict) and isinstance(doc.get("attributes"), dict) else {}


def changed(attributes: dict[str, Any], changes: list[dict[str, Any]]) -> dict[str, Any]:
    """The agent's settings with some steps reading another step, asking another model, or with other words in their instructions."""
    from .agent_advice import edited
    steps = [dict(s) for s in attributes.get("steps") or []]
    ids = [str(s.get("id")) for s in steps]
    for c in changes:
        # Dagster+ doesn't always know their order, and only a later step can read an earlier one.
        if c.get("reads") in ids and c["step"] in ids and ids.index(c["reads"]) > ids.index(c["step"]) and not c.get("model"):
            c = {"step": c["reads"], "reads": c["step"]}
        if c["step"] not in ids:
            raise plus_change.ChangeError(f"Its file has no step called '{c['step']}'.")
        at = ids.index(c["step"])
        step = steps[at]
        if c.get("reads"):
            if c["reads"] not in ids[:at]:
                raise plus_change.ChangeError(f"'{c['step']}' can only read a step that comes before it.")
            if step.get("inputs"):
                raise plus_change.ChangeError(f"'{c['step']}' reads several things by name, so change it in its file.")
            if "sources" in step or step.get("op") in _SEVERAL:
                step["sources"] = [c["reads"]]
            else:
                step["source"] = c["reads"]
        if c.get("model"):
            step["model"] = c["model"]
        if c.get("edits"):
            step = steps[at] = edited(step, c["edits"])
    return {**attributes, "steps": steps}


def in_file(text: str, agent: str, changes: list[dict[str, str]], settings: Callable[[dict[str, Any]], dict[str, Any]] | None = None) -> tuple[str, dict[str, Any], dict[str, Any]] | None:
    """(the file changed, the agent's settings before, and after); None when the agent isn't in this file.
    `settings`: all of them after, from the ones before, in place of `changes`."""
    parts = _parts(text)
    for i, (piece, doc) in enumerate(parts):
        a = _attributes(doc)
        if doc and _class(doc.get("type")) == "AgenticPipelineComponent" and a.get("asset_name_prefix") == agent:
            after = settings(a) if settings else changed(a, changes)
            return "".join([p for p, _ in parts[:i]] + [_same_end(piece, patched(piece, {**doc, "attributes": after}))] + [p for p, _ in parts[i + 1:]]), a, after
    return None


def _same_end(before: str, after: str) -> str:
    return after if after.endswith("\n") or not before.endswith("\n") else after + "\n"


def difference(before: str, after: str) -> str:
    """Only the lines that change, with a few around them."""
    return "\n".join(list(difflib.unified_diff(before.replace("\r\n", "\n").splitlines(), after.splitlines(), lineterm="", n=2))[2:])


def _strings(value: Any) -> set[str]:
    if isinstance(value, dict):
        return {s for v in value.values() for s in _strings(v)}
    if isinstance(value, list):
        return {s for v in value for s in _strings(v)}
    return {value} if isinstance(value, str) else set()


def _reads(a: dict[str, Any]) -> list[str]:
    several = a.get("upstream_asset_keys")
    found = [a.get("upstream_asset_key"), *(several if isinstance(several, list) else str(several or "").split(",")),
             (a.get("source") or {}).get("upstream_asset_key") if isinstance(a.get("source"), dict) else None]
    return list(dict.fromkeys(str(k).strip() for k in found if k and str(k).strip()))


def for_sandbox(files: dict[str, str], paths: list[str], catalog: dict[str, str], agent: str, after: dict[str, Any]) -> dict[str, Any]:
    """{pieces} to run the agent on this computer, with everything before it, or {problem}. `catalog`: the library's {class: id}."""
    docs = [d for text in files.values() for _, d in _parts(text) if isinstance(d, dict) and d.get("type")]
    listed = {str(c) for d in docs if _class(d["type"]) == "CommunityComponentInstallerComponent" for c in _attributes(d).get("components") or []}

    def library(doc: dict[str, Any]) -> str | None:
        found = catalog.get(_class(doc["type"]))
        ours = str(doc["type"]).split(".")[0] == plus_change._LIBRARY_MODULE or found in listed or any(p.endswith(f"/{found}/.dg-community.json") for p in paths)
        return found if found and ours else None

    pieces: list[dict[str, Any]] = [{"component_id": "agentic_pipeline", "name": agent, "attributes": after}]
    todo, seen = _reads(after), set()
    while todo:
        key = todo.pop(0)
        if key in seen:
            continue
        seen.add(key)
        maker = next((d for d in docs if key == _attributes(d).get("asset_name")), None)
        if maker is None:
            return {"problem": f"It reads '{key}', which isn't made by one step of its own in this repository. Use a draft: its copy on Dagster+ has everything."}
        kind = library(maker)
        if kind is None:
            return {"problem": f"It reads '{key}', which is made by code of your own. Use a draft: its copy on Dagster+ has everything."}
        if len(pieces) > 11:
            return {"problem": "Too many steps come before it to copy them all. Use a draft: its copy on Dagster+ has everything."}
        pieces.insert(0, {"component_id": kind, "name": key.replace("/", "_"), "attributes": _attributes(maker)})
        todo += _reads(_attributes(maker))
    # The connections any of them names.
    named = {s for p in pieces for s in _strings(p["attributes"])}
    for d in docs:
        key = _attributes(d).get("resource_key")
        if key in named and (kind := library(d)):
            pieces.insert(0, {"component_id": kind, "name": str(key), "attributes": _attributes(d)})
    return {"pieces": pieces}


async def settings_of(project: Any, code_location: str, agent: str) -> dict[str, Any]:
    """The agent's settings as its repository has them: what it says about itself on Dagster+ leaves its instructions out."""
    return (await plan(project, code_location, agent, []))["settings"]


async def edited(project: Any, code_location: str, agent: str, settings: dict[str, Any]) -> dict[str, Any]:
    """The plan for an agent that was edited as a whole. What the form filled in by itself stays out of its file."""
    from .connection_change import only_changed
    from .genie_service import _fetch_schema, fetch_manifest
    entry = next((c for c in (await fetch_manifest()).get("components") or [] if c.get("id") == "agentic_pipeline"), {})
    about = await _fetch_schema(entry["schema_url"]) if entry.get("schema_url") else None
    out = await plan(project, code_location, agent, [], lambda before: only_changed(before, settings, (about or {}).get("attributes") or {}))
    if not out["difference"]:
        raise plus_change.ChangeError("Nothing was changed.")
    return out


async def plan(project: Any, code_location: str, agent: str, changes: list[dict[str, Any]], settings: Callable[[dict[str, Any]], dict[str, Any]] | None = None) -> dict[str, Any]:
    """What would change in the repository, and what the sandbox needs to try it. Nothing is sent."""
    from .genie_service import fetch_manifest
    from .dagster_plus_token import project_token
    from .plus_live import _steps
    from .promotion_service import _resolve_target_git_branch
    home = await plus_change.home_of(project, code_location)
    # The branch its pull request will go to, which is another one when this is a branch deployment.
    ref = await _resolve_target_git_branch(project.dagster_plus_org or "", project_token(project), project.dagster_plus_deployment, home.default_branch, project.dagster_plus_region)
    async with plus_change.GitHub(home.owner_repo) as gh:
        found, paths = await _steps(gh, home.defs_subdir, ref), await gh.files(ref)
    texts = {f["path"]: f["text"] for f in found.values()}
    for path, text in texts.items():
        new = in_file(text, agent, changes, settings)
        if new:
            if "\r\n" in text:  # its own line ends, or the pull request would show every line
                new = (new[0].replace("\n", "\r\n"), *new[1:])
            catalog = {_class(c.get("component_type")): c["id"] for c in (await fetch_manifest()).get("components") or [] if c.get("id") and c.get("component_type")}
            return {"repository": home.owner_repo, "path": path, "url": f"https://github.com/{home.owner_repo}/blob/{ref}/{path}",
                    "before": text, "after": new[0], "difference": difference(text, new[0]), "sandbox": for_sandbox(texts, paths, catalog, agent, new[2]), "settings": new[1]}
    raise plus_change.ChangeError(f"No file in {home.owner_repo} sets up '{agent}' on its own, so it's written in Python, or it's one agent without a pipeline, which can only be read and changed there for now: https://github.com/{home.owner_repo}")
