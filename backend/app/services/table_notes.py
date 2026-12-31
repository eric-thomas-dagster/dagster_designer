"""What agents should know about tables, kept in a GitHub repository: tables/*.yaml and metrics/*.yaml, as the library's
context_sql_tool_server reads them (`context_repo`). A team can review a change there, and several projects can share them."""
import asyncio
import hashlib
import io
import re
import time
import uuid
from typing import Any

from ruamel.yaml import YAML
from ruamel.yaml.error import YAMLError

from .plus_change import ChangeError, GitHub

_KEYS = {"tables": "table", "metrics": "name"}
MOST = 500


def folder_of(path: str) -> str:
    parts = [p for p in (path or "").strip().split("/") if p]
    if any(p in (".", "..") for p in parts) or "\\" in path:
        raise ChangeError("Write the folder as it is in the repository, such as context.")
    return "/".join(parts)


def key_of(kind: str, doc: dict[str, Any]) -> str:
    """Two spellings of the same table are one, as the tool sees it: without a schema it is in main."""
    name = str(doc.get(_KEYS[kind]) or "").strip()
    return name if kind == "metrics" else (name if "." in name else f"main.{name}").lower()


def _yaml() -> YAML:
    y = YAML()  # keeps the comments
    y.preserve_quotes = True
    y.width = 4096
    y.indent(mapping=2, sequence=4, offset=2)
    return y


def _plain(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if isinstance(value, (bool, int, float)) or value is None:
        return value
    return str(value)


def _lay_over(old: Any, new: dict[str, Any]) -> None:
    """The new settings in the old file, touching only what differs."""
    for gone in [k for k in old if str(k) not in new]:
        del old[gone]
    names = {str(k): k for k in old}
    for k, v in new.items():
        k = names.get(k, k)
        if k in old and _plain(old[k]) == _plain(v):
            continue
        if isinstance(v, dict) and isinstance(old.get(k), dict):
            _lay_over(old[k], v)
        else:
            old[k] = v


def written(doc: dict[str, Any], before: str | None = None) -> str:
    y, out = _yaml(), io.StringIO()
    if before is None:
        y.dump(doc, out)
    else:
        old = y.load(before)
        _lay_over(old, doc)
        y.dump(old, out)
    return out.getvalue()


async def _branch(gh: GitHub, branch: str) -> str:
    info = await gh.call("GET", "")
    if info is None:
        raise ChangeError(f"This GitHub connection can't open {gh.repo}. Check the name, and that its key may read that repository.")
    return branch or info["default_branch"]


async def _load(gh: GitHub, branch: str, folder: str) -> dict[str, Any]:
    """Every definition with the file it is in, and a version that changes when any of them does."""
    head = await gh.call("GET", f"/git/ref/heads/{branch}")
    if head is None:
        raise ChangeError(f"{gh.repo} has no branch '{branch}'. An empty repository needs a first file before it can be used, such as a README.")
    commit = head["object"]["sha"]
    tree = await gh.call("GET", f"/git/trees/{commit}", params={"recursive": "1"})
    if (tree or {}).get("truncated"):
        raise ChangeError(f"{gh.repo} is too large to read. Keep these files in a smaller repository.")
    prefix = f"{folder}/" if folder else ""
    paths = {}
    for t in (tree or {}).get("tree") or []:
        parts = t["path"].split("/")
        if t["type"] == "blob" and t["path"].startswith(prefix) and t["path"].endswith((".yaml", ".yml")) and len(t["path"][len(prefix):].split("/")) >= 2 and parts[-2] in _KEYS:
            paths[t["path"]] = t["sha"]
    if len(paths) > MOST:
        raise ChangeError(f"There are more than {MOST} files in {folder or gh.repo}.")
    few = asyncio.Semaphore(8)

    async def text(path: str) -> str:
        async with few:
            return await gh.read(path, commit) or ""
    texts = dict(zip(paths, await asyncio.gather(*(text(p) for p in paths))))
    found: dict[str, dict[str, tuple[str, dict[str, Any]]]] = {"tables": {}, "metrics": {}}
    problems = []
    for path in sorted(texts):
        kind = path.split("/")[-2]
        try:
            doc = _yaml().load(texts[path])
        except YAMLError as e:
            problems.append(f"{path} can't be read: {str(e).splitlines()[0]}")
            continue
        if not isinstance(doc, dict) or not doc.get(_KEYS[kind]):
            problems.append(f"{path} has no '{_KEYS[kind]}'.")
            continue
        found[kind][key_of(kind, doc)] = (path, _plain(doc))
    version = hashlib.sha256("\n".join(f"{p} {s}" for p, s in sorted(paths.items())).encode()).hexdigest()[:16]
    return {"found": found, "texts": texts, "problems": problems, "version": version}


def _open(repo: str, token: str) -> GitHub:
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo or ""):
        raise ChangeError("Write the repository as owner/name.")
    return GitHub(repo, token)


