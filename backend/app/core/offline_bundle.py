"""The desktop app's offline bundle, and what Designer does with it when the network is unreachable.

A Release build of the desktop app ships `<Resources>/offline/` (built by the desktop repo's
scripts/build-offline-bundle.sh): a managed Python, a wheelhouse of everything the backend and a new project need
(create-dagster, dagster, the dg CLI, dagster-webserver, hatchling, Eric's component library and its CLI), and
`bundle.json` describing it. The library's wheel carries its own `manifest.json` and every component's `schema.json`,
so it doubles as the catalog snapshot, matched by construction to the library version a project gets offline.

Online, nothing here changes behaviour: the catalog comes from GitHub main and packages from the index. When the index
can't be reached:
  * the catalog falls back to the snapshot (`snapshot_manifest`, `snapshot_file`), and the UI says so
    (`catalog_status`: "using bundled catalog from <date>");
  * every uv call the backend makes resolves from the wheelhouse only, with the bundled Python (`refresh_network_mode`
    sets UV_OFFLINE, UV_NO_INDEX and UV_FIND_LINKS, and puts the bundled Python first, in this process's environment,
    which subprocesses inherit), so projects can still be created and the library added to them;
  * the library CLI's manifest cache is seeded so `dagster-component add` works without fetching it.

Outside the desktop app (the web app, a dev checkout) there is no bundle and every function here is a no-op.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import zipfile
from functools import lru_cache
from pathlib import Path
from typing import Any

# Where the catalog's file URLs point (manifest readme_url/schema_url/component_url/example_url); the same paths sit
# under dagster_community_components/ in the library wheel.
_RAW_PREFIX = "https://raw.githubusercontent.com/eric-thomas-dagster/dagster-component-templates/"

# What offline mode set (refresh_network_mode), and what those variables held before, so going back online puts back
# exactly what the person had (say their own UV_PYTHON).
_offline_env: dict[str, str] = {}
_saved_env: dict[str, str | None] = {}

_lock = threading.Lock()
_network: dict[str, Any] = {"online": None, "checked_at": 0.0}
# What the catalog was last served from: "live", "bundled", or None before the first load.
_catalog_source: dict[str, Any] = {"source": None, "at": 0.0}


def bundle_dir() -> Path | None:
    """The offline bundle, if this backend runs from an app that has one.

    DESIGNER_OFFLINE_BUNDLE overrides (the launch test, a dev trying it out). Otherwise it sits next to the bundled
    backend: <this file>.parents: [0]=core, [1]=app, [2]=backend, [3]=Resources.
    """
    env = os.environ.get("DESIGNER_OFFLINE_BUNDLE")
    candidates = [Path(env)] if env else [Path(__file__).resolve().parents[3] / "offline"]
    for d in candidates:
        if (d / "bundle.json").is_file():
            return d
    return None


def bundle_info() -> dict[str, Any] | None:
    d = bundle_dir()
    if not d:
        return None
    try:
        return json.loads((d / "bundle.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def wheelhouse() -> Path | None:
    d = bundle_dir()
    return d / "wheelhouse" if d and (d / "wheelhouse").is_dir() else None


def bundled_python() -> Path | None:
    d, info = bundle_dir(), bundle_info()
    if not d or not info or not info.get("python_exe"):
        return None
    p = d / info["python_exe"]
    return p if p.exists() else None


def library_wheel() -> Path | None:
    wh, info = wheelhouse(), bundle_info()
    if not wh:
        return None
    if info and info.get("library_wheel") and (wh / info["library_wheel"]).is_file():
        return wh / info["library_wheel"]
    found = sorted(wh.glob("dagster_community_components-*.whl"))
    return found[-1] if found else None


@lru_cache(maxsize=1)
def _wheel_zip(path: str) -> zipfile.ZipFile:
    return zipfile.ZipFile(path)


def _read_from_wheel(member: str) -> bytes | None:
    whl = library_wheel()
    if not whl:
        return None
    try:
        return _wheel_zip(str(whl)).read(member)
    except (KeyError, OSError, zipfile.BadZipFile):
        return None


@lru_cache(maxsize=1)
def _snapshot_manifest_cached(wheel: str) -> dict[str, Any] | None:
    raw = _read_from_wheel("dagster_community_components/manifest.json")
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


def snapshot_manifest() -> dict[str, Any] | None:
    """The catalog manifest that shipped with the app (the bundled library wheel's own manifest.json), or None."""
    whl = library_wheel()
    return _snapshot_manifest_cached(str(whl)) if whl else None


def snapshot_file(url: str | None) -> bytes | None:
    """A catalog file (schema.json, README.md, component.py, an example) by its GitHub URL, read from the bundled
    library wheel instead. None if there's no bundle, the URL isn't a catalog file, or the wheel doesn't have it."""
    if not url or not url.startswith(_RAW_PREFIX):
        return None
    rest = url[len(_RAW_PREFIX):]
    if "/" not in rest:
        return None
    path = rest.split("/", 1)[1]  # drop the ref (main, a tag, a sha)
    return _read_from_wheel(f"dagster_community_components/{path}")


def snapshot_json(url: str | None) -> Any | None:
    raw = snapshot_file(url)
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


def note_catalog_source(source: str) -> None:
    _catalog_source.update(source=source, at=time.time())


def _index_url() -> str:
    for var in ("UV_DEFAULT_INDEX", "UV_INDEX_URL", "PIP_INDEX_URL"):
        if os.environ.get(var):
            return os.environ[var].split()[0]
    return "https://pypi.org/simple/"


def _probe_index() -> bool:
    """Can the package index be reached? Through the same proxy settings uv would use (httpx honours HTTPS_PROXY)."""
    import httpx
    try:
        httpx.head(_index_url(), timeout=4.0, follow_redirects=True)
        return True
    except Exception:
        return False


def network_available(max_age: float = 30.0) -> bool:
    with _lock:
        if _network["online"] is not None and time.time() - _network["checked_at"] < max_age:
            return _network["online"]
    online = _probe_index()
    with _lock:
        _network.update(online=online, checked_at=time.time())
    return online


def offline_mode_active() -> bool:
    return bool(_offline_env)


def refresh_network_mode(max_age: float = 30.0) -> bool:
    """Point uv at the wheelhouse while the index is unreachable, and back at the index once it isn't.

    Sets/clears UV_OFFLINE, UV_NO_INDEX, UV_FIND_LINKS and the bundled Python's place on PATH in this process's
    environment, so every uv/uvx the backend
    starts afterwards inherits them (they are spread over dozens of call sites). Call it before work that installs
    packages. Returns True when offline mode is on. A no-op without a bundle.
    """
    wh = wheelhouse()
    if not wh:
        return False
    if network_available(max_age):
        if _offline_env:
            for var, value in _offline_env.items():
                if os.environ.get(var) != value:
                    continue  # changed since; leave it
                if _saved_env.get(var) is None:
                    os.environ.pop(var, None)
                else:
                    os.environ[var] = _saved_env[var]
            _offline_env.clear()
            _saved_env.clear()
            print("[offline] package index reachable again: uv uses it", flush=True)
        return False
    if not _offline_env:
        print(f"[offline] package index unreachable: uv installs from the bundled wheels at {wh}", flush=True)
        _offline_env.update(UV_OFFLINE="1", UV_NO_INDEX="1", UV_FIND_LINKS=str(wh))
        # The wheels are built for the bundled Python, so a new environment must use it, not a Python the person already
        # has (say 3.14: no wheels for it here). First on PATH, and system Pythons preferred over uv-managed ones, makes
        # it uv's pick. Not UV_PYTHON: that would also make `uv pip install` target the bundled Python itself instead of
        # the project's .venv.
        py = bundled_python()
        if py:
            _offline_env["UV_PYTHON_PREFERENCE"] = "system"
            _offline_env["PATH"] = f"{py.parent}{os.pathsep}{os.environ.get('PATH', '')}"
        _saved_env.update({var: os.environ.get(var) for var in _offline_env})
        os.environ.update(_offline_env)
    seed_cli_manifest_cache()
    return True


_NARROWED_MARK = "# dagster-designer: created offline, was "
_REQUIRES_PYTHON = re.compile(r'^(requires-python\s*=\s*)"([^"]*)"[ \t]*(#[^\n]*)?$', re.MULTILINE)


def narrow_requires_python(project_dir: Path) -> bool:
    """Offline, limit a new project to the bundled Python's minor version (create-dagster writes >=3.11,<3.15).

    `uv sync` / `uv add` lock for every Python the project allows, and need wheels for each; the bundled ones are built
    for one. The original range is kept in a comment on the same line, and `restore_requires_python` puts it back the
    next time Designer installs the project's dependencies online. Returns True if it changed the file.
    """
    info = bundle_info() or {}
    parts = str(info.get("python", "")).split(".")
    pyproject = project_dir / "pyproject.toml"
    if len(parts) < 2 or not pyproject.is_file():
        return False
    major, minor = int(parts[0]), int(parts[1])
    text = pyproject.read_text(encoding="utf-8")
    m = _REQUIRES_PYTHON.search(text)
    if not m or _NARROWED_MARK in (m.group(3) or ""):
        return False
    line = f'{m.group(1)}">={major}.{minor},<{major}.{minor + 1}"  {_NARROWED_MARK}"{m.group(2)}"'
    pyproject.write_text(text[:m.start()] + line + text[m.end():], encoding="utf-8")
    print(f"[offline] {pyproject}: requires-python narrowed to {major}.{minor} (the bundled wheels' Python)", flush=True)
    return True


def restore_requires_python(project_dir: Path) -> bool:
    """Undo `narrow_requires_python` (online again). Returns True if it changed the file."""
    pyproject = project_dir / "pyproject.toml"
    if not pyproject.is_file():
        return False
    text = pyproject.read_text(encoding="utf-8")
    m = _REQUIRES_PYTHON.search(text)
    comment = (m.group(3) or "") if m else ""
    if not m or _NARROWED_MARK not in comment:
        return False
    original = comment.split(_NARROWED_MARK, 1)[1].strip().strip('"')
    pyproject.write_text(text[:m.start()] + f'{m.group(1)}"{original}"' + text[m.end():], encoding="utf-8")
    print(f"[offline] {pyproject}: requires-python restored to {original}", flush=True)
    return True


def put_bundled_python_on_path() -> None:
    """Let uv find the bundled Python instead of downloading one (a project needs >= 3.11, and a fresh machine may have
    none). Appended, so a Python the person already has still wins. Called once at startup."""
    py = bundled_python()
    if not py:
        return
    bin_dir = str(py.parent)
    path = os.environ.get("PATH", "")
    if bin_dir not in path.split(os.pathsep):
        os.environ["PATH"] = f"{path}{os.pathsep}{bin_dir}" if path else bin_dir


def seed_cli_manifest_cache() -> None:
    """The library CLI reads its manifest from ~/.cache/dagster-community-components/manifest.json when that is under
    an hour old, and fetches it otherwise. Offline: refresh the cache's age if there is one (it came from an earlier
    online run, so it's at least as new as the snapshot), or write the snapshot there."""
    cache = Path.home() / ".cache" / "dagster-community-components" / "manifest.json"
    try:
        if cache.is_file():
            os.utime(cache, None)
            return
        manifest = snapshot_manifest()
        if manifest:
            cache.parent.mkdir(parents=True, exist_ok=True)
            cache.write_text(json.dumps(manifest), encoding="utf-8")
    except OSError as e:
        print(f"[offline] could not seed the library CLI's manifest cache: {e}", flush=True)


def catalog_status() -> dict[str, Any]:
    """What the UI shows: where the catalog comes from right now, and what shipped with the app."""
    info = bundle_info()
    return {
        "source": _catalog_source["source"],
        # The package index can't be reached (uv is installing from the bundled wheels). The catalog can be "bundled"
        # without this (GitHub down, the index up), and stays "bundled" for up to a minute after the network is back.
        "offline": offline_mode_active(),
        "bundled": None if not info else {
            "library_version": info.get("library_version"),
            "catalog_date": info.get("catalog_last_updated") or (info.get("built_at") or "")[:10],
            "components": info.get("catalog_components"),
            "create_dagster_version": info.get("create_dagster_version"),
            "built_at": info.get("built_at"),
        },
    }
