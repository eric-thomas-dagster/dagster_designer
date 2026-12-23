"""Make sure the Python packages a project's community components need are actually installed.

A component installed "as a package" copies nothing into the project, so its own requirements.txt (litellm + mcp for
agentic_pipeline, openai for openai_agent, ...) was never installed: the install said "success" and the first run died
with `No module named 'mcp'`. Every install path -- the AI bar, the Agent Builder, Add data, the config form -- must leave a
runnable project, so they all go through `ensure_dependencies`; `used_component_ids` + the project-level endpoint repair
projects that were installed before this existed.
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

from ..core.uv_binary import find_uv_binary, project_subprocess_env, venv_bin_path
from .component_type_resolver import PREFIX, load_registry

_CHECK_SCRIPT = r"""
import json, sys
from importlib import metadata
from packaging.requirements import Requirement
missing = []
for line in json.loads(sys.argv[1]):
    try:
        r = Requirement(line)
    except Exception:
        continue
    if r.marker is not None and not r.marker.evaluate():
        continue
    try:
        v = metadata.version(r.name)
    except metadata.PackageNotFoundError:
        missing.append(line); continue
    if r.specifier and not r.specifier.contains(v, prereleases=True):
        missing.append(line)
print(json.dumps(missing))
"""


def requirements_for_component(project_dir: Path, component_id: str) -> list[str]:
    """The component's own requirements.txt lines: from the installed package (package mode) or a vendored copy."""
    candidates: list[Path] = []
    for pattern in (".venv/lib/python*/site-packages", ".venv/Lib/site-packages"):
        for sp in project_dir.glob(pattern):
            pkg = sp / "dagster_community_components"
            # Assets live at assets/<category>/<id>/, but checks, sensors, jobs, schedules, ... sit directly under their
            # own folder (asset_checks/<id>/, sensors/<id>/): a lookup limited to assets/ found no requirements for them
            # and silently skipped the install (pandera_asset_check -> "No module named 'dagster_pandera'").
            candidates += sorted(pkg.glob(f"assets/*/{component_id}/requirements.txt"))
            candidates += sorted(pkg.glob(f"*/{component_id}/requirements.txt"))
    candidates += list(project_dir.glob(f"src/*/components/{component_id}/requirements.txt"))
    candidates += list(project_dir.glob(f"*/components/{component_id}/requirements.txt"))
    for c in candidates:
        lines = [l.strip() for l in c.read_text().splitlines()]
        return [l for l in lines if l and not l.startswith("#")]
    return []


def used_component_ids(project_dir: Path) -> set[str]:
    """Community component ids used by this project's defs.yaml files (resolved through the package's registry)."""
    import yaml

    reg = load_registry(project_dir)
    if not reg:
        return set()
    ids: set[str] = set()
    for f in project_dir.glob("src/*/defs/**/defs.yaml"):
        if ".local_defs_state" in f.parts:
            continue
        try:
            t = (yaml.safe_load(f.read_text()) or {}).get("type")
        except Exception:
            continue
        if isinstance(t, str) and t.startswith(PREFIX):
            path = reg.get(t[len(PREFIX):])
            if path and len(path.split("/")) >= 2:
                ids.add(path.split("/")[-2])
    return ids


