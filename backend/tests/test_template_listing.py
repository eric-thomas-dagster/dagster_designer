from app.api.templates_registry import ComponentTemplate


def test_the_listing_keeps_what_each_component_is():
    """The step form finds "Slack Resource" as the connection to set up by its component_type."""
    entry = ComponentTemplate(
        id="slack_resource", name="Slack Resource", category="resource", description="d", path="resources/slack_resource",
        component_type="dagster_community_components.SlackResourceComponent",
        readme_url="r", component_url="c", example_url="e",
    )
    assert entry.model_dump()["component_type"] == "dagster_community_components.SlackResourceComponent"


def test_the_catalog_keeps_each_components_short_summary():
    from app.api.templates_registry import ComponentTemplate

    card = ComponentTemplate(id="sort", name="Sort", category="transform", description="Sort a DataFrame.", summary="Sort rows by one or more columns.",
                             path="p", readme_url="r", component_url="c", example_url="e")
    assert card.model_dump()["summary"] == "Sort rows by one or more columns."
