"""The dbt project on the dbt page and the same models as Dagster assets: which is which, what loads a source, what uses a model, and
how the last run of each went. dbt's own `target/run_results.json` only knows runs somebody started with dbt: Dagster runs dbt in a
copy of the project that it throws away."""

import json
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

_COLORS = re.compile(r"\x1b\[[0-9;]*m")


def asset_key_of(props: dict) -> str:
    """The asset key dagster-dbt gives a model or source when the project doesn't change it."""
    meta = (props.get("config") or {}).get("meta") or props.get("meta") or {}
    own = (meta.get("dagster") or {}).get("asset_key")
    if own:
        return "/".join(own) if isinstance(own, list) else str(own)
    name = props.get("name") or ""
    if props.get("resource_type") == "source":
        return f"{props.get('source_name')}/{name}"
    if props.get("version"):
        return props.get("alias") or name
    schema = (props.get("config") or {}).get("schema")
    return f"{schema}/{name}" if schema else name


def _assets(nodes: Iterable[Any]) -> dict[str, dict]:
    return {n.data["asset_key"]: n.data for n in nodes if n.node_kind == "asset" and (n.data or {}).get("asset_key")}


_MADE = ("model", "seed", "snapshot")


def key_rule(front: str, others: dict[str, str] | None = None, kind_first: bool = False) -> str:
    """The asset keys of a dbt project, as its `translation` says it: `front` before every model. `others`: what the projects it takes models
    from put before theirs, so the two meet. `kind_first`: after that comes models/, seeds/ or sources/. Sources get no `front`: two projects
    that read the same table read the same asset."""
    mine = repr(front)
    if others:
        mine = "{" + ", ".join(f"{k!r}: {v!r}" for k, v in others.items()) + "}.get(node['package_name'], " + mine + ")"
    kind = "node['resource_type'] + 's/' + " if kind_first else ""
    return "{{ ('' if node['resource_type'] == 'source' else " + mine + ") + " + kind + "spec.key.to_user_string() }}"


def front_of(manifest: dict, nodes: Iterable[Any], rel: str) -> str:
    """What a dbt project that is on the map already has in front of its asset keys."""
    for uid, key in models_as_assets(manifest, nodes, rel).items():
        plain = asset_key_of(manifest["nodes"][uid])
        if key != plain and key.endswith("/" + plain):
            return key.removesuffix(plain)
    return ""


def names_apart(name: str, manifest: dict, nodes: Iterable[Any], others: dict[str, str] | None = None) -> dict[str, str]:
    """The `translation` for a dbt project that joins this one. Its models get a group of their own, unless dbt's files give them groups.
    When something here has the name of one of its models already, which no Dagster project can load, they also get the dbt project's name
    in front. Sources keep theirs: that is how they find the asset that loads them. `others`: see `key_rule`."""
    made = [p for p in (manifest.get("nodes") or {}).values() if p.get("resource_type") in _MADE]
    out: dict[str, str] = {}
    clash = bool(set(_assets(nodes)) & {asset_key_of(p) for p in made})
    if clash or any((others or {}).values()):
        out["key"] = key_rule(f"{name}/" if clash else "", others)
    grouped = any((p.get("config") or {}).get("group") or ((((p.get("config") or {}).get("meta") or p.get("meta") or {}).get("dagster")) or {}).get("group") for p in made)
    if not grouped:
        out["group_name"] = name
    return out


def _of_project(data: dict, rel: str) -> bool:
    where = (data.get("component_attributes") or {}).get("project")
    if isinstance(where, dict) and where.get("repo_url"):  # listed as the folder of its step
        return bool(data.get("component_id")) and ("/" + rel.replace("\\", "/").strip("/")).endswith("/" + str(data["component_id"]))
    where = where.get("project_dir") if isinstance(where, dict) else where
    return str(where or "").replace("\\", "/").rstrip("/").endswith("/" + rel.replace("\\", "/").strip("/"))


