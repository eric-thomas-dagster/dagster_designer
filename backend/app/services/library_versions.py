"""Which version of Eric's component library (the `dagster-community-components` package) a project has, what the
latest release is, and what changed in between.

Designer's catalog is read from the library's GitHub main `manifest.json`, which is usually ahead of what a project has
installed (and sometimes ahead of the latest PyPI release). This module answers, for one project:

- installed: the version in the project's venv (falls back to its uv.lock);
- latest: the newest release on PyPI (cached; offline -> the last value seen, or None);
- needs_upgrade: catalog components the installed package does not ship (exact: read from the installed package's own
  class registry, so no version arithmetic is involved);
- unreleased: of those, the ones no release up to `latest` adds either (upgrading won't help yet) -- only reported when
  every release diff was read, otherwise unknown;
- releases: per release newer than `installed`, the catalog components it added or changed, from the GitHub compare
  between consecutive `v<version>` tags. Tags never move, so each compare is cached on disk for good.

Every network lookup degrades to "no information" (no badge, empty list) rather than an error.
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any

import httpx

PACKAGE = "dagster-community-components"
PYPI_URL = f"https://pypi.org/pypi/{PACKAGE}/json"
REPO = "eric-thomas-dagster/dagster-component-templates"
COMPARE_URL = f"https://api.github.com/repos/{REPO}/compare/{{base}}...{{head}}"

PYPI_TTL_SECONDS = 3600
PYPI_FAILURE_BACKOFF_SECONDS = 300
# Newest releases above the project's version that get a compare of their own; anything older is one combined entry.
MAX_RELEASE_DIFFS = 15
MAX_COMPARE_PAGES = 10  # 100 files a page

_pypi_cache: dict[str, Any] = {}  # {"fetched_at": float, "data": {...} | None, "failed_at": float}


def _cache_dir() -> Path:
    try:
        from ..core.config import settings
        d = Path(settings.data_dir) / "library_versions"
    except Exception:
        d = Path("./data/library_versions")
    d.mkdir(parents=True, exist_ok=True)
    return d


def parse_version(v: str | None):
    """A comparable key for a release string; None for anything unparseable."""
    if not v:
        return None
    try:
        from packaging.version import Version
        return Version(v)
    except Exception:
        nums = re.findall(r"\d+", v)
        return tuple(int(n) for n in nums) if nums else None


def is_newer(a: str | None, b: str | None) -> bool:
    """a > b, False when either can't be read."""
    ka, kb = parse_version(a), parse_version(b)
    if ka is None or kb is None:
        return False
    try:
        return ka > kb
    except TypeError:
        return False


# ── installed version ────────────────────────────────────────────────────────

def installed_version(project_dir: Path) -> str | None:
    """The dagster-community-components version the project actually runs: its venv's dist-info, else its uv.lock."""
    for pattern in (".venv/lib/python*/site-packages", ".venv/Lib/site-packages"):
        for sp in project_dir.glob(pattern):
            for dist in sp.glob("dagster_community_components-*.dist-info"):
                meta = dist / "METADATA"
                try:
                    for line in meta.read_text(encoding="utf-8", errors="replace").splitlines():
                        if line.startswith("Version:"):
                            return line.split(":", 1)[1].strip()
                        if not line.strip():
                            break
                except OSError:
                    pass
                m = re.match(r"dagster_community_components-(.+)\.dist-info$", dist.name)
                if m:
                    return m.group(1)
    try:
        lock = (project_dir / "uv.lock").read_text(encoding="utf-8")
    except OSError:
        return None
    return locked_version(lock)


def locked_version(lock: str) -> str | None:
    """The version a uv.lock names."""
    m = re.search(r'\[\[package\]\]\s*\nname\s*=\s*"dagster-community-components"\s*\nversion\s*=\s*"([^"]+)"', lock)
    return m.group(1) if m else None


def installed_component_ids(project_dir: Path) -> set[str] | None:
    """Ids the installed package ships (from its class registry), or None when that can't be read."""
    from .component_type_resolver import load_registry
    reg = load_registry(project_dir)
    if not reg:
        return None
    return {parts[-2] for parts in (p.split("/") for p in reg.values()) if len(parts) >= 2}


