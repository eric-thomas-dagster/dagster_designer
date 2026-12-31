"""A short, plain form for setting up a connection, made from its component's schema.

The components ask for the *name of an environment variable* holding a password. People have the password. Here they paste
it, and Designer picks the variable's name, saves the value in the project's `.env` and puts the name in the settings.
"""
import json
import re
from pathlib import Path
from typing import Any

import yaml

from . import connections
from .connections import LookupProblem
from .warehouse_recipe_service import read_env_file

_SECRET = re.compile(r"^(password|api_key|token|bearer_token|private_key|integration_key|quack_token|client_secret|secret)$")
_LONG = re.compile(r"credentials|json|pem|(^|_)private_key$")
_USUAL = re.compile(r"^(host|hosts|port|database|username|user|account|account_id|base_url|url|subdomain|domain|project|project_id|"
                    r"region|region_name|warehouse|auth_mode|auth_type|workspace_id|endpoint_url|server|path|database_path)$")
_RARE_SECRET = re.compile(r"connection_uri|session_token|passphrase|private_key|refresh_token|security_token")


# What the library's own words leave unclear to someone who only has a file.
_S3 = {
    "region_name": {"label": "Region", "help": "Where the bucket is, for example us-east-1."},
    "endpoint_url": {"label": "Address of the storage service", "more": True, "help": "Leave it empty for Amazon S3. Other services that work the same way, such as Cloudflare R2 or MinIO, give you an address."},
    "profile_name": {"label": "AWS profile", "help": "A sign-in saved by the AWS command line on this computer, to use instead of keys."},
    "aws_session_token_env_var": {"label": "AWS session token", "help": "Only for temporary keys."},
    "aws_session_token": {"label": "AWS session token", "help": "Only for temporary keys."},
}
_IN_PLAIN_WORDS = {"S3BucketResourceComponent": _S3, "S3ResourceComponent": _S3, "SnowflakeResourceComponent": {
    "pat_env_var": {"label": "Access token", "help": "A programmatic access token (PAT), to use instead of a password."},
}, "SlackResourceComponent": {
    "token_env_var": {"label": "Bot token", "help": "Starts with xoxb-. With it, steps can post in any channel the app was added to, ask for approval and read answers."},
    "webhook_url_env_var": {"label": "Webhook address", "more": True, "help": "Can only post, and only in one channel. Not needed with a bot token."},
}, "MySQLResourceComponent": {
    "ssl_disabled": {"label": "Turn off encryption", "help": "Only for a server without SSL, such as one on your own computer."},
}, "DuckDBResourceComponent": {
    "database": {"label": "Database file", "required": True, "default": None, "path": True,
                 "help": "The full path of your DuckDB file, like C:\\data\\shop.duckdb. A database on MotherDuck starts with md:"},
    "quack_token": {"more": True}, "quack_remote": {"more": True},
}, "ContextSqlToolServerComponent": {
    "context_local_dir": {"label": "Folder with your list of tables", "path": True, "folder": True, "more": False, "ask": True,
                          "help": "Agents can only use the tables listed there. It holds a “tables” folder with one YAML file for each table."},
    "context_repo": {"label": "Or a GitHub repository with that list", "more": False, "ask": True, "help": "Written as owner/repository. Leave it empty if you chose a folder."},
    "duckdb_path": {"label": "DuckDB file", "path": True, "more": False, "ask": True, "help": "If your data is in a DuckDB file. Otherwise, choose a database below."},
    "warehouse": {"label": "Database", "more": False, "ask": True, "help": "Agents can only read from it, never change anything."},
    "context_github_token_env_var": {"label": "GitHub token", "more": True, "help": "Only for a private repository."},
}}
# Kept in .env like a key, but nothing to hide while typing.
_OPEN = re.compile(r"(^|_)(host|hosts|port|user|username|account|region|url|project|project_id|database|email|domain)$")


def is_secret(name: str) -> bool:
    return name.endswith("_env_var") or bool(_SECRET.match(name))


# Wider than the form's own list: it is better to ask about one setting too many than to put a password on GitHub.
_HOLDS_SECRET = re.compile(r"(password|passphrase|secret|api_key|private_key|secret_key|access_key|access_token|auth_token|refresh_token|bearer_token|session_token|security_token|quack_token|workspace_token|integration_key)$|^token$")


