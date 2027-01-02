"""Which step's file makes something that is live on Dagster+ (an asset, a check, a schedule, a sensor, a job), and that file without it."""
import re
from typing import Any

from . import plus_change
from .agent_change import _BETWEEN, _attributes, _class, _parts, _strings

# What runs or looks at assets, so an asset's name in it says nothing about who makes the asset.
_NOT_ASSETS = re.compile(r"Check|Schedule|Sensor|Job|Resource|Quality|Freshness|Anomaly")
OWN_CHECKS = {"column_schema_change"}  # what a step that makes a table checks by itself
_CHECKS = re.compile(r"Check|Quality|Freshness|Anomaly|Monitor")
_NAMES = {"asset": ("asset_name", "asset_key", "key", "name"), "connection": ("resource_key", "mcp_server_resource_key")}


def _said(a: dict[str, Any]) -> set[str]:
    """Every name in its settings: also those that settings are listed under, and each of "a, b"."""
    return {s.strip() for v in _strings(a) for s in v.split(",")} | {str(k) for v in a.values() if isinstance(v, dict) for k in v}


def _folder(path: str) -> str:
    return path.split("/")[-2] if "/" in path else ""


def _makes(a: dict[str, Any]) -> set[str]:
    """The names in its lists of things it makes: [{name: a}, {asset_key: b}]."""
    return {str(row[k]) for v in a.values() if isinstance(v, list) for row in v if isinstance(row, dict) for k in ("asset_name", "asset_key", "key") if isinstance(row.get(k), str)}


def _asset(a: dict[str, Any], key: str) -> list[bool]:
    prefix = a.get("asset_name_prefix")
    return [a.get("asset_name") == key, bool(prefix) and key.startswith(f"{prefix}_"), a.get("step_execution") == "asset_per_step" and key.startswith(f"{a.get('asset_name')}_steps/"),
            key in (a.get("asset_key"), a.get("key"), a.get("name")), key in _makes(a)]


def _automation(a: dict[str, Any], kind: str, name: str) -> list[bool]:
    return [a.get(f"{kind}_name") == name, kind == "job" and name == f"{a.get('schedule_name')}_job", a.get("name") == name, any(v == name for v in a.values())]


def _check(a: dict[str, Any], asset: str, name: str) -> list[bool]:
    said = _said(a)
    here = asset in said or asset.replace("/", "__") in said
    return [here and a.get("check_name") == name, here and name in said, here and name not in OWN_CHECKS]


def find(texts: dict[str, str], kind: str, name: str, asset: str = "") -> tuple[str, int] | None:
    """(file, which part of it) of the one step that makes it. None when no file says so, or more than one could."""
    rows = [(path, i, _class(doc["type"]), _attributes(doc)) for path, text in texts.items() for i, (_, doc) in enumerate(_parts(text)) if isinstance(doc, dict) and doc.get("type")]
    if kind == "asset":
        ranked = [(p, i, [*_asset(a, name), _folder(p) == name.split("/")[-1]]) for p, i, c, a in rows if not _NOT_ASSETS.search(c)]
        # "Website check" makes an asset too.
        ranked += [(p, i, [False] * 6 + [a.get("asset_name") == name and _folder(p) == name.split("/")[-1]]) for p, i, c, a in rows if _NOT_ASSETS.search(c)]
    elif kind == "check":
        ranked = [(p, i, _check(a, asset, name)) for p, i, c, a in rows if _CHECKS.search(c)]
    else:
        ranked = [(p, i, [*_automation(a, kind, name), _folder(p) == name]) for p, i, c, a in rows if not (kind == "job" and "Resource" in c)]
    for at in range(max((len(r) for *_, r in ranked), default=0)):
        fits = [(p, i) for p, i, r in ranked if r[at : at + 1] == [True]]
        if fits:
            return fits[0] if len(fits) == 1 else None
    return None


def used_by(texts: dict[str, str], path: str, part: int, names: set[str]) -> list[str]:
    """The other steps that mention any of these names, by their folder."""
    out = []
    for p, text in texts.items():
        for i, (_, doc) in enumerate(_parts(text)):
            if (p, i) != (path, part) and names & _said(_attributes(doc)):
                out.append(_folder(p) or p)
    return list(dict.fromkeys(out))


def names_of(attributes: dict[str, Any], kind: str, name: str) -> set[str]:
    """What other steps can call it, and what else its step makes."""
    return {name, *(attributes[k] for k in _NAMES.get(kind, ()) if isinstance(attributes.get(k), str)), *(_makes(attributes) if kind == "asset" else ())}


def without(text: str, part: int) -> str | None:
    """The file without this part, or None when nothing else is in it."""
    parts = [p for p, _ in _parts(text)]
    del parts[part]
    if part and _BETWEEN.fullmatch(parts[part - 1]):  # the line between it and the one before
        del parts[part - 1]
    elif parts and _BETWEEN.fullmatch(parts[0]):
        del parts[0]
    left = "".join(parts)
    if not any(line.strip() and not line.lstrip().startswith("#") for line in left.splitlines()):
        return None
    return left.replace("\n", "\r\n") if "\r\n" in text else left


def files_without(path: str, text: str, part: int, paths: list[str]) -> list[dict[str, Any]]:
    """The change that takes a step out: the rest of its file, or its whole folder when nothing else is in there."""
    left = without(text, part)
    folder = path.rsplit("/", 1)[0] + "/"
    if left is not None:
        return [{"path": path, "before": text, "after": left}]
    beside = [p for p in paths if p.startswith(folder) and p != path]
    if any(p.endswith("/defs.yaml") for p in beside):
        raise plus_change.ChangeError("Other steps are in folders inside this one, so it can't be removed from here.")
    # Without its defs.yaml, Dagster would read what is left in the folder in another way.
    return [{"path": path, "before": text, "after": None}, *({"path": p, "before": None, "after": None} for p in beside)]
