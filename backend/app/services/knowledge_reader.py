"""Reads and searches the knowledge bases of a project: one `scripts/read_knowledge_base.py` process per project, in the
project's own Python, kept between questions because its search model takes a while to load."""
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from ..core.uv_binary import project_subprocess_env
from .local_runs_worker import START_TIMEOUT, WorkerError, _Worker

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "read_knowledge_base.py"
IDLE_SECONDS = 300.0  # a loaded search model holds a few hundred MB

__all__ = ["WorkerError", "ask", "knowledge_base_spec", "stop_all", "stop_for"]


class _Reader(_Worker):
    request_timeout = 150.0  # the first question loads, and may download, the search model

    def _start(self) -> None:
        self.proc = subprocess.Popen(
            [str(self.python), str(SCRIPT)], cwd=str(self.cwd), env=project_subprocess_env(self.cwd),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8", errors="replace", bufsize=1, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self._read(START_TIMEOUT)


_readers: dict[str, _Reader] = {}
_lock = threading.Lock()


def ask(python: Path, project_dir: Path, request: dict[str, Any]) -> dict[str, Any]:
    """Blocking; call through asyncio.to_thread. Raises WorkerError when the reader can't answer."""
    with _lock:
        reader = _readers.get(str(project_dir))
        if reader is None:
            reader = _readers[str(project_dir)] = _Reader(python, project_dir, project_dir)
    try:
        return reader.request("knowledge", request)
    finally:
        timer = threading.Timer(IDLE_SECONDS + 1, _stop_if_quiet, args=(reader,))
        timer.daemon = True
        timer.start()


def _stop_if_quiet(reader: _Reader) -> None:
    if time.monotonic() - reader.last_used >= IDLE_SECONDS and reader.lock.acquire(blocking=False):
        try:
            reader.stop()
        finally:
            reader.lock.release()


def stop_for(project_dir: Path) -> None:
    """Stop one project's reader, e.g. before its folder is deleted."""
    with _lock:
        reader = _readers.pop(str(project_dir), None)
    if reader is not None:
        reader.stop()


def stop_all() -> None:
    with _lock:
        for reader in _readers.values():
            reader.stop()
        _readers.clear()


def knowledge_base_spec(components: list[Any], asset_key: str) -> dict[str, Any] | None:
    """Where a knowledge base is kept and how its text was embedded, or None when the asset isn't one that can be read here."""
    found = next((c for c in components if (c.attributes or {}).get("asset_name") == asset_key
                  and "contextengineeringpipeline" in (c.component_type or "").lower().replace("_", "")), None)
    if found is None or found.attributes.get("execution_mode") == "sql":
        return None
    a = found.attributes
    steps = {s.get("op"): s for s in a.get("steps") or [] if isinstance(s, dict)}
    if "write_vector_store" not in steps:
        return None

    def connection(key: str | None) -> dict[str, Any] | None:
        c = next((c for c in components if key and (c.attributes or {}).get("resource_key") == key), None)
        if key and c is None:
            raise LookupError(f"The connection {key!r} isn't in this project.")
        return {"type": c.component_type, "attributes": dict(c.attributes)} if c else None

    # The search agents use may have an AI put the best first. Trying it here has to give what they get.
    tool = next((t for t in ((c.attributes or {}) for c in components if (c.component_type or "").endswith("KnowledgeSearchServerComponent"))
                 if t.get("knowledge_base") == asset_key and t.get("rerank_model")), None)
    rerank = {"model": tool["rerank_model"], "key": tool.get("rerank_api_key_env_var") or "COHERE_API_KEY"} if tool else None
    return {**({"rerank": rerank} if rerank else {}), "write": steps["write_vector_store"], "embed": steps.get("embed") or {}, "connection": connection(a.get("vector_store_resource_key")),
            "embedding_connection": connection(a.get("embedding_resource_key"))}