def typed_secrets(*settings: Any) -> list[str]:
    """The settings, in words, that hold a password or key itself where only the name of a saved one belongs."""
    found: list[str] = []

    def look(name: str, value: Any) -> None:
        if isinstance(value, dict):
            for k, v in value.items():
                look(str(k), v)
        elif isinstance(value, list):
            for v in value:
                look(name, v)
        elif isinstance(value, str) and value.strip() and (is_secret(name) or _HOLDS_SECRET.search(name)) and "{{" not in value:
            # "NAME" or "${NAME}" is where to find it. Anything else in such a setting is the thing itself.
            if not (name.endswith("_env_var") and re.fullmatch(r"\$?\{?[A-Za-z_][A-Za-z0-9_]*\}?", value.strip())):
                found.append(_plain(name).replace("_", " "))

    for s in settings:
        if isinstance(s, str):
            try:
                docs = list(yaml.safe_load_all(s))
            except yaml.YAMLError:
                continue
            for d in docs:
                look("", d)
        else:
            look("", s)
    return list(dict.fromkeys(found))


def _plain(name: str) -> str:
    return name.removesuffix("_env_var")


def _label(name: str, spec: dict[str, Any]) -> str:
    label = str(spec.get("label") or spec.get("title") or _plain(name).replace("_", " ").title())
    label = re.sub(r"\s*\bEnv(ironment)?\s*Var(iable)?( Name)?\b", "", label, flags=re.I).strip() or label
    return re.sub(r"\b(Api|Id|Url|Sql|Aws|Gcp|Ssl|Tls|Sas|Json|Http|Ssh)\b", lambda m: m[0].upper(), label)


def _help(text: str) -> str:
    text = re.sub(r"^\w+\s*=\s*'\w+'\s*:\s*", "", text.strip())  # the form shows it only then
    text = re.sub(r"^(name of )?(the |an? )?env(ironment)?[ -]?var(iable)?( name)?( that)?( holding| containing| contains| holds| with| for)?( the| an?)?\s+",
                  "", text.strip(), flags=re.I)
    text = re.sub(r"\b(\w+?)_env_var\b", lambda m: m[1].replace("_", " "), text)
    text = re.sub(r"\b(optional )?env var(iable)? holding ", "", text, flags=re.I)
    text = re.sub(r"\s*Set this or [\w ]+\.", "", text)  # both halves of that choice are one box here
    return text[:1].upper() + text[1:]


def _shown(spec: dict[str, Any], values: dict[str, Any]) -> bool:
    """Whether the settings chosen so far call for this one (the library's `x-dagster-visible-when`)."""
    rules = spec.get("x-dagster-visible-when") or []
    return all(values.get(r["field"]) in r["values"] for r in (rules if isinstance(rules, list) else [rules]))


def fields(schema: dict[str, Any]) -> list[dict[str, Any]]:
    attributes = schema.get("attributes") or {}
    out = []
    for name, spec in attributes.items():
        secret, required, kind = is_secret(name), bool(spec.get("required")), str(spec.get("type") or "string")
        if name.endswith("_env_var") and _plain(name) in attributes and not required and not spec.get("x-dagster-visible-when"):
            continue  # the same setting twice: typed in, or through a variable
        if kind in ("object", "array") and not required:
            continue
        usual = bool(_USUAL.match(name)) or (secret and not _RARE_SECRET.search(name))
        out.append({
            "name": name, "label": "Name" if name == "resource_key" else _label(name, spec),
            "help": "What steps call this connection." if name == "resource_key" else _help(str(spec.get("description") or "")),
            "type": kind, "required": required and name != "resource_key", "secret": secret, "open": secret and bool(_OPEN.search(_plain(name))), "long": secret and bool(_LONG.search(_plain(name))),
            "default": None if secret else spec.get("default"), "options": spec.get("enum") or None,
            "more": name == "resource_key" or not (required or usual or spec.get("x-dagster-visible-when")),
            "visible_when": spec.get("x-dagster-visible-when"), "label_by": spec.get("x-dagster-label-by"),
        })
    clearer = _IN_PLAIN_WORDS.get(str(schema.get("component_type") or "").split(".")[-1], {})
    out = [{**f, **clearer.get(f["name"], {})} for f in out]
    if all(f["more"] for f in out):
        for f in out:
            f["more"] = f["name"] == "resource_key"
    told = list(clearer)
    return sorted(out, key=lambda f: (f["more"], not f["required"], told.index(f["name"]) if f["name"] in told else len(told)))


