"""What tells people that an agent goes wrong: it goes with the agent, keeps up with it, and is what the component library takes."""
import importlib.util
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace as C

import pytest
import yaml

from app.services import agent_asking
from app.services.agent_slack import pieces_of

P = "dagster_community_components."


def agent(name="helper", steps=("read", "answer"), when=()):
    return C(id=name, component_type=f"{P}AgenticPipelineComponent", attributes={"asset_name_prefix": name, "outputs": {"assets": list(steps)},
             "steps": [{"id": s, "op": "llm_call", **({"when": {"source": "read"}} if s in when else {})} for s in steps]})


def its_tests(name="helper"):
    return C(id=f"{name}_eval", component_type=f"{P}AgentEvalComponent", attributes={"asset_name": f"{name}_eval", "agent": name})


def sensor(name="helper", **more):
    return C(id=f"{name}_warnings", component_type=f"{P}FailureAlertSensorComponent", attributes={
        "sensor_name": f"{name}_warnings", "assets": [f"{name}_answer"], "checks": [f"{name}_eval:{name}_eval_check"], "slack_resource_key": "team_slack", "slack": {"channel": "support"}, **more})


def schedule(name="helper", **more):
    return C(id=f"{name}_tests_schedule", component_type=f"{P}CronScheduleComponent", attributes={
        "schedule_name": f"{name}_tests_schedule", "cron_expression": "0 7 * * 1", "asset_keys": [f"{name}_eval"], "default_status": "RUNNING", **more})


def test_they_go_with_their_agent_and_no_other():
    one, both = agent(), sensor("both", assets=["helper_answer", "other_answer"], checks=[])
    everything = [one, its_tests(), sensor(), schedule(), agent("other"), its_tests("other"), sensor("other"), schedule("other"), both, schedule("all", asset_keys=["helper_eval", "sales"])]
    assert sorted(pieces_of(everything, one)) == ["helper_eval", "helper_tests_schedule", "helper_warnings"]


def project(folder: Path, *components):
    for c in components:
        (folder / "src/shop/defs" / c.id).mkdir(parents=True)
        (folder / "src/shop/defs" / c.id / "defs.yaml").write_text(yaml.safe_dump({"type": c.component_type, "attributes": c.attributes}))
    return C(components=list(components))


def saved(folder: Path, name="helper_warnings"):
    return yaml.safe_load((folder / "src/shop/defs" / name / "defs.yaml").read_text())["attributes"]


def test_a_step_with_another_name_is_watched_again(tmp_path):
    p = project(tmp_path, agent(steps=("read", "reply", "extra"), when=("extra",)), its_tests(), sensor())
    assert agent_asking.follow(p, tmp_path)
    assert saved(tmp_path)["assets"] == p.components[2].attributes["assets"] == ["helper_reply"]
    assert saved(tmp_path)["checks"] == ["helper_eval:helper_eval_check"]
    assert not agent_asking.follow(p, tmp_path)


def health(name="helper", **more):
    return C(id=f"{name}_health", component_type=f"{P}AgentHealthChecksComponent", attributes={"asset_key": f"{name}_answer", "result_keys": [f"{name}_read", f"{name}_answer"], **more})


def test_checks_on_cost_and_ratings_go_with_it_and_keep_up(tmp_path):
    watches = ["helper_answer:usual_cost", "helper_eval:helper_eval_check"]
    assert sorted(pieces_of([agent(), its_tests(), sensor(checks=watches), health(), health("other")], agent())) == ["helper_eval", "helper_health", "helper_warnings"]
    p = project(tmp_path, agent(steps=("read", "reply")), its_tests(), sensor(checks=watches), health(max_times_usual=3))
    assert agent_asking.follow(p, tmp_path)
    assert saved(tmp_path, "helper_health") == {"asset_key": "helper_reply", "result_keys": ["helper_read", "helper_reply"], "max_times_usual": 3}
    assert saved(tmp_path)["checks"] == ["helper_reply:usual_cost", "helper_eval:helper_eval_check"] and not agent_asking.follow(p, tmp_path)


def test_without_tests_only_the_runs_are_watched_and_with_neither_it_goes(tmp_path):
    p = project(tmp_path, agent(), agent("other"), sensor(), sensor("other", assets=None))
    assert agent_asking.follow(p, tmp_path)
    assert "checks" not in saved(tmp_path) and saved(tmp_path)["assets"] == ["helper_answer"]
    assert [c.id for c in p.components] == ["helper", "other", "helper_warnings"] and not (tmp_path / "src/shop/defs/other_warnings").exists()


def test_what_somebody_added_to_it_stays(tmp_path):
    p = project(tmp_path, agent(steps=("reply",)), its_tests(), sensor(assets=["helper_answer", "sales"]))
    agent_asking.follow(p, tmp_path)
    assert saved(tmp_path)["assets"] == ["helper_reply", "sales"]


# What agentWarnings.test.ts expects to be written.
WRITTEN = json.loads((Path(__file__).parent / "fixtures/agent_warnings.json").read_text())
KINDS = {"sensor": ("sensors/failure_alert_sensor", "FailureAlertSensorComponent"), "schedule": ("schedules/cron_schedule", "CronScheduleComponent"),
         "health": ("asset_checks/agent_health_checks", "AgentHealthChecksComponent")}


def library() -> Path | None:
    """The component library: COMPONENT_LIBRARY names a checkout, or it is installed."""
    if os.environ.get("COMPONENT_LIBRARY"):
        return Path(os.environ["COMPONENT_LIBRARY"])
    spec = importlib.util.find_spec("dagster_community_components")
    return Path(spec.origin).parent if spec and spec.origin else None


@pytest.mark.skipif(library() is None, reason="the component library isn't here")
@pytest.mark.parametrize("what", KINDS)
def test_the_library_takes_what_is_written(what, tmp_path):
    folder, cls = KINDS[what]
    known = json.loads((library() / folder / "schema.json").read_text())["attributes"]
    spec = importlib.util.spec_from_file_location(f"library_{what}", library() / folder / "component.py")
    sys.modules[spec.name] = module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    for case in WRITTEN:
        if not case[what]:
            continue
        attributes = {k: v for k, v in case[what].items() if k != "name"}
        assert set(attributes) <= set(known)
        for connection in case["connections"]:
            (tmp_path / "defs" / connection["id"]).mkdir(parents=True, exist_ok=True)
            (tmp_path / "defs" / connection["id"] / "defs.yaml").write_text(yaml.safe_dump({"type": connection["component_type"], "attributes": connection["attributes"]}))
        defs = getattr(module, cls).resolve_from_yaml(yaml.safe_dump(attributes)).build_defs(C(path=tmp_path / "defs" / "x"))
        if what == "health":
            assert [k.name for c in defs.asset_checks for k in c.check_keys] == ["usual_cost", "good_ratings"]
            continue
        assert [d.name for d in [*(defs.sensors or []), *(defs.schedules or [])]] == [attributes.get("sensor_name") or attributes["schedule_name"]]
