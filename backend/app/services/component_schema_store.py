"""Settings schemas of components that come from installed packages, kept on disk.

Working one out runs two programs in the project's Python (10-18 s on Windows). The answer only depends on the packages
installed there, so it is keyed by them. A component written in the project itself can change at any time: never stored.
"""
import functools
import hashlib
import json
import os
from pathlib import Path

from ..core.config import settings
from ..models.component import ComponentSchema


def _site_packages(project_dir: Path) -> Path | None:
    venv = project_dir / ".venv"
    windows = venv / "Lib" / "site-packages"
    if windows.is_dir():
        return windows
    return next(iter(sorted((venv / "lib").glob("python*/site-packages"))), None)


@functools.lru_cache(maxsize=1)
def _our_code() -> bytes:
    """Changes when Designer changes how a schema is built."""
    here = Path(__file__).resolve().parent.parent
    files = [here / "api" / "components.py", here.parent / "scripts" / "inspect_component.py"]
    return hashlib.sha256(b"".join(f.read_bytes() for f in files if f.exists())).digest()


def installed_names(project_dir: Path, package: str) -> list[str] | None:
    """The installed versions that decide this package's schemas, or None when it isn't an ordinary installed package."""
    site = _site_packages(project_dir)
    # An editable install has no folder here: its code can change without a new version.
    if site is None or not package.isidentifier() or not (site / package).is_dir():
        return None
    try:
        installed = sorted(n for n in os.listdir(site) if n.endswith(".dist-info"))
    except OSError:
        return None
    if package.startswith("dagster"):
        # Only these decide the settings. With every other package in the key, adding one step's packages (pandas, a database
        # driver) made every other form slow again, and no two projects could share an answer.
        deciding = tuple(f"{p}-" for p in ("dagster", "dagster_shared", "pydantic", "pydantic_core", package))
        installed = [n for n in installed if n.lower().startswith(deciding)]
    return installed


def path_for(project_dir: Path, component_type: str) -> Path | None:
    """Where this schema is stored, or None when it must not be (not from an ordinary installed package)."""
    installed = installed_names(project_dir, component_type.split(".")[0])
    if installed is None:
        return None
    key = hashlib.sha256("\n".join([component_type, *installed]).encode("utf-8") + _our_code()).hexdigest()
    return settings.data_dir / "cache" / "component_schemas" / f"{key[:32]}.json"


def is_stand_in(schema: object) -> bool:
    """What the library answers for a component whose packages aren't there (yet): no settings at all. Never the real answer."""
    return isinstance(schema, dict) and schema.get("title") == "_MissingDepsAttributesModel"


def load(path: Path | None) -> ComponentSchema | None:
    if path is None:
        return None
    try:
        found = json.loads(path.read_text(encoding="utf-8"))
        return None if is_stand_in(found.get("schema")) else ComponentSchema(**found)
    except (OSError, ValueError, TypeError):
        return None


def save(path: Path | None, component: ComponentSchema) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(component.model_dump(mode="json", by_alias=True)), encoding="utf-8")
        tmp.replace(path)
    except Exception as e:  # noqa: BLE001 -- only a cache
        print(f"[component schema] could not save {component.type}: {e}", flush=True)