def models_as_assets(manifest: dict, nodes: Iterable[Any], rel: str = "") -> dict[str, str]:
    """{unique id of a model, seed or snapshot: its asset key}, for those that are assets of this project. `rel`: the folder of the dbt
    project, to tell its models from the ones with the same name in another."""
    made = {k: d for k, d in _assets(nodes).items() if any("dbt" in str(x).lower() for x in d.get("kinds") or [])}
    own = {k for k, d in made.items() if rel and _of_project(d, rel)}
    # A step that says which dbt project it is from, and it's another one, isn't ours.
    dbt = own or {k for k, d in made.items() if not rel or not (d.get("component_attributes") or {}).get("project")}
    by_name: dict[str, list[str]] = {}
    for k in dbt:
        by_name.setdefault(k.split("/")[-1], []).append(k)
    out = {}
    for uid, props in (manifest.get("nodes") or {}).items():
        if props.get("resource_type") not in _MADE:
            continue
        key = asset_key_of(props)
        # A project can name its assets its own way, for example with the schema in front.
        alike = by_name.get(props.get("name") or "", [])
        if key in dbt:
            out[uid] = key
        elif len(alike) == 1:
            out[uid] = alike[0]
    return out


def around(manifest: dict, keys: dict[str, str], nodes: Iterable[Any]) -> tuple[list[dict], list[dict]]:
    """What this Dagster project does before and after dbt: the assets that load a source, and the ones that use a model."""
    assets = _assets(nodes)
    ours = {k: uid for uid, k in keys.items()}
    before = []
    for uid, props in (manifest.get("sources") or {}).items():
        key = asset_key_of(props)
        if key in assets and key not in ours and assets[key].get("is_executable", True):
            before.append({"asset_key": key, "models": [uid]})
    after = []
    for key, d in assets.items():
        read = [] if key in ours else [ours[dep] for dep in d.get("deps") or [] if dep in ours]
        if read:
            after.append({"asset_key": key, "models": read})
    return before, after


def _when(text: Any) -> float | None:
    try:
        at = datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return None
    return (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).timestamp()


def _query(db: Path, sql: str, args: tuple = ()) -> list[tuple]:
    if not db.exists():
        return []
    try:
        conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True, timeout=5)
        try:
            return conn.execute(sql, args).fetchall()
        finally:
            conn.close()
    except sqlite3.Error:
        return []


def what_broke(text: str) -> dict[str, str]:
    """{model name: what the database or dbt said}, from the error of a dbt step in Dagster."""
    text = _COLORS.sub("", text or "")
    out: dict[str, str] = {}
    for m in re.finditer(r"^\s*\w+ Error in (?:model|seed|snapshot) (\S+)[^\n]*\n(.*?)(?=^\s*\w+ Error in |^\[ERROR\]|\Z)", text, re.S | re.M):
        out.setdefault(m[1], "\n".join(line[2:] if line.startswith("  ") else line for line in m[2].strip("\n").splitlines()).strip()[:1500])
    for m in re.finditer(r"in (?:model|seed|snapshot) (\S+) \(", text):
        out.setdefault(m[1], "")
    return out


