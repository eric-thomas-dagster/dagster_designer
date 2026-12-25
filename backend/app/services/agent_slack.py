"""What connects an agent to Slack: the sensor that starts it, the tool that reads the message, and the step that replies.

Designer adds these with the agent (frontend/src/lib/agentSlack.ts), so they go when it goes. Left behind, the sensor would
keep picking up messages that nothing answers.
"""
from typing import Any, Iterable, List


def _short(component_type: str) -> str:
    return (component_type or "").rsplit(".", 1)[-1].removesuffix("Component")


def pieces_of(components: Iterable[Any], agent: Any) -> List[str]:
    """The ids of the components that only connect `agent` to Slack."""
    if _short(agent.component_type) != "AgenticPipeline":
        return []
    settings = agent.attributes or {}
    steps = [s for s in settings.get("steps") or [] if isinstance(s, dict)]
    makes = {f"{settings.get('asset_name_prefix')}_{s.get('id')}" for s in steps}
    servers = {(s.get("server") or {}).get("server_resource_key") for s in steps if s.get("op") == "mcp_call"} - {None}

    def listed(value: Any) -> set:
        return set(value) if isinstance(value, list) else {value}

    replies = {c.id: (c.attributes or {}).get("asset_name") for c in components
               if _short(c.component_type) == "SlackReply" and listed((c.attributes or {}).get("upstream_asset_key")) <= makes}
    own = makes | set(replies.values())
    found = list(replies)
    for c in components:
        a = c.attributes or {}
        kind = _short(c.component_type)
        # One that also starts something else, or that another agent reads through, is not only this agent's.
        if kind == "SlackAgentRequestSensor" and listed(a.get("asset_selection")) <= own:
            found.append(c.id)
        elif kind == "SlackChatTools" and a.get("mcp_server_resource_key") in servers and not any(
                other.id != agent.id and f"'server_resource_key': {a['mcp_server_resource_key']!r}" in str(other.attributes or {}) for other in components if other.id != c.id):
            found.append(c.id)
    return found