# ── PyPI ─────────────────────────────────────────────────────────────────────

def _summarize_pypi(payload: dict) -> dict:
    releases = []
    for ver, files in (payload.get("releases") or {}).items():
        if not files or all(f.get("yanked") for f in files):
            continue
        key = parse_version(ver)
        if key is None:
            continue
        try:
            if getattr(key, "is_prerelease", False):
                continue
        except Exception:
            pass
        uploaded = min((f.get("upload_time_iso_8601") or f.get("upload_time") or "" for f in files), default="")
        releases.append({"version": ver, "date": uploaded[:10]})
    releases.sort(key=lambda r: parse_version(r["version"]))
    latest = (payload.get("info") or {}).get("version") or (releases[-1]["version"] if releases else None)
    return {"latest": latest, "releases": releases}


async def pypi_info(at_least: str | None = None) -> dict | None:
    """{"latest": str, "releases": [{"version", "date"}...] oldest first}, cached an hour in memory and on disk.
    Offline or PyPI down: the last value seen (possibly from disk), else None. Failures back off for five minutes.
    `at_least` is a version someone needs now: a cached answer that is older is looked up again, since it may just be out."""
    now = time.time()
    data = _pypi_cache.get("data")
    too_old = bool(data and at_least and is_newer(at_least, data.get("latest")))
    if data and not too_old and now - _pypi_cache.get("fetched_at", 0) < PYPI_TTL_SECONDS:
        return data
    disk = _cache_dir() / "pypi.json"
    if data is None:
        try:
            data = json.loads(disk.read_text())
            _pypi_cache["data"] = data
        except Exception:
            data = None
    if now - _pypi_cache.get("failed_at", 0) < PYPI_FAILURE_BACKOFF_SECONDS:
        return data
    try:
        async with httpx.AsyncClient() as client:
            r = await client.get(PYPI_URL, timeout=8.0)
            r.raise_for_status()
            fresh = _summarize_pypi(r.json())
        if fresh.get("latest"):
            _pypi_cache.update({"data": fresh, "fetched_at": now})
            try:
                disk.write_text(json.dumps(fresh))
            except OSError:
                pass
            return fresh
    except Exception as e:
        print(f"[library_versions] PyPI lookup failed (using cache if any): {e}")
    _pypi_cache["failed_at"] = now
    return data


# ── GitHub compare between release tags ──────────────────────────────────────

def _github_headers() -> dict:
    h = {"Accept": "application/vnd.github+json"}
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token:
        h["Authorization"] = f"Bearer {token}"
    return h


def _compare_cache_file(base: str, head: str) -> Path:
    return _cache_dir() / f"compare_{base}...{head}.json".replace("/", "_")


async def compare_releases(base: str, head: str, client: httpx.AsyncClient | None = None) -> dict | None:
    """Files changed between the `v<base>` and `v<head>` tags: {"files": [{"path", "status"}], "complete": bool}.
    Cached on disk forever once complete (tags don't move). None when GitHub can't be reached or a tag is missing."""
    cache = _compare_cache_file(base, head)
    try:
        hit = json.loads(cache.read_text())
        if hit.get("complete"):
            return hit
    except Exception:
        pass
    own_client = client is None
    client = client or httpx.AsyncClient()
    files: list[dict] = []
    complete = False
    try:
        for page in range(1, MAX_COMPARE_PAGES + 1):
            r = await client.get(
                COMPARE_URL.format(base=f"v{base}", head=f"v{head}"),
                params={"per_page": 100, "page": page}, headers=_github_headers(), timeout=15.0,
            )
            if r.status_code != 200:
                return None
            body = r.json()
            batch = body.get("files") or []
            files += [{"path": f.get("filename", ""), "status": f.get("status", "")} for f in batch]
            if len(batch) < 100:
                complete = True
                break
    except Exception as e:
        print(f"[library_versions] GitHub compare v{base}...v{head} failed: {e}")
        return None
    finally:
        if own_client:
            await client.aclose()
    out = {"files": files, "complete": complete}
    if complete:
        try:
            cache.write_text(json.dumps(out))
        except OSError:
            pass
    return out


