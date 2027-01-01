"""What in a project works here but won't on Dagster+: read before it is published, so nobody finds out from a failed run.

On Dagster+ Serverless the project's folder is all there is, and each run gets a fresh computer: what a run writes to disk is
gone when it ends. Values of keys are looked at, but only the key's name is ever told."""
import ast
import copy
import filecmp
import os
import re
import shutil
import subprocess
import tomllib
from pathlib import Path
from typing import Any, Iterator

import yaml

from ..core.console_isolation import isolated_console_kwargs

ROOT = re.compile(r"\{\{\s*project_root\s*\}\}")
_COPY_LIMIT = 50_000_000  # GitHub warns from here on
_GITHUB_LIMIT = 100_000_000
_HOME = re.compile(r"/(users|home|volumes|mnt|media|tmp|private|root)(/|$)", re.I)
_SERVER = re.compile(r"(?:^|[/@=\s])(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?=[:/\s?]|$)", re.I)
# {{ env.X }}, {{ env('X') }}, a pipeline's @{env('X')}, and ${X}
_ENV = re.compile(r"[{@]\{\s*env(?:\.([A-Za-z_]\w*)|\(\s*['\"]([A-Za-z_]\w*)['\"])|\$\{([A-Za-z_]\w*)\}")
_DATABASE = re.compile(r"\.(duckdb|ddb|sqlite3?|db)$", re.I)
_WRITES = {"output_path", "output_file", "output_dir", "output_directory", "destination_path", "destination_file", "export_path"}
_SAVES_FILES = {"DataframeToExcelComponent", "DataframeToCsvComponent"}  # what they write is their file_path
_PROGRAMS = {"claude_code": "Claude Code", "codex": "Codex", "vibe": "Mistral Vibe", "opencode": "OpenCode", "hermes": "Hermes"}
# A file with one of these names is a key. It must never go along to GitHub.
_KEY_SETTING = re.compile(r"credential|secret|private_key|key_?file|key_path|keyfile|client_cert|service_account", re.I)
_KEY_FILE = re.compile(r"\.(pem|p12|pfx|key|ppk|jks|keystore)$|^\.env|^id_(rsa|ed25519|ecdsa)$|credentials?.*\.json$|service[-_ ]?account.*\.json$|client_secret.*\.json$", re.I)
# Words for people and models, not places. A path in them is only talk.
_PROSE = {"description", "system_prompt", "prompt", "prompt_template", "text", "instructions", "sql", "query", "summary"}


def is_local(value: str) -> bool:
    """The same rule as isLocalPath in the frontend's pathFields.ts."""
    v = value.strip().strip("\"'")
    if not v or "\n" in v or "{{" in v or "${" in v:
        return False
    if v.lower().startswith("file://"):
        return True
    if re.match(r"[a-z][a-z0-9+.-]+://", v, re.I):
        return False
    return bool(re.match(r"[a-z]:([\\/]|$)|\\\\[^\\]|~([\\/]|$)|(%userprofile%|\$home)([\\/]|$)", v, re.I) or _HOME.match(v))


def _place(value: str, root: Path) -> Path:
    v = ROOT.sub(lambda _: str(root), value.strip().strip("\"'"))
    v = re.sub(r"^file://", "", v, flags=re.I)
    path = Path(os.path.expandvars(os.path.expanduser(v)))
    return Path(os.path.normpath(path if path.is_absolute() else root / path))


def _where(value: str, root: Path) -> tuple[Path, str]:
    """The place, and the pattern after it: a step that reads a folder can say which files, as in photos/*.jpg."""
    path = _place(value, root)
    if path.exists():
        return path, ""
    first = next((n for n, part in enumerate(path.parts) if n and re.search(r"[*?\[{]", part)), None)
    return (path, "") if first is None else (Path(*path.parts[:first]), "/" + "/".join(path.parts[first:]))


def _inside(path: Path, root: Path) -> str | None:
    """Where it is in the project. A link is followed: what it points to doesn't go along."""
    try:
        return path.resolve().relative_to(root.resolve()).as_posix()
    except (ValueError, OSError):
        return None


def _values(value: Any, at: tuple = ()) -> Iterator[tuple[tuple, str]]:
    if isinstance(value, dict):
        for k, v in value.items():
            if k not in _PROSE:
                yield from _values(v, (*at, k))
    elif isinstance(value, list):
        for n, v in enumerate(value):
            yield from _values(v, (*at, n))
    elif isinstance(value, str) and value.strip():
        yield at, value


