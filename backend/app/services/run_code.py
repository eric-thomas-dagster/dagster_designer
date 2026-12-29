"""The code and settings behind a run, for explaining it: from the project's folder, or from GitHub at the commit the run used."""
import asyncio
import re
from pathlib import Path
from typing import Any

import yaml

from . import plus_change, promotion_config
from .agent_change import _attributes, _parts

AROUND = 18      # lines shown before and after the one that failed
CHARS = 14_000
_FRAME = re.compile(r'File "([^"]+)", line (\d+)')
_NOT_THEIRS = re.compile(r"[/\\](?:site-packages[/\\](?:dagster|dagster_shared|dagster_community_components|_pytest)|lib[/\\]python3\.\d+(?![/\\]site-packages)|Lib(?![/\\]site-packages))[/\\]")
_NAMES = ("asset_name", "asset_name_prefix", "asset_key", "name", "job_name", "schedule_name", "sensor_name")


def frames(stacks: list[list[str]]) -> list[str]:
    """`path:line` for the lines an error went through, leaving out Python's and Dagster's own. The innermost comes last."""
    found = [f"{m[1]}:{m[2]}" for stack in stacks for line in stack for m in _FRAME.finditer(line) if not _NOT_THEIRS.search(m[1])]
    return list(dict.fromkeys(found))[-30:]


def in_repository(path: str, paths: list[str]) -> str | None:
    """The repository's file that ran as `path`. It was copied to somewhere else, so only the end of the path is the same."""
    parts = path.replace("\\", "/").split("/")
    installed = parts.index("site-packages") + 1 if "site-packages" in parts else None
    for i in [installed] if installed else range(len(parts) - 1):  # at least a folder and a name: many files are called __init__.py
        end = "/".join(parts[i:])
        same = [p for p in paths if p == end or p.endswith(f"/{end}")]
        if same:
            return same[0] if len(same) == 1 else None
    return None


def near(text: str, line: int) -> str:
    lines = text.splitlines()
    first = max(1, line - AROUND)
    return "\n".join(f"{'>' if n == line else ' '}{n:5} {lines[n - 1]}" for n in range(first, min(len(lines), line + AROUND) + 1))


def settings_of(key: str, files: dict[str, str]) -> tuple[str, str] | None:
    """(file, its part) that sets up the step called `key`. A step that belongs to another, such as a check, starts with its name."""
    best: tuple[int, str, str] | None = None
    for path, text in files.items():
        for piece, doc in _parts(text):
            a = _attributes(doc)
            for name in (str(a[k]).replace("/", "__") for k in _NAMES if a.get(k)):
                if (key == name or key.startswith(f"{name}_")) and (best is None or len(name) > best[0]):
                    best = (len(name), path, piece)
    return best and (best[1], best[2])


class _Folder:
    """The project's own folder on this computer. Never a file outside it."""

    def __init__(self, folder: Path):
        self.folder = folder.resolve()

    async def files(self) -> list[str]:
        def look() -> list[str]:
            import os
            out = []
            for at, folders, names in os.walk(self.folder):
                folders[:] = [f for f in folders if not f.startswith(".") and f not in ("node_modules", "__pycache__", "dbt_packages", "target")]
                out += [Path(at, n).relative_to(self.folder).as_posix() for n in names if n.endswith((".py", ".yaml", ".yml", ".sql"))]
                if len(out) > 20_000:
                    break
            return out
        return await asyncio.to_thread(look)

    async def read(self, path: str) -> str | None:
        file = (self.folder / path).resolve()
        if not file.is_relative_to(self.folder) or not file.is_file():
            return None
        return await asyncio.to_thread(file.read_text, encoding="utf-8", errors="replace")

    def url(self, path: str, line: int | None = None) -> str | None:
        return None


class _Repository:
    def __init__(self, gh: Any, ref: str):
        self.gh, self.ref = gh, ref

    async def files(self) -> list[str]:
        return await self.gh.files(self.ref)

    async def read(self, path: str) -> str | None:
        return await self.gh.read(path, self.ref)

    def url(self, path: str, line: int | None = None) -> str | None:
        return f"https://github.com/{self.gh.repo}/blob/{self.ref}/{path}" + (f"#L{line}" if line else "")


