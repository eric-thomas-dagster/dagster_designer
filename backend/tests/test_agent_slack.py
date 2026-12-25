from types import SimpleNamespace as C

from app.services.agent_slack import pieces_of

P = "dagster_community_components."


def agent(name="helper", key="helper_slack"):
    return C(id=name, component_type=f"{P}AgenticPipelineComponent", attributes={"asset_name_prefix": name, "steps": [
        {"id": "slack_message", "op": "mcp_call", "server": {"server_resource_key": key}}, {"id": "answer", "op": "llm_call"}]})


def pieces(name="helper"):
    return [
        C(id=f"{name}_slack", component_type=f"{P}SlackChatToolsComponent", attributes={"mcp_server_resource_key": f"{name}_slack"}),
        C(id=f"{name}_slack_reply", component_type=f"{P}SlackReplyComponent", attributes={"asset_name": f"{name}_slack_reply", "upstream_asset_key": f"{name}_answer"}),
        C(id=f"{name}_slack_messages", component_type=f"{P}SlackAgentRequestSensorComponent", attributes={"asset_selection": [f"{name}_answer", f"{name}_slack_reply"]}),
    ]


def test_only_the_pieces_of_that_agent():
    one, two = agent(), agent("other", "other_slack")
    everything = [one, *pieces(), two, *pieces("other")]
    assert sorted(pieces_of(everything, one)) == ["helper_slack", "helper_slack_messages", "helper_slack_reply"]


def test_what_something_else_uses_too_stays():
    one, two = agent(), agent("other")  # reads through the first one's tool
    tools, reply, sensor = pieces()
    sensor.attributes["asset_selection"].append("sales")
    assert pieces_of([one, two, tools, reply, sensor], one) == ["helper_slack_reply"]


def test_nothing_goes_with_other_steps():
    step = C(id="sales", component_type=f"{P}DataframeFromCsvComponent", attributes=None)
    assert pieces_of([step, *pieces()], step) == []