def _files(root: Path, pattern: str) -> list[Path]:
    return sorted(f for f in (root / "src").rglob(pattern) if not any(p.startswith(".") or p == "__pycache__" for p in f.relative_to(root).parts))


def _steps(root: Path, only: str | None = None) -> list[tuple[str, dict[str, Any]]]:
    return [(name, attributes) for name, _, attributes in _typed_steps(root, only)]


def _typed_steps(root: Path, only: str | None = None) -> list[tuple[str, str, dict[str, Any]]]:
    out = []
    for f in _files(root, "defs.yaml"):
        if only and f.parent.name != only:
            continue
        try:
            docs = [d for d in yaml.safe_load_all(f.read_text(encoding="utf-8")) if isinstance(d, dict)]
        except (OSError, yaml.YAMLError):
            continue  # a project that can't load says so by itself
        out += [(f.parent.name, str(d.get("type") or "").rsplit(".", 1)[-1], d["attributes"]) for d in docs if isinstance(d.get("attributes"), dict)]
    return out


_PACKED = "[tool.hatch.build.targets.wheel.force-include]"


def pack_files(root: Path) -> list[str]:
    """Dagster+ installs the project as a package, and there `{{ project_root }}` is where that package is. Only what the package
    holds can be read through it, so the files and folders that steps name that way are put in. Gives back what was added."""
    path = root / "pyproject.toml"
    if not path.exists():
        return []
    text = path.read_text(encoding="utf-8")
    build = ((tomllib.loads(text).get("tool") or {}).get("hatch") or {}).get("build") or {}
    packed = ((build.get("targets") or {}).get("wheel") or {}).get("force-include")
    if packed is None or _PACKED not in text:
        return []  # built in another way, by somebody who knows how
    # Without what it names, the project can't be installed at all.
    gone = [p for p, to in packed.items() if p == to and p != "pyproject.toml" and not p.startswith("src/") and not (root / p).exists()]
    for p in gone:
        text = re.sub(rf'(?m)^"{re.escape(p)}"\s*=.*(\n|$)', "", text)
    wanted = set()
    for _, attributes in _steps(root):
        for _, value in _values(attributes):
            place = _inside(_where(value, root)[0], root) if ROOT.match(value.strip()) else None
            if place and place != "." and (root / place).exists():
                wanted.add(place if place.startswith("src/") else place.split("/")[0])
    known = {p.rstrip("/") for p in packed} - set(gone)
    new = sorted(p for p in wanted - known if not (root / ".git").exists() or _git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", p))
    if new:
        text = text.replace(_PACKED, _PACKED + "".join(f'\n"{p}" = "{p}"' for p in new), 1)
    if new or gone:
        tomllib.loads(text)
        path.write_text(text, encoding="utf-8")
    return new


def _size(path: Path) -> int:
    total = 0
    for f in ([path] if path.is_file() else path.rglob("*")):
        if f.is_file():
            total += f.stat().st_size
            if total > _COPY_LIMIT:
                break
    return total


def _git(root: Path, *args: str, stdin: str | None = None) -> list[str]:
    try:
        r = subprocess.run(["git", *args], cwd=root, input=stdin, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20, **isolated_console_kwargs())
    except (OSError, subprocess.SubprocessError):
        return []
    return [p for p in r.stdout.split("\0") if p]


def _finding(kind: str, title: str, text: str, step: str | None = None, at: tuple = (), *, sure: bool = True, fix: str | None = None, only: str | None = None) -> dict[str, Any]:
    """`sure`: it fails there. Otherwise it runs, but not as somebody would expect. `only`: for one way of publishing."""
    return {"id": ":".join([kind, step or "", *map(str, at)]), "kind": kind, "title": title, "text": text, "step": step, "at": list(at), "sure": sure, "fix": fix, "only": only}


def _as_written(at: tuple | list) -> bool:
    """An agent's steps reach it as they are in the file: `{{ project_root }}` in them is never filled in. A plain path starts at the project."""
    return at[0] == "steps" and len(at) > 1


def _is_key_file(path: Path, at: tuple) -> bool:
    """Whether it is somebody's key: by what the setting is for, by its name, or by what a Google key file says in it."""
    setting = next((k for k in reversed(at) if isinstance(k, str)), "")
    if _KEY_SETTING.search(setting) or _KEY_FILE.search(path.name):
        return True
    try:
        return path.suffix.lower() == ".json" and path.is_file() and path.stat().st_size < 20_000 and '"private_key"' in path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False


def _path_finding(step: str, at: tuple, value: str, root: Path) -> dict[str, Any] | None:
    templated = bool(ROOT.search(value))
    if not templated and not is_local(value) and not re.match(r"\.\.[\\/]", value.strip()):
        return None
    if templated and ("{{" in ROOT.sub("", value)):
        return None
    path, _ = _where(value, root)
    within = _inside(path, root)
    if within is None and _is_key_file(path, at):
        return _finding("key_file", f"{path.name} is a key that is only on this computer", "Dagster+ can't reach it, and a key must not go to GitHub with your project. "
                        "If the step has a setting for a saved key, use that and paste what the file says. Otherwise give Dagster+ the key in its environment variables.", step, at)
    if within is not None:
        if templated and _as_written(at):
            return _finding("unfilled", f"{path.name} won't be found", "Dagster doesn't fill in the project's folder inside an agent's steps, so this step fails, here and on Dagster+.",
                            step, at, fix="Point to it in the project")
        if templated or not is_local(value):
            return None
        return _finding("written_here", f"{path.name} is looked for on this computer", "It is in your project, but the setting says where that is on this computer. "
                        "Dagster+ keeps the project somewhere else.", step, at, fix="Point to it in the project")
    kind = "folder" if path.is_dir() else "file"
    if not path.exists():
        return _finding("outside", f"{path.name or value} isn't in your project", "It is a place on this computer, which Dagster+ can't reach. "
                        "Use a file in the project, or cloud storage such as S3, Google Cloud Storage or Azure.", step, at)
    if at[-1] == "directory_path" or "{partition" in value:
        # A copy would never get a new file, so that is no help here.
        return _finding("watched", f"It waits for files in {path.name}, on this computer", "Dagster+ can't look in there, so nothing would start. Let it watch a folder in cloud storage: an address that starts with s3://, gs:// or az://.", step, at)
    small = _size(path) <= _COPY_LIMIT
    return _finding("outside", f"The {kind} {path.name} isn't in your project", f"It is only on this computer, so Dagster+ won't find it. "
                    + ("Copy it into the project, and it goes along. " if small else "It is too big to go along with the project. ")
                    + ("If it changes often, keep it in cloud storage instead." if small else "Keep it in cloud storage, such as S3, Google Cloud Storage or Azure."),
                    step, at, fix="Copy it into the project" if small else None)


def _on_disk(folder: str) -> bool:
    return "://" not in folder and "{{" not in ROOT.sub("", folder)


def _approval(step: str, at: tuple, own: bool = False) -> dict[str, Any]:
    """`own`: an approval inside an agent. That one always keeps its question and its paused work in a folder, wherever it is asked."""
    return _finding("approval", "An approval there would be lost", "Its answer is kept in a folder, and on Dagster+ that is gone when the run ends. "
                    + ("Give it a folder in cloud storage: one that starts with s3://, gs:// or az://. Asking in Slack or Teams doesn't change that, since the agent keeps its paused work there too." if own
                       else "Let a yes start the next step by itself (target: run_request, in Slack and Teams), which needs no folder. Or give it one in cloud storage, that starts with s3://, gs:// or az://."),
                    step, at)


_KEEPS = {"base": {"PostgresResourceComponent", "QdrantResourceComponent", "PineconeResourceComponent", "ChromaResourceComponent"},
          "graph": {"PostgresResourceComponent", "Neo4jResourceComponent", "FalkorDBResourceComponent"}}


def _stores(typed: list[tuple[str, str, dict[str, Any]]]) -> tuple[dict[str, str], set[str]]:
    """The connections knowledge can be kept in, and the Chroma ones that are only a folder."""
    databases, folders = {}, set()
    for _, kind, a in typed:
        key = str(a.get("resource_key") or "chroma_resource")
        if kind == "ChromaResourceComponent" and not a.get("host"):
            folders.add(key)
        elif kind in _KEEPS["base"] | _KEEPS["graph"] and a.get("resource_key") and not any(_SERVER.search(v) for _, v in _values(a)):
            databases[key] = kind
    return databases, folders


def _knowledge_folder(s: dict[str, Any], attributes: dict[str, Any], folders: set[str]) -> tuple[str, str] | None:
    """Whether a step keeps a knowledge base or graph in a folder, and which setting says so."""
    if s.get("op") == "write_graph":
        provider = s.get("provider") or ("" if attributes.get("graph_resource_key") else "networkx")
        return ("graph", "provider") if provider == "networkx" and _on_disk(str(s.get("path") or "graph.json")) else None
    if s.get("op") != "write_vector_store":
        return None
    if connection := attributes.get("vector_store_resource_key"):
        return ("base", "provider") if connection in folders else None
    return ("base", "provider") if str(s.get("provider") or "chromadb") in ("chromadb", "lancedb", "faiss") and _on_disk(str(s.get("connection_string") or "")) else None


def _in_steps(steps: list[tuple[str, dict[str, Any]]], root: Path, saved: dict[str, str], saving: set[str] = frozenset(), kept: set[Path] = frozenset(),
              databases: dict[str, str] | None = None, folders: set[str] = frozenset()) -> Iterator[dict[str, Any]]:
    """`saving`: the steps whose file_path is what they write. `kept`: folders that another step copies to cloud storage. `databases`, `folders`: as in `_stores`."""
    databases = databases or {}
    keys: dict[str, str | None] = {}
    for step, attributes in steps:
        for at, value in _values(attributes):
            key = next((k for k in reversed(at) if isinstance(k, str)), "")
            if key == "approval_dir":
                # In Slack and Teams, `run_request` keeps everything in the message itself and needs no folder.
                if len(at) == 1 and _on_disk(value) and attributes.get("target") != "run_request":
                    yield _approval(step, at, own=attributes.get("target") == "agentic_pipeline")
                continue  # an agent's own is told once for its step, below
            for name in (a or b or c for a, b, c in _ENV.findall(value)):
                keys.setdefault(name, step)
            if key.endswith(("_env_var", "_env")) and re.fullmatch(r"[A-Za-z_]\w*", value):
                keys.setdefault(value, step)
            if found := _path_finding(step, at, value, root):
                yield found
            elif _SERVER.search(value):
                yield _finding("server", "It connects to a server on this computer", f"{value.strip()[:80] if not re.search(r'[@?]', value) else 'Its address'} only means something here. "
                               "Dagster+ needs an address it can reach over the internet.", step, at)
            elif "://" not in value and not value.startswith("md:") and _DATABASE.search(value.strip()):
                yield _finding("database", f"{Path(value.strip()).name} starts over at every run", "It goes along as it is now. What a run saves in it is gone when that run ends, "
                               "so the next one won't see it. To keep it, use a database online, such as MotherDuck, Snowflake or BigQuery.", step, at, sure=False)
            elif key == "storage_uri" and _on_disk(value):
                yield _finding("database", "What it remembers is gone after the run", "It is kept in a folder, and on Dagster+ that is a new one every time. "
                               "Keep it in cloud storage: an address that starts with s3://, gs:// or az://.", step, at)
            elif key == "remember_answers_in" and _on_disk(value):
                yield _finding("forgotten", "AI answers aren’t remembered there", "They are kept in a file, and on Dagster+ that is gone after the run. So AI does every row again each time, and you pay for it again. "
                               "Keep them in cloud storage: an address that starts with s3://, gs:// or az://.", step, at, sure=False)
            elif (key in _WRITES or (at == ("file_path",) and step in saving)) and _on_disk(value) and not ({_place(value, root), *_place(value, root).parents} & kept):
                yield _finding("written", f"{Path(value.strip()).name} is gone after the run", "It is saved on the computer that runs it, and on Dagster+ that is a new one every time. "
                               "Save it in cloud storage to keep it.", step, at, sure=False)
        if any(value.startswith("claude-code/") for at, value in _values(attributes) if at[-1] == "model"):
            yield _finding("program", "It uses Claude Code on this computer", "Dagster+ doesn't have Claude Code or your sign-in. Choose an AI model with a key instead.", step, ("model",))
        nested = attributes.get("steps") if isinstance(attributes.get("steps"), list) else []
        for n, s in enumerate(nested):
            if not isinstance(s, dict):
                continue
            if s.get("op") in _PROGRAMS and not s.get("server_url_env_var"):  # a server of its own is reached from there too
                name = _PROGRAMS[s["op"]]
                yield _finding("program", f"It uses {name} on this computer", f"Dagster+ doesn't have {name} or your sign-in. In this step, choose an AI model with a key instead.",
                               step, ("steps", n, "op"))
            if s.get("op") == "approve" and _on_disk(str(s.get("approval_dir") or "")):
                yield _approval(step, ("steps", n, "approval_dir"), own=True)
            if attributes.get("execution_mode") != "sql" and (kept_in := _knowledge_folder(s, attributes, folders)):
                what, setting = kept_in
                online = next((c for c in databases if databases[c] in _KEEPS[what]), None)
                yield _finding("database", "What it learns there is gone after the run", f"This knowledge {what} is saved in a folder. On Dagster+ every run starts with the copy that was published, so agents keep answering from that one. "
                               + f"To keep new knowledge, {'open it' if what == 'base' else 'build it again under Templates'} and "
                               + (f"choose {online} under Keep it in" if online else f"connect a database under Keep it in, such as {'Postgres, Qdrant or Pinecone' if what == 'base' else 'Postgres or Neo4j'}") + ". Then run it once.",
                               step, ("steps", n, setting), sure=False)
    for name in _env_in_code(root):
        keys.setdefault(name, None)
    for name, step in keys.items():
        value = saved.get(name) or (os.environ.get(name) if step else "") or ""
        if name == "DESIGNER_RECEIPTS" or not value:
            continue  # the first is left empty there on purpose
        if is_local(value) and _place(value, root).is_dir():
            yield _finding("key", f"{name} points to a folder on this computer", "Dagster+ can't reach that folder, so files in it aren't found there and what is saved in it is lost. Put the files in cloud storage, "
                           "and give Dagster+ that address, such as s3://my-bucket/files.", step, (name,))
        elif is_local(value):
            yield _finding("key", f"{name} points to a file on this computer", "Dagster+ can't reach that file. Give it another value there.", step, (name,))
        elif _SERVER.search(value):
            yield _finding("key", f"{name} points to a server on this computer", "Dagster+ needs an address it can reach over the internet. Give it another value there.", step, (name,))


def _env_in_code(root: Path) -> set[str]:
    """The environment variables that the project's Python reads: os.environ["X"], os.environ.get("X") and os.getenv("X")."""
    names: set[str] = set()
    for f in _files(root, "*.py"):
        try:
            tree = ast.parse(f.read_text(encoding="utf-8"))
        except (OSError, SyntaxError, ValueError):
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Subscript) and ast.unparse(node.value).endswith("environ"):
                given = node.slice
            elif isinstance(node, ast.Call) and node.args and ast.unparse(node.func).endswith(("environ.get", "getenv")):
                given = node.args[0]
            else:
                continue
            if isinstance(given, ast.Constant) and isinstance(given.value, str):
                names.add(given.value)
    return names