def components_touched(files: list[dict], manifest_components: list[dict]) -> tuple[list[str], list[str]]:
    """(added ids, changed ids) for a compare's file list. A component is added when its component.py is a new file,
    changed when anything else under its folder (code, schema.json, README...) changed."""
    by_path = {c["path"].rstrip("/"): c["id"] for c in manifest_components if c.get("path") and c.get("id")}
    added: set[str] = set()
    changed: set[str] = set()
    for f in files:
        path = f.get("path") or ""
        parts = path.split("/")
        for i in range(len(parts) - 1, 0, -1):
            cid = by_path.get("/".join(parts[:i]))
            if cid:
                if parts[i:] == ["component.py"] and f.get("status") == "added":
                    added.add(cid)
                else:
                    changed.add(cid)
                break
    return sorted(added), sorted(changed - added)


# ── the summary the catalog shows ────────────────────────────────────────────

async def version_status(project_dir: Path | None, manifest_components: list[dict], *, with_releases: bool = False) -> dict:
    """Everything the catalog needs about the project's library version; every field is best-effort."""
    installed = installed_version(project_dir) if project_dir else None
    pypi = await pypi_info()
    latest = (pypi or {}).get("latest")
    shipped = installed_component_ids(project_dir) if project_dir else None
    catalog_ids = [c["id"] for c in manifest_components if c.get("id")]
    needs_upgrade = sorted(i for i in catalog_ids if shipped is not None and i not in shipped)

    out: dict[str, Any] = {
        "package": PACKAGE,
        "installed": installed,
        "latest": latest,
        "upgrade_available": bool(installed and latest and is_newer(latest, installed)),
        "needs_upgrade": needs_upgrade,
        "unreleased": None,
        "added_in": {},
        "releases": [],
        "releases_complete": False,
        "offline": pypi is None,
    }
    if installed and latest and not out["upgrade_available"]:
        # Up to date with PyPI: whatever the package lacks is in main but not released yet.
        out["unreleased"] = needs_upgrade if shipped is not None else None
        out["releases_complete"] = True
        return out
    if not out["upgrade_available"] or not (with_releases or needs_upgrade):
        return out

    newer = [r for r in pypi["releases"] if is_newer(r["version"], installed) and not is_newer(r["version"], latest)]
    recent = newer[-MAX_RELEASE_DIFFS:]
    older = newer[:-MAX_RELEASE_DIFFS] if len(newer) > MAX_RELEASE_DIFFS else []

    # Pairs to compare: (installed -> last of `older`) combined, then each recent release against its predecessor.
    pairs: list[tuple[str, str, list[dict]]] = []
    prev = installed
    if older:
        pairs.append((installed, older[-1]["version"], older))
        prev = older[-1]["version"]
    for r in recent:
        pairs.append((prev, r["version"], [r]))
        prev = r["version"]

    complete = True
    added_anywhere: set[str] = set()
    async with httpx.AsyncClient() as client:
        for base, head, covered in pairs:
            diff = await compare_releases(base, head, client)
            if diff is None:
                complete = False
                continue
            complete = complete and diff.get("complete", False)
            added, changed = components_touched(diff["files"], manifest_components)
            added_anywhere.update(added)
            for cid in added:
                out["added_in"][cid] = head
            out["releases"].append({
                "version": head,
                "from_version": base,
                "date": covered[-1].get("date", ""),
                "combined": len(covered) > 1,
                "release_count": len(covered),
                "added": added,
                "changed": changed,
            })
    out["releases"].reverse()  # newest first
    out["releases_complete"] = complete
    if complete and shipped is not None:
        out["unreleased"] = [i for i in needs_upgrade if i not in added_anywhere]
    return out


def upgrade_requirement(pin: str | None, latest: str | None) -> list[str]:
    """`uv add` arguments for an explicit "upgrade the library" request. A project pinned with `==` stays pinned (to the
    latest release); another specifier is replaced by `>=latest`; an unpinned project just has the package upgraded."""
    if pin and latest:
        op = "==" if pin.startswith("==") else ">="
        return [f"{PACKAGE}{op}{latest}", "--upgrade-package", PACKAGE]
    return [PACKAGE, "--upgrade-package", PACKAGE]
