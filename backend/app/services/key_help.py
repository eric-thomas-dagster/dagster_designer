"""Where a service's key comes from: a link to the page that makes it, and what to do there."""
import json
from typing import Any
from urllib.parse import quote

# Everything the library's Slack steps and an agent in Slack use, so the app never has to be changed later.
_SLACK_APP = {
    "display_information": {"name": "Dagster", "description": "Posts results, answers questions and asks for approval."},
    "features": {"bot_user": {"display_name": "Dagster", "always_online": True}},
    "oauth_config": {"scopes": {"bot": [
        "chat:write", "channels:read", "channels:history", "groups:read", "groups:history", "im:history", "mpim:history",
        "reactions:read", "reactions:write", "files:write", "users:read", "users:read.email"]}},
}
_ATLASSIAN = ("https://id.atlassian.com/manage-profile/security/api-tokens", "Get an API token", ["Choose Create API token, give it a name and copy it."])

_WHERE: dict[str, tuple[str, str, list[str]]] = {
    "slack_resource": (
        f"https://api.slack.com/apps?new_app=1&manifest_json={quote(json.dumps(_SLACK_APP, separators=(',', ':')), safe='')}", "Make a Slack app",
        ["Pick your workspace, then choose Next and Create. The permissions are filled in already.",
         "Choose Install to Workspace (under Install App) and allow it.",
         "Copy the Bot User OAuth Token. It starts with xoxb-. Paste it here.",
         "In Slack, invite the app to each channel it should use: /invite @Dagster"]),
    "github_resource": ("https://github.com/settings/personal-access-tokens/new", "Get a GitHub token",
                        ["Choose the repositories it may use, and what it may do there.", "Choose Generate token and copy it."]),
    "notion_resource": ("https://www.notion.so/profile/integrations", "Get a Notion token",
                        ["Make a new integration for your workspace and copy its secret.",
                         "In Notion, open each page or database it should use, then ••• → Connections, and add it there."]),
    "openai_resource": ("https://platform.openai.com/api-keys", "Get an OpenAI key", ["Choose Create new secret key and copy it. The account needs some credit."]),
    "anthropic_resource": ("https://platform.claude.com/settings/keys", "Get a Claude key", ["Choose Create Key and copy it. The account needs some credit."]),
    "gemini_resource": ("https://aistudio.google.com/apikey", "Get a Gemini key", ["Choose Create API key and copy it."]),
    "airtable_resource": ("https://airtable.com/create/tokens", "Get an Airtable token",
                          ["Add the scopes data.records:read, data.records:write and schema.bases:read, and the bases it may use.", "Create it and copy it."]),
    "linear_resource": ("https://linear.app/settings/account/security", "Get a Linear key", ["Under Personal API keys, make a new one and copy it."]),
    "stripe_resource": ("https://dashboard.stripe.com/apikeys", "Get a Stripe key", ["A restricted key that can only read is enough for bringing data in."]),
    "jira_resource": _ATLASSIAN, "confluence_resource": _ATLASSIAN,
    "sendgrid_resource": ("https://app.sendgrid.com/settings/api_keys", "Get a SendGrid key", ["Choose Create API Key and copy it."]),
    "pinecone_resource": ("https://app.pinecone.io", "Get a Pinecone key", ["Open your project, then API keys."]),
    "datadog_resource": ("https://app.datadoghq.com/organization-settings/api-keys", "Get a Datadog key", ["Choose New Key and copy it."]),
    "hubspot_resource": ("https://app.hubspot.com/l/private-apps", "Get a HubSpot token", ["Make a private app with the scopes you need, and copy its access token."]),
    "supabase_resource": ("https://supabase.com/dashboard/project/_/settings/api-keys", "Get a Supabase key", ["Pick your project. The key and the address are on that page."]),
}


def where(component_id: str) -> dict[str, Any] | None:
    found = _WHERE.get(component_id)
    return {"url": found[0], "label": found[1], "steps": found[2]} if found else None


def google(name: str, server: str, port: int) -> dict[str, Any]:
    """Making the client that a sign-in to Google needs. One client does for every Google service."""
    program = server.split("//")[1].split(".")[0]  # gmailmcp
    api = {"gmailmcp": "gmail", "calendarmcp": "calendar-json", "drivemcp": "drive"}[program]
    return {"url": f"https://console.cloud.google.com/flows/enableapi?apiid={api}.googleapis.com,{program}.googleapis.com", "label": f"Turn on {name} for a Google project", "steps": [
        "Pick or make a project there and choose Enable.",
        "Open Google Auth Platform. The first time, choose Get started, give it any name and pick External.",
        "Under Audience, choose Publish app. Otherwise Google ends every sign-in after 7 days.",
        f"Under Clients, choose Create client and pick Web application. Under Authorized redirect URIs, add http://localhost:{port}/callback. Tick Use this client for an AI-powered agent: without it, Google turns accounts away.",
        "Download the JSON file Google offers, and choose it below. You do this once: it works for all your accounts and Google’s other services.",
        "When you sign in, Google may say it hasn’t verified the app. That app is your own: choose Advanced, then Go to it."]}