async def _look(where: Any, wrong: list[str], keys: list[str], module: str) -> tuple[str, list[dict[str, Any]]]:
    paths = await where.files()
    if not paths and where.url("x"):
        raise plus_change.ChangeError(f"The code is in {plus_change.closed(where.gh.repo)}")
    out, read = [], []
    seen: set[tuple[str, int]] = set()
    for frame in reversed(wrong):
        path, line = frame.rsplit(":", 1)
        file = in_repository(path, paths)
        # Lines close to one that is shown already are in the same excerpt.
        if file and not any(f == file and abs(n - int(line)) < AROUND for f, n in seen) and len(seen) < 3 and (text := await where.read(file)):
            seen.add((file, int(line)))
            out.append(f"--- {file}, line {line} is where it went wrong\n{near(text, int(line))}")
            read.append({"file": file, "line": int(line), "url": where.url(file, int(line))})
    folder = plus_change.defs_folder(paths, module) or plus_change.defs_folder(paths, "")
    few = asyncio.Semaphore(8)

    async def one(path: str) -> str:
        async with few:
            return await where.read(path) or ""

    yamls = [p for p in paths if folder and p.startswith(f"{folder}/") and p.endswith("defs.yaml")][:300] if keys else []
    files = dict(zip(yamls, await asyncio.gather(*(one(p) for p in yamls))))
    for key in keys[:3]:
        found = settings_of(key, files)
        if found and not any(r["file"] == found[0] for r in read):
            out.append(f"--- {found[0]}, the settings of {key}\n{found[1].strip()[:5000]}")
            read.append({"file": found[0], "line": None, "url": where.url(found[0])})
    return "\n\n".join(out)[:CHARS], read


async def gather(project: Any, folder: Path, detail: Any, events: list[Any]) -> dict[str, Any]:
    """{text, read: the files it looked in, note: what keeps it from reading the code}. Never raises: a run can be explained without."""
    wrong = list(dict.fromkeys(f for e in events for f in getattr(e, "frames", None) or []))
    failed = [e.step_key for e in events if e.step_key and "Failure" in e.type_name]
    keys = list(dict.fromkeys(failed or [a.replace("/", "__") for a in detail.assets or []][:3]))
    nothing = {"text": "", "read": [], "note": None}
    try:
        if not getattr(project, "is_dagster_plus", False):
            text, read = await _look(_Folder(folder), wrong, keys, "")
            return {"text": text, "read": read, "note": None}
        location = detail.tags.get("dagster/code_location") or ""
        repo, ref, module = plus_change.github_repo(detail.tags.get("dagster/git_project_url")), detail.tags.get("dagster/git_commit_hash"), ""
        try:
            about = (await plus_change.locations(project)).get(location) or {}
            module = about.get("module") or ""
            repo, ref = repo or about.get("repository"), ref or about.get("commit")
        except Exception as e:  # the run's own tags may be enough
            print(f"[run code] locations: {type(e).__name__}", flush=True)
        mapped = promotion_config.find_mapping(project.dagster_plus_org or "", location) if location else None
        if mapped and mapped.owner_repo.lower() != (repo or "").lower():
            repo, ref = mapped.owner_repo, mapped.default_branch
        if not repo:
            return {**nothing, "note": f"Dagster+ doesn't say where the code of {location or 'this run'} is. Choose its repository, and it can be read too."}
        if not promotion_config.get_github_token():
            return {**nothing, "note": f"Sign in to GitHub, and the code in {repo} can be read too."}
        async with plus_change.GitHub(repo) as gh:
            if not ref:
                ref = ((await gh.call("GET", "")) or {}).get("default_branch") or "main"
            text, read = await _look(_Repository(gh, ref), wrong, keys, module)
        return {"text": text, "read": read, "note": None}
    except plus_change.ChangeError as e:
        return {**nothing, "note": f"The code couldn't be read. {e}"}
    except (OSError, ValueError, yaml.YAMLError, RuntimeError) as e:
        print(f"[run code] {type(e).__name__}: {e}", flush=True)
        return nothing
