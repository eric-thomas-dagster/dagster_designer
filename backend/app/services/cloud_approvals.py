"""Approvals an agent keeps in cloud storage, as one on Dagster+ has to: read and answered here with the project's own keys.

What is in the storage is copied to a folder that goes away again, so agent_steps reads and answers it like any other."""
import copy
import json
import re
import subprocess
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from ..core.uv_binary import project_subprocess_env
from . import agent_steps
from .warehouse_recipe_service import read_env_file

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "cloud_approvals.py"
_KEEP_SECONDS = 45.0  # The page asks every 15 seconds, and each look is a request to the storage.
_seen: dict[str, tuple[float, list[str], dict[str, Any]]] = {}
_DRIVERS = ("s3fs", "gcsfs", "adlfs")


def _ask(python: Path, folder: Path, request: dict[str, Any]) -> dict[str, Any]:
    try:
        done = subprocess.run([str(python), str(SCRIPT)], cwd=str(folder), env={**project_subprocess_env(folder), **read_env_file(folder)},
                              input=json.dumps(request), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=40,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        return {"error": "It didn't answer in time."}
    except OSError as e:
        return {"error": str(e)}
    line = next((x for x in reversed(done.stdout.splitlines()) if x.startswith("@@APPROVALS ")), None)
    return json.loads(line[12:]) if line else {"error": (done.stderr.strip().splitlines() or ["It couldn't be started."])[-1][:400]}


def _where(raw: Any, folder: Path) -> str | None:
    """The address in the storage, with {{ env.X }} filled in; None when it isn't in one."""
    saved = read_env_file(folder)
    text = re.sub(r"\{\{\s*env\.(\w+)\s*\}\}", lambda m: saved.get(m.group(1), ""), str(raw or "")).strip()
    return text.rstrip("/") if "://" in text and "{{" not in text else None


def _gates(project: Any, folder: Path) -> list[tuple[Any, dict[str, Any], str]]:
    return [(c, s, w) for c, s in agent_steps._gates(project) if (w := _where(s["approval_dir"], folder))]


def _in_words(error: str, where: str) -> str:
    driver = next((d for d in _DRIVERS if d in error), None)
    if driver:
        return f"Its questions are in {where}. To answer them here, this project needs the package {driver}."
    if re.search(r"credential|denied|forbidden|unauthori|\b40[13]\b|token|sign", error, re.I):
        return f"Its questions are in {where}, and this computer isn't allowed in. Add the key for that storage to the project's settings."
    return f"Its questions are in {where}, and Designer couldn't read them: {error}"


def _copied(project: Any, folder: Path, found: dict[str, Any], into: Path) -> Any:
    """The project's agents, with the approvals of each pointing at a copy of what is in the storage."""
    out = []
    for c in project.components:
        attributes = copy.deepcopy(c.attributes or {})
        steps = []
        for n, s in enumerate(attributes.get("steps") or []):
            where = _where(s.get("approval_dir"), folder) if isinstance(s, dict) and s.get("op") == "approve" else None
            if where is None or "files" not in found.get(where, {}):
                continue
            kept = into / f"{c.id}-{n}"
            for name, content in found[where]["files"].items():
                path = (kept / name).resolve()
                if path.is_relative_to(into.resolve()):  # the names come from the storage
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(json.dumps(content), encoding="utf-8")
            steps.append({**{k: v for k, v in s.items() if k != "checkpoint_dir"}, "approval_dir": str(kept)})
        if steps:
            out.append(SimpleNamespace(id=c.id, label=c.label, component_type=c.component_type, attributes={**attributes, "steps": steps}))
    return SimpleNamespace(components=out)


def waiting(project: Any, folder: Path, python: Path) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """What waits for a person in cloud storage, and the agents whose storage couldn't be read."""
    gates = _gates(project, folder)
    if not gates:
        return [], []
    folders = sorted({w for _, _, w in gates})
    at, asked_for, found = _seen.get(project.id, (0.0, [], {}))
    if time.monotonic() - at > _KEEP_SECONDS or asked_for != folders or not at:
        found = _ask(python, folder, {"read": folders})
        if "error" in found:
            found = {w: {"error": found["error"]} for w in folders}
        _seen[project.id] = (time.monotonic(), folders, found)
    with tempfile.TemporaryDirectory() as tmp:
        asks = agent_steps.waiting(_copied(project, folder, found, Path(tmp)), Path(tmp))
    problems = {(c.id, w): {"agent": str((c.attributes or {}).get("asset_name_prefix") or c.id), "text": _in_words(found[w]["error"], w)}
                for c, _, w in gates if found.get(w, {}).get("error")}
    return [{**a, "cloud": True} for a in asks], list(problems.values())


def decide(project: Any, folder: Path, python: Path, component: str, step: str, key: str, fingerprint: str, approved: bool, reason: str = "") -> bool:
    """Answers it in the storage. False when this one isn't kept in any."""
    where = next((w for c, s, w in _gates(project, folder) if c.id == component and s.get("id") == step), None)
    if where is None:
        return False
    _seen.pop(project.id, None)
    found = _ask(python, folder, {"read": [where]})
    if error := found.get("error") or found.get(where, {}).get("error"):
        raise LookupError(_in_words(error, where))
    with tempfile.TemporaryDirectory() as tmp:
        copied = _copied(project, folder, found, Path(tmp))
        agent_steps.decide(copied, Path(tmp), component, step, key, fingerprint, approved, reason)
        kept = next(s["approval_dir"] for c in copied.components if c.id == component for s in c.attributes["steps"] if s.get("id") == step)
        text = (Path(kept) / f"{key}.json").read_text(encoding="utf-8")
    done = _ask(python, folder, {"answer": where, "key": key, "fingerprint": fingerprint, "text": text})
    if done.get("changed"):
        raise LookupError("It changed since you opened it. Read it again before you decide.")
    if done.get("error"):
        raise LookupError(f"Your answer wasn't saved. {_in_words(done['error'], where)}")
    return True
