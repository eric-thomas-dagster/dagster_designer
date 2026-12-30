"""Runs in the project's own Python: reads or answers the approvals an agent keeps in cloud storage, signed in the way the agent is.

stdin {"read": [folder, ...]} or {"answer": folder, "key": ..., "fingerprint": ..., "text": ...}. Prints one line, "@@APPROVALS {json}".
"""
import json
import re
import sys


def _store(folder):
    try:
        from dagster_community_components.assets.ai.agentic_pipeline.component import _ApprovalStore

        return _ApprovalStore(folder)
    except ImportError as e:
        if "dagster_community_components" not in str(e) and "_ApprovalStore" not in str(e):
            raise
    import fsspec

    class Plain:
        def __init__(self):
            self.fs, root = fsspec.core.url_to_fs(folder)
            self.root = root.rstrip("/")

    return Plain()


def _json(store, *parts):
    try:
        found = json.loads(store.fs.cat_file("/".join([store.root, *parts])))
    except (FileNotFoundError, ValueError):
        return None
    return found if isinstance(found, dict) else None


def read(folder):
    """{path inside the folder: content} of the questions, their answers, and when a paused run got stuck."""
    store, files = _store(folder), {}
    store.fs.invalidate_cache()
    try:
        names = [str(p).rstrip("/").rsplit("/", 1)[-1] for p in store.fs.ls(store.root + "/pending", detail=False)]
    except FileNotFoundError:
        return files  # nothing was ever asked
    for name in sorted(n for n in names if n.endswith(".json"))[:50]:
        asked = _json(store, "pending", name)
        if not asked:
            continue
        files["pending/" + name] = asked
        if answer := _json(store, name):
            files[name] = answer
        paused = str(asked.get("checkpoint_id") or "")
        if re.fullmatch(r"[\w.\-]+", paused) and (kept := _json(store, "checkpoints", paused + ".json")):
            files["checkpoints/" + paused + ".json"] = {"stalled_at": kept.get("stalled_at")}
    return files


def main():
    request = json.load(sys.stdin)
    if "read" in request:
        out = {}
        for folder in request["read"]:
            try:
                out[folder] = {"files": read(folder)}
            except Exception as e:  # noqa: BLE001 - one folder that can't be read must not hide the others
                out[folder] = {"error": f"{type(e).__name__}: {e}"[:400]}
        return out
    try:
        store = _store(request["answer"])
        store.fs.invalidate_cache()
        asked = _json(store, "pending", request["key"] + ".json")
        if not asked or asked.get("fingerprint") != request["fingerprint"]:
            return {"changed": True}
        store.fs.pipe_file(store.root + "/" + request["key"] + ".json", request["text"].encode("utf-8"))
        return {"ok": True}
    except Exception as e:  # noqa: BLE001
        return {"error": f"{type(e).__name__}: {e}"[:400]}


print("@@APPROVALS " + json.dumps(main()))