def _in_code(root: Path) -> Iterator[dict[str, Any]]:
    for f in _files(root, "*.py"):
        try:
            tree = ast.parse(f.read_text(encoding="utf-8"))
        except (OSError, SyntaxError, ValueError):
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and len(node.value) < 500 and " " not in node.value.strip()[:2] and is_local(node.value) \
                    and _place(node.value, root).exists() and not re.fullmatch(r"/(tmp|users|home|mnt|media|volumes|private|root)/?", node.value.strip(), re.I):
                where = f.relative_to(root).as_posix()
                yield _finding("code", f"{f.name} uses a path on this computer", f"Line {node.lineno} says {node.value[:120]}. Dagster+ can't reach that. "
                               "Put the file in the project, or in cloud storage, and change the line.", None, (where, node.lineno))


def _left_out(steps: list[tuple[str, dict[str, Any]]], root: Path) -> Iterator[dict[str, Any]]:
    """Git skips some files, and GitHub refuses very big ones."""
    if not (root / ".git").exists():
        return
    named: dict[str, tuple[str, tuple]] = {}
    for step, attributes in steps:
        for at, value in _values(attributes):
            plain = ROOT.sub("", value.strip()).lstrip("/\\") if ROOT.match(value.strip()) else value.strip()
            if len(plain) < 300 and "{{" not in plain and "://" not in plain and re.search(r"[/\\.]", plain) and (root / plain).is_file() and _inside(root / plain, root):
                named.setdefault(_inside(root / plain, root) or "", (step, at))
    if named:
        for path in _git(root, "check-ignore", "-z", "--stdin", stdin="\0".join(named)):
            step, at = named[path]
            yield _finding("skipped", f"{Path(path).name} doesn't go to GitHub", "The project's .gitignore file says to skip it, so it won't reach Dagster+.", step, at, only="github")
    for path in _git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"):
        try:
            big = (root / path).stat().st_size
        except OSError:
            continue
        if big > _GITHUB_LIMIT:
            yield _finding("too_big", f"{Path(path).name} is too big for GitHub", f"It is {big / 1e6:.0f} MB, and GitHub takes at most 100. Keep it in cloud storage.", None, (path,), only="github")


