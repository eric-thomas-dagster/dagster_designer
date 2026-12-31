"""What connects an agent to Slack, Teams or whatever else starts it: the sensor, the tool that reads the message, the step that replies, and those
that send its answer to Teams or by email.

Designer adds these with the agent (frontend/src/lib/agentSlack.ts, agentSends.ts), so they go when it goes. Left behind, the sensor would
keep picking up messages that nothing answers, and a step that sends what isn't made any more stops the whole project loading.
"""
from typing import Any, Iterable, List


# The sensors that start an agent with what happened (frontend/src/lib/agentTriggers.ts).
_STARTERS = {"TeamsAgentRequestSensor", "EmailInboxSensor", "FailedRunAgentSensor", "GithubPullRequestAgentSensor", "JiraIssueSensor", "ZendeskTicketSensor",
             "KafkaMonitorSensor", "SQSMonitorSensor", "PubSubMonitorSensor", "RabbitMQMonitorSensor", "ServiceBusMonitorSensor"}


def _short(component_type: str) -> str:
    return (component_type or "").rsplit(".", 1)[-1].removesuffix("Component")


def makes_of(agent: Any) -> set:
    """The assets an agent can save, one for each of its steps."""
    settings = agent.attributes or {}
    return {f"{settings.get('asset_name_prefix')}_{s.get('id')}" for s in settings.get("steps") or [] if isinstance(s, dict)} if _short(agent.component_type) == "AgenticPipeline" else set()


def _reads(c: Any) -> set:
    a = c.attributes or {}
    return {k for f in ("upstream_asset_key", "upstream_asset_keys", "deps") for k in (a.get(f) if isinstance(a.get(f), list) else [a.get(f)]) if k}


def _sends_of(components: list, makes: set) -> dict:
    """{id: what it makes} of the table with the answer, and what sends that. A table something else reads too is not only for sending."""
    out = {}
    for table in components:
        name = (table.attributes or {}).get("asset_name")
        if _short(table.component_type) != "AgentResultToDataFrame" or not name or not _reads(table) or not _reads(table) <= makes:
            continue
        readers = [c for c in components if c.id != table.id and name in _reads(c)]
        if readers and all(_short(c.component_type) in ("MSTeamsMessageSend", "SmtpSendAsset") and _reads(c) == {name} for c in readers):
            out |= {c.id: (c.attributes or {}).get("asset_name") for c in [table, *readers]}
    return out


def pieces_of(components: Iterable[Any], agent: Any) -> List[str]:
    """The ids of the components that only start `agent`, read for it, post its answer, test it or say when it goes wrong."""
    if _short(agent.component_type) != "AgenticPipeline":
        return []
    components = list(components)
    steps = [s for s in (agent.attributes or {}).get("steps") or [] if isinstance(s, dict)]
    makes = makes_of(agent)
    servers = {(s.get("server") or {}).get("server_resource_key") for s in steps if s.get("op") == "mcp_call"} - {None}

    def listed(value: Any) -> set:
        return set(value) if isinstance(value, list) else {value}

    replies = {c.id: (c.attributes or {}).get("asset_name") for c in components
               if _short(c.component_type) in ("SlackReply", "TeamsReply") and listed((c.attributes or {}).get("upstream_asset_key")) <= makes} | _sends_of(components, makes)
    own = makes | set(replies.values())
    found = list(replies)
    for c in components:
        a = c.attributes or {}
        kind = _short(c.component_type)
        # One that also starts something else, or that another agent reads through, is not only this agent's.
        if kind == "AgentEval" and str(a.get("agent") or "").strip("/") == agent.id:
            found.append(c.id)
        elif kind == "SlackAgentRequestSensor" and listed(a.get("asset_selection")) <= own:
            found.append(c.id)
        elif kind in _STARTERS and (runs := listed(a.get("asset_selection") or a.get("asset_keys") or [])) and runs <= own:
            found.append(c.id)
        elif kind in ("SlackChatTools", "TeamsChatTools") and a.get("mcp_server_resource_key") in servers and not any(
                other.id != agent.id and f"'server_resource_key': {a['mcp_server_resource_key']!r}" in str(other.attributes or {}) for other in components if other.id != c.id):
            found.append(c.id)
    from .agent_warnings import goes_with
    return [*found, *goes_with(components, agent)]
