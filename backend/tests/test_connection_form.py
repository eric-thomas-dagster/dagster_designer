"""The plain form for a connection: people paste a key, the settings get the name of the variable it's kept in."""
import json

import pytest
from dotenv import dotenv_values

from app.services import connection_form as form
from app.services.connections import LookupProblem
from app.services.warehouse_recipe_service import env_value, parse_env

SLACK = {"attributes": {
    "resource_key": {"type": "string", "default": "slack_resource"},
    "token_env_var": {"type": "string", "label": "Token Env Var", "description": "Environment variable holding the Slack bot token. Omit if using webhook_url_env_var instead."},
    "connection_uri_env_var": {"type": "string", "description": "Env var holding a JSON blob"},
}}
POSTGRES = {"attributes": {
    "resource_key": {"type": "string", "default": "postgres_resource"},
    "host": {"type": "string", "required": True}, "port": {"type": "integer", "default": 5432},
    "password_env_var": {"type": "string", "required": True},
}}


def saved(folder):
    return dict(dotenv_values(folder / ".env"))


def test_the_form_has_no_talk_of_variables():
    token, *rest = form.fields(SLACK)
    assert (token["label"], token["help"], token["secret"], token["more"]) == ("Token", "Slack bot token. Omit if using webhook url instead.", True, False)
    assert [f["name"] for f in rest] == ["resource_key", "connection_uri_env_var"] and all(f["more"] for f in rest)


def test_a_pasted_key_goes_to_env_and_its_name_to_the_settings(tmp_path):
    assert form.settings_from(SLACK, "Slack", {"token_env_var": " xoxb-1 "}, tmp_path) == {"token_env_var": "SLACK_TOKEN"}
    assert saved(tmp_path) == {"SLACK_TOKEN": "xoxb-1"}
    assert form.settings_from(SLACK, "Slack", {"token_env_var": "xoxb-2"}, tmp_path) == {"token_env_var": "SLACK_TOKEN_2"}
    assert form.settings_from(SLACK, "Slack", {"token_env_var": "xoxb-1"}, tmp_path) == {"token_env_var": "SLACK_TOKEN"}


def test_changing_one_keeps_what_wasnt_typed(tmp_path):
    (tmp_path / ".env").write_text("PG=old\n", encoding="utf-8")
    now = {"host": "a", "password_env_var": "PG"}
    assert form.settings_from(POSTGRES, "Postgres", {"host": "b", "port": "5433"}, tmp_path, now) == {"host": "b", "port": 5433}
    assert saved(tmp_path) == {"PG": "old"}
    assert form.settings_from(POSTGRES, "Postgres", {"host": "b", "password_env_var": "new"}, tmp_path, now)["password_env_var"] == "PG"
    assert saved(tmp_path) == {"PG": "new"}


@pytest.mark.parametrize("schema,values,said", [
    (SLACK, {}, "at least one"), (POSTGRES, {"host": "a"}, "Fill in Password"), (POSTGRES, {"host": "a", "port": "x", "password_env_var": "p"}, "a number")])
def test_whats_missing_is_said_before_anything_is_saved(tmp_path, schema, values, said):
    with pytest.raises(LookupProblem, match=said):
        form.settings_from(schema, "X", values, tmp_path)
    assert not (tmp_path / ".env").exists()


def test_a_password_the_component_wants_typed_in_still_stays_out_of_the_settings(tmp_path):
    schema = {"attributes": {"password": {"type": "string"}}}
    assert form.settings_from(schema, "Trino", {"password": "pw"}, tmp_path) == {"password": "{{ env.TRINO_PASSWORD }}"}


def test_a_pasted_google_key_file_reads_back_whole(tmp_path):
    key = {"type": "service_account", "private_key": "-----BEGIN-----\nab'c\n-----END-----\n"}
    schema = {"attributes": {"gcp_credentials_env_var": {"type": "string", "required": True}}}
    name = form.settings_from(schema, "GoogleSheets", {"gcp_credentials_env_var": json.dumps(key, indent=2)}, tmp_path)["gcp_credentials_env_var"]
    assert json.loads(saved(tmp_path)[name]) == key


@pytest.mark.parametrize("value", ["plain", "a b", 'q"q', "it's", "C:\\new dir\\t", "l1\nl2", "a#b", "pa$$"])
def test_env_values_read_back_the_same(value):
    assert parse_env(f"X={env_value(value)}\n") == {"X": value}


@pytest.mark.parametrize("kind,service", [("x.AdyenIngestionComponent", "Adyen"), ("x.GoogleSheetsResourceComponent", "Google_Sheets"),
                                          ("x.SnowflakeQueryAssetComponent", "Snowflake"), ("AgentComponent", "Agent")])
def test_who_a_key_belongs_to(kind, service):
    assert form.service_words(kind) == service


def test_the_same_key_pasted_in_two_steps_is_kept_once(tmp_path):
    first = form.keep_secret(tmp_path, "x.AdyenIngestionComponent", "api_key_env_var", "k1")
    assert form.usual_name("api_key_env_var", form.service_words("x.AdyenIngestionComponent")) == "ADYEN_API_KEY"
    assert first == "ADYEN_API_KEY" == form.keep_secret(tmp_path, "x.AdyenSinkComponent", "api_key_env_var", " k1 ")
    assert saved(tmp_path) == {"ADYEN_API_KEY": "k1"}