def check(root: Path) -> list[dict[str, Any]]:
    """What to know before publishing, what fails first."""
    from .warehouse_recipe_service import read_env_file
    root = root.resolve()
    typed = _typed_steps(root)
    steps = [(name, attributes) for name, _, attributes in typed]
    saving = {name for name, kind, _ in typed if kind in _SAVES_FILES}
    kept = {_place(str(a["source_url"]), root) for _, kind, a in typed
            if kind == "ObjectStoreCopyAssetComponent" and "://" in str(a.get("dest_url") or "") and _on_disk(str(a.get("source_url") or "://"))}
    # A site that is put online in the same run is kept there. One that adds to its own pages needs them again next time.
    online = {str(k) for _, kind, a in typed if kind == "StaticSitePublishComponent" and a.get("target") != "local" and not a.get("dry_run")
              for k in (a.get("upstream_asset_key") if isinstance(a.get("upstream_asset_key"), list) else [a.get("upstream_asset_key")]) if k}
    kept |= {_place(str(a["output_dir"]), root) for _, kind, a in typed
             if kind == "StaticSiteComponent" and not (a.get("site_type") == "blog" and a.get("keep_posts", True)) and a.get("output_dir") and str(a.get("asset_name")) in online}
    found = {f["id"]: f for f in [*_in_steps(steps, root, read_env_file(root), saving, kept, *_stores(typed)), *_in_code(root), *_left_out(steps, root)]}
    return sorted(found.values(), key=lambda f: not f["sure"])