def _typed(field: dict[str, Any], value: Any) -> Any:
    kind = field["type"]
    if isinstance(value, str):
        value = value.strip()
        if field.get("path"):
            value = value.strip('"')  # as Windows copies it
        try:
            if kind == "integer":
                return int(value)
            if kind == "number":
                return float(value)
            if kind == "boolean":
                return value.lower() == "true"
            if kind in ("object", "array"):
                return json.loads(value)
        except ValueError as e:
            raise LookupProblem(f"{field['label']} has to be {'a number' if kind in ('integer', 'number') else 'valid JSON'}.") from e
    return value


_KIND = re.compile(r"(Component|Ingestion|Asset|Sink|Source|Reader|Writer|Sensor|Check|Job|Resource|Trigger|Workspace|Agent|Query|To)$")


def service_words(component_type: str) -> str:
    """'x.AdyenIngestionComponent' -> 'Adyen': who a key belongs to, for naming its variable."""
    name = full = component_type.split(".")[-1].removesuffix("Component")
    while (shorter := _KIND.sub("", name)) and shorter != name:
        name = shorter
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name or full)


def keep_secret(folder: Path, component_type: str, field: str, value: str) -> str:
    """Save a pasted key and give back the name of the variable it's in (an existing one if it's already saved)."""
    value = connections.one_line(value.strip())
    variable = _variable(field, service_words(component_type), None, value, read_env_file(folder))
    connections.save_key(folder, variable, value)
    return variable


def usual_name(name: str, service: str) -> str:
    """What a key for this setting is called when nothing else has that name."""
    prefix, end = re.sub(r"\W+", "_", service).upper(), _plain(name).upper()
    return end if end.startswith(prefix) else f"{prefix}_{end}"


def _variable(name: str, service: str, default: str | None, value: str, saved: dict[str, str]) -> str:
    """The variable to keep a new secret in: one that already holds it, else a readable name nobody uses."""
    same = next((k for k, v in saved.items() if v == value), None)
    if same:
        return same
    base = default or usual_name(name, service)
    found, i = base, 2
    while saved.get(found):
        found, i = f"{base}_{i}", i + 1
    return found


def settings_from(schema: dict[str, Any], service: str, values: dict[str, Any], folder: Path, now: dict[str, Any] | None = None) -> dict[str, Any]:
    """The component's settings for what was typed, with every secret saved in `.env`. `now`: the settings of one being changed."""
    attributes, saved, out, keys = schema.get("attributes") or {}, read_env_file(folder), {}, {}
    given = 0
    known = [f for f in fields(schema) if _shown(attributes[f["name"]], {**(now or {}), **values})]
    for f in known:
        name, value = f["name"], values.get(f["name"])
        named = str(value.get("variable") or "").strip() if f["secret"] and isinstance(value, dict) else None
        if named:  # a key that is kept somewhere else, such as on Dagster+: only its name is known here
            if not re.fullmatch(r"[A-Za-z_]\w*", named):
                raise LookupProblem(f"{f['label']}: the name of a key has only letters, numbers and underscores. Paste the key itself in the other box.")
            out[name] = named if name.endswith("_env_var") else "{{ env." + named + " }}"
            given += 1
            continue
        if named is not None:
            value = None
        empty = value is None or (isinstance(value, str) and not value.strip())
        had = (now or {}).get(name)
        default = attributes[name].get("default")
        if f["secret"]:
            if not empty:
                value = connections.one_line(str(value).strip())
                pointed = re.search(r"\w+$", str(had).rstrip(" })\"'")) if had else None
                old = pointed[0] if pointed and (name.endswith("_env_var") or "env" in str(had)) else None
                variable = old or _variable(name, service, default if name.endswith("_env_var") else None, value, {**saved, **keys})
                keys[variable] = value
                out[name] = variable if name.endswith("_env_var") else "{{ env." + variable + " }}"
                given += 1
            elif had is None and name.endswith("_env_var") and default:
                out[name] = default  # say it out loud, so the page can tell whether that key is there
                given += bool(connections.has_value(saved, default))
        elif not empty:
            value = _typed(f, value)
            if had is not None or value != default:
                out[name] = value
            given += name != "resource_key" and value != default
        if f["required"] and empty and had is None:
            raise LookupProblem(f"Fill in {f['label']}.")
    if now is None and not given and any(f["secret"] for f in known):
        raise LookupProblem("Fill in at least one of the keys, so it can sign in.")
    for variable, value in keys.items():
        connections.save_key(folder, variable, value)
    return out