def test_a_general_login_keeps_only_what_its_service_needs(tmp_path):
    def only(*services):
        return {"type": "string", "x-dagster-visible-when": {"field": "service", "values": list(services)}}
    schema = {"attributes": {
        "resource_key": {"type": "string", "default": "service_login"}, "service": {"type": "string", "required": True, "enum": ["Zoom", "PayPal"]},
        "base_url": only("Zoom"), "base_url_env_var": only("PayPal"), "secret_env_var": only("Zoom", "PayPal"), "client_id_env_var": only("PayPal")}}
    shown = {f["name"]: f for f in form.fields(schema)}
    assert shown["client_id_env_var"]["visible_when"]["values"] == ["PayPal"] and not shown["base_url"]["more"] and "base_url_env_var" in shown
    typed = {"service": "Zoom", "secret_env_var": "s", "client_id_env_var": "left over from PayPal"}
    assert form.settings_from(schema, "Zoom", typed, tmp_path) == {"service": "Zoom", "secret_env_var": "ZOOM_SECRET"}
    assert saved(tmp_path) == {"ZOOM_SECRET": "s"}


def test_a_duckdb_connection_asks_for_the_file_and_nothing_else(tmp_path):
    schema = {"component_type": "x.DuckDBResourceComponent", "attributes": {
        "resource_key": {"type": "string", "default": "duckdb_resource"}, "database": {"type": "string", "default": ":memory:"},
        "quack_remote": {"type": "string"}, "quack_token": {"type": "string"}}}
    assert [(f["label"], f["required"], f["default"]) for f in form.fields(schema) if not f["more"]] == [("Database file", True, None)]
    assert form.settings_from(schema, "DuckDB", {"database": '"C:\\data\\shop.duckdb"'}, tmp_path)["database"] == "C:\\data\\shop.duckdb"
    with pytest.raises(LookupProblem, match="Database file"):
        form.settings_from(schema, "DuckDB", {}, tmp_path)


def test_a_key_kept_somewhere_else_is_given_by_its_name(tmp_path):
    """Such as one that is on Dagster+ already."""
    assert form.settings_from(SLACK, "Slack", {"token_env_var": {"variable": " MY_SLACK "}}, tmp_path) == {"token_env_var": "MY_SLACK"}
    assert form.settings_from({"attributes": {"password": {"type": "string"}}}, "Trino", {"password": {"variable": "PW"}}, tmp_path) == {"password": "{{ env.PW }}"}
    now = {"host": "a", "password_env_var": "OLD"}
    assert form.settings_from(POSTGRES, "Postgres", {"password_env_var": {"variable": "NEW"}}, tmp_path, now)["password_env_var"] == "NEW"
    assert not (tmp_path / ".env").exists()
    with pytest.raises(LookupProblem, match="letters, numbers"):
        form.settings_from(SLACK, "Slack", {"token_env_var": {"variable": "xoxb-12 3"}}, tmp_path)
    with pytest.raises(LookupProblem, match="Fill in Password"):
        form.settings_from(POSTGRES, "Postgres", {"host": "a", "password_env_var": {"variable": ""}}, tmp_path)


@pytest.mark.asyncio
async def test_the_form_says_what_a_pasted_key_would_be_called(tmp_path, monkeypatch):
    """So that it can be looked up on Dagster+ under that very name."""
    from types import SimpleNamespace
    from app.api import connections as api
    schema = {"attributes": {"token_env_var": {"type": "string"}, "webhook_url_env_var": {"type": "string", "default": "HOOK"}, "host": {"type": "string"}}}

    async def found(_id):
        return {"component_type": "x.SlackResourceComponent", "category": "resource"}, schema

    async def nothing(_project):
        return None
    step = SimpleNamespace(id="s", component_type="x.SlackResourceComponent", attributes={"token_env_var": "OLD_TOKEN"})
    monkeypatch.setattr(api, "_schema", found)
    monkeypatch.setattr(api, "_project", lambda _id: SimpleNamespace(components=[step]))
    monkeypatch.setattr(api.connections, "learn_default_keys", nothing)
    monkeypatch.setattr(api.project_service, "_get_project_dir", lambda _p: tmp_path)

    async def names(**k):
        return {f["name"]: f.get("saves_as") for f in (await api.connection_form_for("p", "slack_resource", **k))["fields"]}
    assert await names() == {"token_env_var": "SLACK_TOKEN", "webhook_url_env_var": "HOOK", "host": None}
    assert (await names(step="s"))["token_env_var"] == "OLD_TOKEN"
    schema["attributes"]["service"] = {"type": "string"}  # a general login is named after a service
    assert (await names())["token_env_var"] is None
    assert (await names(service="HubSpot"))["token_env_var"] == "HUBSPOT_TOKEN"


def test_labels_are_words_and_the_rare_address_of_a_storage_service_waits():
    out = {f["name"]: f for f in form.fields({"component_type": "x.S3BucketResourceComponent", "attributes": {
        "region_name": {"type": "string"}, "aws_access_key_id_env_var": {"type": "string"}, "endpoint_url": {"type": "string"}, "account_id": {"type": "string"}}})}
    assert out["aws_access_key_id_env_var"]["label"] == "AWS Access Key ID" and out["account_id"]["label"] == "Account ID"
    assert out["region_name"]["label"] == "Region" and out["endpoint_url"]["more"]