def missing_requirements(project_dir: Path, requirements: list[str]) -> list[str]:
    """Which of `requirements` the project's own venv doesn't satisfy ([] if it can't tell: never block on a check)."""
    if not requirements:
        return []
    py = venv_bin_path(project_dir / ".venv", "python")
    if not py.exists():
        return []
    try:
        r = subprocess.run([str(py), "-c", _CHECK_SCRIPT, json.dumps(requirements)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
                           env=project_subprocess_env(project_dir))
        return json.loads(r.stdout.strip().splitlines()[-1]) if r.returncode == 0 and r.stdout.strip() else []
    except Exception:
        return []


def install_requirements(project_dir: Path, requirements: list[str], timeout: int = 900) -> tuple[bool, str]:
    """`uv add` them (recorded in pyproject, so they survive a re-sync). Returns (ok, short message)."""
    try:
        r = subprocess.run([find_uv_binary("uv"), "add", *requirements], cwd=str(project_dir),
                           env=project_subprocess_env(project_dir), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    except Exception as e:
        return False, str(e)[:300]
    if r.returncode != 0:
        return False, " | ".join((r.stderr or r.stdout or "").strip().splitlines()[-4:])[:500]
    return True, ""


def package_provides(project_dir: Path, component_id: str) -> bool | None:
    """Does the project's installed dagster-community-components package ship `component_id`?
    None when it can't tell (no venv / package / readable registry) -- never block on that."""
    reg = load_registry(project_dir)
    if not reg:
        return None
    return any(path.split("/")[-2:-1] == [component_id] for path in reg.values())


def package_pin(project_dir: Path) -> str | None:
    """The version specifier the project's pyproject.toml puts on dagster-community-components (e.g. '==0.10.120',
    '<0.11'), or None if it's listed bare / not listed (the uv.lock then holds whatever was current when it was made,
    which isn't a choice anyone made)."""
    import re
    try:
        text = (project_dir / "pyproject.toml").read_text()
    except OSError:
        return None
    m = re.search(r"""["']dagster[-_]community[-_]components(?:\[[^\]]*\])?\s*([<>=!~][^"']*)["']""", text)
    return m.group(1).strip() if m else None


def upgrade_package(project_dir: Path, requirement: list[str] | None = None) -> tuple[bool, str]:
    """Upgrade the project's dagster-community-components (`uv add`, so pyproject and uv.lock follow) and forget the
    cached class registry. `requirement` overrides the default bare upgrade, e.g. to move a `==` pin. Returns (ok, msg)."""
    from .component_type_resolver import _cache
    ok, msg = install_requirements(
        project_dir, requirement or ["dagster-community-components", "--upgrade-package", "dagster-community-components"]
    )
    _cache.clear()
    return ok, msg


def ensure_package_provides(project_dir: Path, component_id: str, *, install_mode: str = "as_package",
                            allow_pinned_upgrade: bool = False, latest: str | None = None) -> dict:
    """Package-mode installs only write a `type: dagster_community_components.<X>Component` reference; the class itself
    comes from the project's dagster-community-components. The palette's catalog is newer than that version, so a
    freshly offered component can be missing from it (Anthropic usage ingestion vs a project on 0.10.120): the schema
    lookup then 404s and the config form spins forever.

    If the project's package lacks the component: upgrade just that package -- unless the user deliberately pinned it
    (a version specifier in pyproject, or the vendored_pinned install mode), in which case report `blocked` with a
    message instead, and upgrade only when the caller says the user agreed (`allow_pinned_upgrade`). A pin is then moved
    the way "Upgrade library" moves it (`library_versions.upgrade_requirement`: `==` stays pinned, to `latest`), since a
    bare `uv add` can't get past it; `latest` is the newest release, which the async caller looks up. Never raises.
    Returns {"upgraded": bool, "blocked": message | None, "failed": reason | None}."""
    out = {"upgraded": False, "blocked": None, "failed": None}
    if package_provides(project_dir, component_id) is not False:
        return out
    pin = package_pin(project_dir)
    if (install_mode == "vendored_pinned" or pin) and not allow_pinned_upgrade:
        what = f"pinned to dagster-community-components{pin}" if pin else "set to keep component versions pinned"
        out["blocked"] = (
            f"'{component_id}' needs a newer dagster-community-components than this project has installed, and the "
            f"project is {what}. Upgrade the package to use it (or pick a different component)."
        )
        return out
    requirement = None
    if pin:
        if not latest:
            out["failed"] = (f"the project pins dagster-community-components{pin} and the latest release couldn't be "
                             "looked up to move the pin to (offline?)")
            return out
        from .library_versions import upgrade_requirement
        requirement = upgrade_requirement(pin, latest)
    ok, msg = upgrade_package(project_dir, requirement)
    if not ok:
        out["failed"] = msg
    elif package_provides(project_dir, component_id) is False:
        out["failed"] = f"the latest dagster-community-components still lacks {component_id}"
    else:
        out["upgraded"] = True
    return out


def ensure_dependencies(project_dir: Path, component_ids: set[str] | list[str]) -> dict:
    """Install whatever the given components need that the project's venv lacks. Never raises.
    Returns {"checked": [...ids], "installed": [...requirements], "failed": "reason" | None}."""
    wanted: list[str] = []
    for cid in sorted(component_ids):
        for line in requirements_for_component(project_dir, cid):
            if line not in wanted:
                wanted.append(line)
    missing = missing_requirements(project_dir, wanted)
    if not missing:
        return {"checked": sorted(component_ids), "installed": [], "failed": None}
    ok, msg = install_requirements(project_dir, missing)
    return {"checked": sorted(component_ids), "installed": missing if ok else [], "failed": None if ok else msg}