def last_runs(project_dir: Path, keys: Iterable[str]) -> dict[str, dict]:
    """{asset key: {status, at, ms, run_id, message}} of each model's newest run in Dagster. `skipped`: another model of the same
    run broke, so this one never started."""
    wanted = set(keys)
    history = project_dir / ".designer_dagster_home" / "history"
    rows = _query(history / "runs" / "index.db", "SELECT asset_key, last_materialization, last_run_id FROM asset_keys WHERE wipe_timestamp IS NULL")
    ended = {r: (s, e) for r, s, e in _query(history / "runs.db", "SELECT run_id, status, end_time FROM runs")}
    broke: dict[str, dict[str, str]] = {}
    out: dict[str, dict] = {}
    for raw, made, run_id in rows:
        try:
            key = "/".join(json.loads(raw))
            entry = json.loads(made)["event_log_entry"] if made else None
        except (ValueError, TypeError, KeyError):
            continue
        if key not in wanted:
            continue
        if entry:
            numbers = {}
            try:
                numbers = {m["label"]: m["entry_data"].get("value") for m in entry["dagster_event"]["event_specific_data"]["materialization"]["metadata_entries"]}
            except (KeyError, TypeError):
                pass
            took = numbers.get("Execution Duration")
            out[key] = {"status": "success", "at": entry.get("timestamp"), "ms": int(took * 1000) if isinstance(took, (int, float)) else None,
                        "run_id": entry.get("run_id"), "message": None}
        status, end = ended.get(run_id, (None, None))
        if status != "FAILURE" or (entry and entry.get("run_id") == run_id):
            continue
        if run_id not in broke:
            said = _query(history / "runs" / f"{run_id}.db", "SELECT event FROM event_logs WHERE dagster_event_type = 'STEP_FAILURE'")
            broke[run_id] = {}
            for (event,) in said:
                try:
                    data = json.loads(event)["dagster_event"]["event_specific_data"]
                    broke[run_id].update(what_broke((data.get("user_failure_data") or {}).get("description") or (data.get("error") or {}).get("message") or ""))
                except (ValueError, TypeError, KeyError):
                    continue
        names = broke[run_id]
        mine = key.split("/")[-1]
        # With no name in the error, the run broke before dbt got to a model: then nothing is known to be fine.
        out[key] = {"status": "error" if mine in names or not names else "skipped", "at": end, "ms": None, "run_id": run_id, "message": names.get(mine) or None}
    return out


def newest_results(*files: dict) -> dict[str, dict]:
    """{unique id: dbt's own result, with `at`}, the newest of each from several run_results.json."""
    out: dict[str, dict] = {}
    for f in files:
        made = _when((f.get("metadata") or {}).get("generated_at")) or 0
        for r in f.get("results") or []:
            ends = [t for t in (_when(x.get("completed_at")) for x in r.get("timing") or []) if t]
            at = max(ends) if ends else made
            if r.get("unique_id") and at >= out.get(r["unique_id"], {}).get("at", -1):
                out[r["unique_id"]] = {**r, "at": at}
    return out


def with_dagster(results: dict[str, dict], manifest: dict, keys: dict[str, str], project_dir: Path) -> dict[str, dict]:
    """dbt's own results, replaced by Dagster's wherever Dagster's are newer."""
    from .local_check_results import read_latest_check_results

    out = dict(results)
    runs = last_runs(project_dir, keys.values())
    for uid, key in keys.items():
        r = runs.get(key)
        if r and (r["at"] or 0) >= out.get(uid, {}).get("at", -1):
            out[uid] = {"status": r["status"], "message": r["message"], "at": r["at"], "run_id": r["run_id"],
                        "execution_time": r["ms"] / 1000 if r["ms"] is not None else None}
    if not keys:
        return out
    checks = read_latest_check_results(project_dir)
    for uid, props in (manifest.get("nodes") or {}).items():
        if props.get("resource_type") != "test":
            continue
        tested = props.get("attached_node")
        for model in [tested] if tested else (props.get("depends_on") or {}).get("nodes") or []:
            c = checks.get((keys.get(model), props.get("name")))
            at = _when(c.get("last_run_at")) if c else None
            # Dagster's times here have no fractions of a second.
            if not c or at is None or at + 1 < out.get(uid, {}).get("at", -1):
                continue
            status = c["status"]
            if status == "error" and runs.get(keys.get(model), {}).get("run_id") == c.get("run_id") and runs[keys[model]]["status"] != "success":
                status = "skipped"  # its model never got built
            out[uid] = {"status": status, "at": at, "run_id": c.get("run_id")}
            break
    return out
