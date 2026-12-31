"""Who hears about it when an agent goes wrong: a `failure_alert_sensor` that watches one of its results and its checks, a `cron_schedule` that
runs its tests, and `agent_health_checks` on what it costs and how it is rated (frontend/src/lib/agentWarnings.ts writes them). Dagster doesn't mind when a sensor watches something
that isn't there any more. It just never says anything again, so they are kept up to date here."""
import re
import shutil
from pathlib import Path
from typing import Any


def _short(component: Any) -> str:
    return str(component.component_type or "").rsplit(".", 1)[-1].removesuffix("Component")


def _names(component: Any, *fields: str) -> set:
    return {str(k) for f in fields for k in ((component.attributes or {}).get(f) or [])}


HEALTH = ("usual_cost", "good_ratings")


def _saved_of(settings: dict[str, Any]) -> list[dict[str, Any]]:
    keep = (settings.get("outputs") or {}).get("assets")
    return [s for s in settings.get("steps") or [] if isinstance(s, dict) and (keep is None or s.get("id") in keep)]


def _health(assets: Any) -> set:
    return {f"{a}:{name}" for a in assets for name in HEALTH}


def watched_of(settings: dict[str, Any]) -> str | None:
    """The result that stands for a whole run: the last one that is made whichever way it goes. The same as `watchedOf` on the page."""
    saved = _saved_of(settings)
    one = next(iter([s for s in saved if not s.get("when")][-1:] or saved[-1:]), None)
    return f"{settings.get('asset_name_prefix')}_{one['id']}" if one else None


def _tests_of(components: list[Any], agent: Any) -> list[str]:
    at = ((c, str((c.attributes or {}).get("agent") or "").strip("/")) for c in components if _short(c) == "AgentEval")
    return [str(c.attributes["asset_name"]) for c, where in at if (where == agent.id or where.endswith(f"/{agent.id}")) and c.attributes.get("asset_name")]


def _checks(assets: list[str]) -> set:
    return {f"{a}:{a.rsplit('/', 1)[-1]}_check" for a in assets}


def goes_with(components: list[Any], agent: Any) -> list[str]:
    """The ids of what only watches this agent, or only runs its tests."""
    from .agent_slack import makes_of
    makes, tests = makes_of(agent), _tests_of(components, agent)
    if not makes:
        return []
    own = makes | _checks(tests) | _health(makes)
    return [c.id for c in components if (_short(c) == "FailureAlertSensor" and (names := _names(c, "assets", "checks")) and names <= own)
            or (_short(c) == "AgentHealthChecks" and str((c.attributes or {}).get("asset_key")) in makes)
            or (_short(c) == "CronSchedule" and (names := _names(c, "asset_keys", "asset_check_keys")) and names <= {*tests, *_checks(tests)})]


def follow(project: Any, folder: Path) -> bool:
    """After a step or the agent got another name, or the tests went. Only for the sensor that carries the agent's name. In the files and in
    `project`, which the caller saves."""
    from ..core.project_files import find_defs_dir
    from .agent_asking import _rewrite
    from .agent_slack import makes_of
    changed = False
    for agent in [c for c in project.components if _short(c) == "AgenticPipeline"]:
        renamed = {}  # {a check: what it is called now}
        ours = re.compile(re.escape(re.sub(r"\W", "_", f"{agent.id}_health")) + r"(_\d+)?")
        for c in [c for c in project.components if _short(c) == "AgentHealthChecks" and ours.fullmatch(c.id)]:
            settings, was = agent.attributes or {}, c.attributes or {}
            old, new = str(was.get("asset_key")), watched_of(settings)
            if new and old in makes_of(agent):
                new = old
            if new is None:
                if where := find_defs_dir(folder, c.id):
                    shutil.rmtree(where)
                project.components = [x for x in project.components if x.id != c.id]
                changed = True
                continue
            renamed.update({f"{old}:{name}": f"{new}:{name}" for name in HEALTH})
            now = {**was, "asset_key": new, "result_keys": [f"{settings.get('asset_name_prefix')}_{s['id']}" for s in _saved_of(settings)]}
            if now != was:
                changed = _rewrite(folder, c, now) or changed
        named = re.compile(re.escape(re.sub(r"\W", "_", f"{agent.id}_warnings")) + r"(_\d+)?")
        for c in [c for c in project.components if _short(c) == "FailureAlertSensor" and named.fullmatch(c.id)]:
            settings, was = agent.attributes or {}, c.attributes or {}
            makes = makes_of(agent)
            checks = _checks(_tests_of(project.components, agent)) | _health(k for x in project.components if _short(x) == "AgentHealthChecks" and (k := str((x.attributes or {}).get("asset_key"))) in makes)
            # Somebody may have added something else to it, which isn't ours to judge.
            others = {str((x.attributes or {}).get("asset_name")) for x in project.components}.union(*(makes_of(x) for x in project.components if x.id != agent.id))
            watches = [str(a) for a in was.get("assets") or []]
            gone = {a for a in watches if a not in makes | others and (len(watches) == 1 or a.startswith(f"{settings.get('asset_name_prefix')}_"))}
            new = [watched_of(settings)] if gone and watched_of(settings) else []
            now = {**was, "assets": list(dict.fromkeys([*new, *(a for a in watches if a not in gone)])),
                   "checks": [renamed.get(k, k) for k in was.get("checks") or [] if k in checks or k in renamed or str(k).split(":")[0] in others]}
            now = {k: v for k, v in now.items() if v or k not in ("assets", "checks")}
            if now == was:
                continue
            if now.get("assets") or now.get("checks"):
                changed = _rewrite(folder, c, now) or changed
                continue
            if where := find_defs_dir(folder, c.id):
                shutil.rmtree(where)
            project.components = [x for x in project.components if x.id != c.id]
            changed = True
    return changed
