"""Python code an Airflow DAGs folder imports from beside it (plugins/, include/, modules/, ...).

People pick the dags folder, and the rest of their code sits next to it. Files are read as text, never imported. Only modules the DAGs
really name are brought along, and only from the same repository (without one: from the folder the DAGs folder is in)."""
from __future__ import annotations

import ast
import os
import re
import shutil
import sys
from pathlib import Path

_SKIP = {".git", "__pycache__", ".venv", "venv", "node_modules", "site-packages", ".claude", "tests", "test", "build", "dist"}
# Code and its templates. Settings files next door may hold passwords, so they stay where they are.
_KEEP = {".py", ".sql", ".j2", ".jinja", ".jinja2"}
_MAX_BYTES = 20 * 1024 * 1024
_LINE = re.compile(r"^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import|import\s+([A-Za-z_][\w.]*))", re.MULTILINE)


def imported(text: str) -> set[str]:
    """Dotted names a file imports. Relative imports are left out: they stay inside the folder."""
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):  # Python 2, or a template
        return {a or b for a, b in _LINE.findall(text)}
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names |= {a.name for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            names.add(node.module)
    return names


def _imports_under(path: Path) -> set[str]:
    files = [path] if path.is_file() else [f for f in path.rglob("*.py") if f.is_file()]
    names: set[str] = set()
    for f in files:
        try:
            names |= imported(f.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            continue
    return names


def _search_roots(src: Path) -> list[Path]:
    """The folders around the DAGs folder, nearest first, up to the repository's own."""
    if (src / ".git").exists() or src.parent == src:
        return []
    repo = next((p for p in list(src.parents)[:5] if (p / ".git").exists()), None)
    # The home folder is often a repository too (dotfiles): everything a person has is in there.
    if repo is None or repo == Path.home():
        return [src.parent] if src.parent not in (Path.home(), Path(src.anchor)) else []
    return [p for p in src.parents if p == repo or repo in p.parents]


def _children(folder: Path) -> list[Path]:
    try:
        return sorted(p for p in folder.iterdir() if p.is_dir() and not p.is_symlink() and p.name not in _SKIP and not p.name.startswith("."))
    except OSError:
        return []


_MAX_FOLDERS = 20_000


def _places(root: Path, src: Path, whole: bool) -> list[Path]:
    """Every folder below `root` where Python could find a module, nearest to the top first. Not inside a package: its modules go by the
    package's name. `whole`: False looks in three levels only, for a folder that isn't known to be one project."""
    out, level, depth = [root], [root], 0
    while level and len(out) < _MAX_FOLDERS and (whole or depth < 2):
        level = [c for folder in level for c in _children(folder) if c != src and (c.name == "plugins" or not (c / "__init__.py").is_file())]
        out += level
        depth += 1
    return out


def _old_plugins(roots: list[Path]) -> Path | None:
    """Airflow 1 gave a plugin's operators names of its own (`from airflow.operators import MyOperator`), so no import says plugins/."""
    for root in roots:
        folder = root / "plugins"
        if folder.is_dir() and not folder.is_symlink() and any("(AirflowPlugin)" in f.read_text(encoding="utf-8", errors="replace") for f in folder.rglob("*.py") if f.is_file()):
            return folder
    return None


def _module_in(folder: Path, name: str, wanted: set[str]) -> Path | None:
    file, package = folder / f"{name}.py", folder / name
    if file.is_file() and not file.is_symlink():
        return file
    if not package.is_dir() or package.is_symlink():
        return None
    parts = {w.split(".")[1] for w in wanted if "." in w}
    if parts:
        return package if all((package / f"{p}.py").is_file() or (package / p).is_dir() for p in parts) else None
    return package if (package / "__init__.py").is_file() else None


def _packages_named(folders: list[Path]) -> tuple[set[str], Path | None]:
    """What the nearest requirements.txt installs, as import names where they are the same, and the file."""
    for folder in folders:
        file = folder / "requirements.txt"
        if file.is_file():
            text = file.read_text(encoding="utf-8", errors="replace")
            names = {m.group(0).lower().replace("-", "_") for line in text.splitlines() if (m := re.match(r"[A-Za-z0-9][\w.-]*", line.strip()))}
            return names, file
    return set(), None


def _copy(found: Path, staged: Path, left: int) -> int:
    files = [found] if found.is_file() else [
        Path(root) / f for root, dirs, names in os.walk(found) if not dirs.__setitem__(slice(None), [d for d in dirs if d not in _SKIP])
        for f in names if Path(f).suffix.lower() in _KEEP
    ]
    files = [f for f in files if not f.is_symlink()]
    size = sum(f.stat().st_size for f in files)
    if size > left:
        return -1
    for f in files:
        to = staged / f.relative_to(found.parent)
        to.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, to)
    return size


def bring_along(src: Path, staged: Path) -> tuple[dict[str, str], list[str]]:
    """Copy the code `src` imports from beside it into `staged`, the scratch copy. Returns {module: where it was, seen from the folder
    the DAGs folder is in} and the names found nowhere, which are either packages or files the export lacks."""
    if not src.is_dir():
        return {}, []
    roots = _search_roots(src)
    whole = bool(roots) and (roots[-1] / ".git").exists()
    places: list[Path] = []  # looked up once, and only when something is missing
    packages, requirements = _packages_named([src, *roots])
    if requirements and not (staged / "requirements.txt").exists():
        shutil.copy2(requirements, staged / "requirements.txt")
    here = {p.stem if p.is_file() else p.name for p in staged.rglob("*") if p.is_dir() or p.suffix == ".py"} | {src.name, "airflow"}
    todo, found, unknown, left = _imports_under(staged), {}, set(), _MAX_BYTES
    if "plugins" not in here and any(re.match(r"airflow\.(operators|hooks|sensors|macros)\b", n) for n in todo) and (plugins := _old_plugins(roots)):
        size = _copy(plugins, staged, left)
        if size >= 0:
            left -= size
            found["plugins"] = os.path.relpath(plugins, src.parent).replace("\\", "/")
            here |= {p.stem for p in (staged / "plugins").iterdir()}  # Airflow imports these by their own names
            todo |= _imports_under(plugins)
    while todo:
        names: dict[str, set[str]] = {}
        for dotted in todo:
            names.setdefault(dotted.split(".")[0], set()).add(dotted)
        todo = set()
        for name, wanted in sorted(names.items()):
            if name in here or name in found or name in sys.stdlib_module_names or name.lower() in packages:
                continue
            if not places:  # the nearest folder's own first, then what is further away
                places = list(dict.fromkeys(p for root in roots for p in _places(root, src, whole)))
            hit = next((m for p in places if src not in (p, *p.parents) and (m := _module_in(p, name, wanted)) and m != src and m not in src.parents), None)
            size = _copy(hit, staged, left) if hit else -1
            if size < 0:
                unknown.add(name)
                continue
            left -= size
            unknown.discard(name)
            found[name] = os.path.relpath(hit, src.parent).replace("\\", "/")
            todo |= _imports_under(hit)
    return found, sorted(unknown)


def note(found: dict[str, str], unknown: list[str], pkg: str) -> str:
    """What the AI is told about them."""
    lines = []
    if found:
        lines.append(
            "Shared Python code the DAGs import was next to the DAGs folder, and is now in the export too: "
            + ", ".join(f"`{n}`" for n in found) + f". It is the person's own code, not a package with the same name. Copy what the converted tasks need "
            f"into the package (`src/{pkg}/include/`) with its code unchanged, apart from the imports between these modules, and use it. Don't replace it with a stand-in."
        )
    if unknown:
        lines.append(
            "Imported, but not in the export or near it: " + ", ".join(f"`{n}`" for n in unknown) + ". Add the ones that are well-known packages to the project's "
            "dependencies. One that is the person's own code: start the summary with its name, which tasks can't run without it, and the folder to put it in."
        )
    return "\n".join(lines)


def told(found: dict[str, str]) -> str:
    """The line in the import window."""
    places = list(dict.fromkeys(found.values()))
    shown = ", ".join(places[:4]) + (f" and {len(places) - 4} more" if len(places) > 4 else "")
    return f"Your DAGs use Python code from outside that folder. Bringing it along: {shown}"
