from app.api.templates_registry import ComponentTemplate


def test_the_listing_keeps_what_each_component_is():
    """The step form finds "Slack Resource" as the connection to set up by its component_type."""
    entry = ComponentTemplate(
        id="slack_resource", name="Slack Resource", category="resource", description="d", path="resources/slack_resource",
        component_type="dagster_community_components.SlackResourceComponent",
        readme_url="r", component_url="c", example_url="e",
    )
    assert entry.model_dump()["component_type"] == "dagster_community_components.SlackResourceComponent"
