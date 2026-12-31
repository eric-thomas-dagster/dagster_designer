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


def test_whatever_starts_it_goes_too():
    one = agent()
    sensor = C(id="helper_zendesk", component_type=f"{P}ZendeskTicketSensorComponent", attributes={"asset_keys": ["helper_answer"]})
    queue = C(id="queue", component_type=f"{P}KafkaMonitorSensorComponent", attributes={"job_name": "nightly"})
    shared = C(id="shared", component_type=f"{P}JiraIssueSensorComponent", attributes={"asset_keys": ["helper_answer", "sales"]})
    reply = C(id="helper_teams_reply", component_type=f"{P}TeamsReplyComponent", attributes={"asset_name": "helper_teams_reply", "upstream_asset_key": "helper_answer"})
    teams = C(id="helper_teams", component_type=f"{P}TeamsAgentRequestSensorComponent", attributes={"asset_selection": ["helper_answer", "helper_teams_reply"]})
    assert sorted(pieces_of([one, sensor, queue, shared, reply, teams], one)) == ["helper_teams", "helper_teams_reply", "helper_zendesk"]


def sends(name="helper"):
    return [
        C(id=f"{name}_message", component_type=f"{P}AgentResultToDataFrameComponent", attributes={"asset_name": f"{name}_message", "upstream_asset_key": f"{name}_answer"}),
        C(id=f"{name}_teams", component_type=f"{P}MSTeamsMessageSendComponent", attributes={"asset_name": f"{name}_teams", "upstream_asset_key": f"{name}_message"}),
        C(id=f"{name}_email", component_type=f"{P}SmtpSendAssetComponent", attributes={"asset_name": f"{name}_email", "upstream_asset_key": f"{name}_message"}),
    ]


def test_what_sends_its_answer_goes_too_and_what_starts_all_of_it():
    one = agent()
    starts = C(id="helper_failed_run", component_type=f"{P}FailedRunAgentSensorComponent", attributes={"asset_selection": ["helper_answer", "helper_message", "helper_email"]})
    assert sorted(pieces_of([one, starts, *sends(), *sends("other")], one)) == ["helper_email", "helper_failed_run", "helper_message", "helper_teams"]


def test_a_table_that_something_else_reads_stays():
    one = agent()
    report = C(id="report", component_type=f"{P}DataframeToCsvComponent", attributes={"asset_name": "report", "upstream_asset_key": "helper_message"})
    assert pieces_of([one, *sends(), report], one) == []
    assert pieces_of([one, sends()[0]], one) == []