def _same(a: Path, b: Path) -> bool:
    if a.is_dir() and b.is_dir():
        here, there = ({f.relative_to(d).as_posix() for f in d.rglob("*") if f.is_file()} for d in (a, b))
        return here == there and all(_same(a / f, b / f) for f in here)
    return a.is_file() and b.is_file() and filecmp.cmp(a, b, shallow=False)


def _free_name(folder: Path, path: Path) -> Path:
    """Where to copy it. A copy that is already there and has the same in it is used again."""
    target, n = folder / path.name, 2
    while target.exists() and not _same(path, target):
        target = folder / f"{path.stem}-{n}{path.suffix}"
        n += 1
    return target


def fix(root: Path, finding_id: str, found: dict[str, Any] | None = None) -> tuple[str, dict[str, Any], str]:
    """Copies what is missing into the project. Gives the step, its settings to change, and the file or folder's new place.
    `found`: what `check` said, when that was just now. Raises LookupError when it isn't a problem any more."""
    root = root.resolve()
    found = found or next((f for f in check(root) if f["id"] == finding_id and f["fix"]), None)
    if not found:
        raise LookupError("That isn't a problem any more. Check again.")
    at = found["at"]
    attributes = next((a for _, a in _steps(root, found["step"]) if at[0] in a and _at(a, at) is not None), None)
    if attributes is None:
        raise LookupError("That isn't a problem any more. Check again.")
    path, pattern = _where(_at(attributes, at), root)
    if found["kind"] == "outside":
        (root / "data").mkdir(exist_ok=True)
        target = _free_name(root / "data", path)
        target.exists() or (shutil.copytree(path, target, symlinks=False, ignore=shutil.ignore_patterns(".git", ".venv", "node_modules", "__pycache__", ".env")) if path.is_dir() else shutil.copy2(path, target))
        within = target.relative_to(root).as_posix()
    else:
        within = _inside(path, root) or ""
    changed = copy.deepcopy(attributes[at[0]])
    new = (within or ".") + pattern if _as_written(at) else f"{{{{ project_root }}}}/{within}".rstrip("/") + pattern
    if len(at) == 1:
        changed = new
    else:
        holder = _at(changed, at[1:-1])
        holder[at[-1]] = new
    return found["step"], {at[0]: changed}, within


def _at(value: Any, path: list) -> Any:
    try:
        for k in path:
            value = value[k]
    except (KeyError, IndexError, TypeError):
        return None
    return value