async def read(token: str, repo: str, branch: str, path: str) -> dict[str, Any]:
    folder = folder_of(path)
    async with _open(repo, token) as gh:
        branch = await _branch(gh, branch)
        now = await _load(gh, branch, folder)
    return {"branch": branch, "folder": folder, "version": now["version"], "problems": now["problems"],
            **{kind: [doc for _, doc in now["found"][kind].values()] for kind in _KEYS}}


def changes(now: dict[str, Any], folder: str, tables: list[dict[str, Any]], metrics: list[dict[str, Any]], gone: list[str]) -> dict[str, str | None]:
    """The files to write, and with None the ones to take away. A table is only taken away when it is named in `gone`."""
    out: dict[str, str | None] = {}
    taken = {p.lower() for p in now["texts"]}
    for kind, docs in (("tables", tables), ("metrics", metrics)):
        have = now["found"][kind]
        for doc in docs:
            doc = _plain(doc)
            path, before = have.get(key_of(kind, doc), (None, None))
            if path:
                if before != doc:
                    out[path] = written(doc, now["texts"][path])
                continue
            base = "/".join(x for x in (folder, kind, re.sub(r"[^\w.-]+", "_", str(doc[_KEYS[kind]])).strip("._") or kind) if x)
            path, n = f"{base}.yaml", 2
            while path.lower() in taken:
                path, n = f"{base}_{n}.yaml", n + 1
            taken.add(path.lower())
            out[path] = written(doc)
        kept = {key_of(kind, d) for d in docs}
        leave = {key_of("tables", {"table": g}) for g in gone} if kind == "tables" else set(have)
        out.update({have[k][0]: None for k in have if k in leave and k not in kept})
    return out


async def save(token: str, repo: str, branch: str, path: str, tables: list[dict[str, Any]], metrics: list[dict[str, Any]], gone: list[str],
               version: str, pull_request: bool) -> dict[str, Any]:
    folder = folder_of(path)
    async with _open(repo, token) as gh:
        branch = await _branch(gh, branch)
        now = await _load(gh, branch, folder)
        if now["version"] != version:
            raise ChangeError(f"Somebody changed these files in {repo} in the meantime. Close this and open it again, so nothing of theirs is lost.")
        files = changes(now, folder, tables, metrics, gone)
        if not files:
            return {"files": 0, "version": version, "branch": branch}
        title = "Change what agents know about the data" if now["texts"] else "Add what agents should know about the data"
        if not pull_request:
            await gh.commit(branch, None, files, title)
            return {"files": len(files), "version": (await _load(gh, branch, folder))["version"], "branch": branch}
        new = f"designer/table-notes-{time.strftime('%Y%m%d')}-{uuid.uuid4().hex[:6]}"
        await gh.commit(new, branch, files, title)
        pull = await gh.call("POST", "/pulls", json={"title": title, "head": new, "base": branch,
                                                     "body": "What agents may read and how key numbers are worked out. Agents follow it once it is merged."})
        return {"files": len(files), "version": version, "branch": branch, "pull_request": pull["html_url"]}
