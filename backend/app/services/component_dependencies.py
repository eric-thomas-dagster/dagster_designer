"""Make sure the Python packages a project's community components need are actually installed.

A component installed "as a package" copies nothing into the project, so its own requirements.txt (litellm + mcp for
agentic_pipeline, openai for openai_agent, ...) was never installed: the install said "success" and the first run died
with `No module named 'mcp'`. Every install path -- the AI bar, the Agent Builder, Add data, the config form -- must leave a
runnable project, so they all go through `ensure_dependencies`; `used_component_ids` + the project-level endpoint repair
projects that were installed before this existed.
"""
from __future__ import annotations

import json
import re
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
        missing.append(line); continue
    # flaml without what flaml[automl] adds is there, but can't be used.
    for extra in r.extras:
        added = [Requirement(q) for q in metadata.requires(r.name) or [] if "extra" in q]
        added = [q for q in added if q.marker and q.marker.evaluate({"extra": extra}) and not q.marker.evaluate({"extra": ""})]
        try:
            for q in added:
                metadata.version(q.name)
        except metadata.PackageNotFoundError:
            missing.append(line); break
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
        # "networkx>=2.8  # why" too: a line with its comment still on can't be read as a requirement, and was skipped.
        lines = [re.sub(r"(^|\s)#.*$", "", l).strip() for l in c.read_text(encoding="utf-8").splitlines()]
        # Copied from a command, some come with its quotes: "flaml[automl]".
        return [l for l in (l.strip("\"'") for l in lines) if l]
    return []


# Packages a component only needs for some of its options. Its requirements.txt has them as comments, so building a
# knowledge base with the form's own defaults (local embeddings, ChromaDB) saved fine and then failed on its first run.
_EMBEDDING_PACKAGES = {
    "sentence_transformers": ["sentence-transformers"], "openai": ["openai"], "cohere": ["cohere"],
    "litellm": ["litellm"], "voyage": ["voyageai>=0.3.0"],
}
_STORE_PACKAGES = {
    "chromadb": ["chromadb"], "pinecone": ["pinecone"], "qdrant": ["qdrant-client"], "s3vectors": ["boto3"],
    "lancedb": ["lancedb"], "pgvector": ["psycopg[binary]"],
}
# rag_pipeline reads some stores through other drivers than context_engineering_pipeline writes them with.
_RETRIEVER_PACKAGES = {
    **_STORE_PACKAGES, "pgvector": ["psycopg2-binary>=2.9.0"], "weaviate": ["weaviate-client>=4.0.0"],
    "bigquery": ["google-cloud-bigquery", "google-auth"], "snowflake": ["snowflake-connector-python"],
}
_GRAPH_PACKAGES = {
    "postgres": ["psycopg[binary]>=3.1"], "neo4j": ["neo4j"], "memgraph": ["neo4j"], "arcadedb": ["neo4j"],
    "falkordb": ["falkordb"], "rdflib": ["rdflib"],
}
# In a component's requirements.txt, but only its default options use them, and they are big: installed once its settings
# are known to need them (a form installs the step first, and sends the settings after).
_ONLY_BY_DEFAULT = {"knowledge_search_server": {"sentence-transformers", "chromadb"}}


# What opens an address in a bucket, for the steps that read and save files.
_BUCKET_PACKAGES = {"s3": "s3fs", "s3a": "s3fs", "gs": "gcsfs", "gcs": "gcsfs", "az": "adlfs", "abfs": "adlfs", "abfss": "adlfs"}
_OPEN_BUCKETS = {"file_ingestion", "file_lister", "dataframe_to_excel", "dataframe_to_csv", "data_enricher", "object_store_copy_asset"}


def _bucket_drivers(component_id: str, attrs: dict) -> list[str]:
    if component_id not in _OPEN_BUCKETS:
        return []
    schemes = [v.split("://", 1)[0].strip().lower() for v in attrs.values() if isinstance(v, str) and "://" in v[:12]]
    return list(dict.fromkeys(_BUCKET_PACKAGES[s] for s in schemes if s in _BUCKET_PACKAGES))


# What opens a database's address (postgresql://...), for the steps that take one. A plain postgresql:// means another driver
# from SQLAlchemy 2.1 on (psycopg) than before (psycopg2, which many steps also use themselves): both.
_POSTGRES_DRIVERS = ["psycopg2-binary", "psycopg[binary]"]
_DATABASE_PACKAGES = {
    "postgres": _POSTGRES_DRIVERS, "postgresql": _POSTGRES_DRIVERS, "postgresql+psycopg2": ["psycopg2-binary"], "postgresql+psycopg": ["psycopg[binary]"],
    "mysql+pymysql": ["pymysql"], "mariadb+pymysql": ["pymysql"], "mssql+pyodbc": ["pyodbc"], "mssql+pymssql": ["pymssql"],
    "oracle+oracledb": ["oracledb"], "snowflake": ["snowflake-sqlalchemy"], "bigquery": ["sqlalchemy-bigquery"], "duckdb": ["duckdb-engine"],
}


def database_drivers(attributes: dict | None, env: dict[str, str]) -> list[str]:
    """The drivers for the databases these settings name, by address or by the saved key that holds it. Only how an address
    begins is looked at."""
    def texts(value):
        if isinstance(value, dict):
            value = list(value.values())
        return [t for v in value for t in texts(v)] if isinstance(value, list) else [value] if isinstance(value, str) else []

    out: list[str] = []
    for text in texts(attributes or {}):
        text = text.strip()
        named = re.fullmatch(r"\{\{\s*env(?:\.(\w+)|\(\s*['\"](\w+)['\"].*?\))\s*\}\}", text)
        address = env.get(named[1] or named[2] if named else text) or text
        out += _DATABASE_PACKAGES.get(address.split("://", 1)[0].strip().lower(), []) if "://" in address else []
    return list(dict.fromkeys(out))


def requirements_for_config(component_id: str, attributes: dict | None) -> list[str]:
    """What the options chosen in `attributes` need on top of the component's requirements.txt."""
    attrs = attributes if isinstance(attributes, dict) else {}
    if attrs.get("execution_mode") == "sql":  # runs inside the warehouse
        return []
    steps = [s for s in attrs.get("steps") or [] if isinstance(s, dict)] if isinstance(attrs.get("steps"), list) else []
    out: list[str] = _bucket_drivers(component_id, attrs)

    if component_id == "context_engineering_pipeline":
        for s in steps:
            op = s.get("op")
            if op == "embed":
                out += _EMBEDDING_PACKAGES.get(s.get("provider") or "sentence_transformers", [])
            elif op == "write_vector_store":
                out += _STORE_PACKAGES.get(s.get("provider") or "chromadb", [])
            elif op == "classify":
                out += {"zero_shot": ["transformers", "torch"], "llm": ["litellm"]}.get(s.get("mode") or "zero_shot", [])
            elif op == "enrich" or (op == "chunk" and s.get("qa_source") == "llm"):
                out += ["litellm"]
    elif component_id == "knowledge_graph_builder":
        for s in steps:
            op = s.get("op")
            if op == "extract":
                out += {"llm": ["litellm"], "spacy": ["spacy"]}.get(s.get("method") or "llm", [])
            elif op == "resolve":
                if s.get("embedding_similarity_threshold") is not None:
                    out += _EMBEDDING_PACKAGES.get(s.get("embed_provider") or "sentence_transformers", [])
                if s.get("llm_adjudication"):
                    out += ["litellm"]
            elif op == "write_graph":
                out += _GRAPH_PACKAGES.get(s.get("provider") or "networkx", [])
    elif component_id == "rag_pipeline":
        retrievers = attrs.get("retrievers")
        for r in retrievers.values() if isinstance(retrievers, dict) else []:
            if not isinstance(r, dict):
                continue
            out += _RETRIEVER_PACKAGES.get(r.get("kind") or "", [])
            embedding = r.get("embedding")
            if isinstance(embedding, dict):
                out += _EMBEDDING_PACKAGES.get(embedding.get("provider") or "", [])
    elif component_id == "knowledge_search_server":
        out += _EMBEDDING_PACKAGES.get(attrs.get("embed_provider") or "sentence_transformers", [])
        out += {**_STORE_PACKAGES, "faiss": ["faiss-cpu"]}.get(attrs.get("provider") or "chromadb", [])
        out += ["litellm"] if attrs.get("rerank_model") else []
    elif component_id == "postgres_resource":
        out += _POSTGRES_DRIVERS  # it hands its plain postgresql:// address to the steps that use it
    elif component_id == "knowledge_graph_search_server":
        out += _GRAPH_PACKAGES.get(attrs.get("provider") or "networkx", [])
    elif (component_id.endswith("_agent") and attrs.get("mcp_servers")) or component_id.endswith("_mcp_server") or component_id in (
            "mcp_server_resource", "docker_mcp_gateway", "mcp_toolbox_server"):
        out += ["mcp>=1.30,<3"]
    return list(dict.fromkeys(out))


def used_component_ids(project_dir: Path) -> set[str]:
    """Community component ids used by this project's defs.yaml files (resolved through the package's registry)."""
    return {cid for cid, _ in used_components(project_dir)}


def used_components(project_dir: Path) -> list[tuple[str, dict]]:
    """(component id, attributes) for each of the project's defs.yaml files that uses a community component."""
    import yaml

    reg = load_registry(project_dir)
    if not reg:
        return []
    used: list[tuple[str, dict]] = []
    for f in project_dir.glob("src/*/defs/**/defs.yaml"):
        if ".local_defs_state" in f.parts:
            continue
        try:
            doc = yaml.safe_load(f.read_text(encoding="utf-8")) or {}
            t = doc.get("type")
        except Exception:
            continue
        if isinstance(t, str) and t.startswith(PREFIX):
            path = reg.get(t[len(PREFIX):])
            if path and len(path.split("/")) >= 2:
                used.append((path.split("/")[-2], doc.get("attributes") or {}))
    return used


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
    from . import library_forms
    library_forms.stop(project_dir)
    try:
        r = subprocess.run([find_uv_binary("uv"), "add", *requirements], cwd=str(project_dir),
                           env=project_subprocess_env(project_dir), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    except Exception as e:
        return False, str(e)[:300]
    if r.returncode != 0:
        return False, " | ".join((r.stderr or r.stdout or "").strip().splitlines()[-4:])[:500]
    library_forms.start_for(project_dir)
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
    # uv remembers PyPI's list of versions for a while; a release from minutes ago would be missed without the refresh.
    ok, msg = install_requirements(
        project_dir, [*(requirement or ["dagster-community-components", "--upgrade-package", "dagster-community-components"]),
                      "--refresh-package", "dagster-community-components"]
    )
    _cache.clear()
    return ok, msg


def ensure_package_provides(project_dir: Path, component_id: str, *, install_mode: str = "as_package",
                            allow_pinned_upgrade: bool = False, latest: str | None = None,
                            at_least: str | None = None) -> dict:
    """Package-mode installs only write a `type: dagster_community_components.<X>Component` reference; the class itself
    comes from the project's dagster-community-components. The palette's catalog is newer than that version, so a
    freshly offered component can be missing from it (Anthropic usage ingestion vs a project on 0.10.120): the schema
    lookup then 404s and the config form spins forever.

    If the project's package lacks the component: upgrade just that package -- unless the user deliberately pinned it
    (a version specifier in pyproject, or the vendored_pinned install mode), in which case report `blocked` with a
    message instead, and upgrade only when the caller says the user agreed (`allow_pinned_upgrade`). A pin is then moved
    the way "Upgrade library" moves it (`library_versions.upgrade_requirement`: `==` stays pinned, to `latest`), since a
    bare `uv add` can't get past it; `latest` is the newest release, which the async caller looks up. Never raises.
    `at_least` is the version whose settings are used, for a component that older versions have with fewer of them.
    Returns {"upgraded": bool, "blocked": message | None, "failed": reason | None}."""
    from .library_versions import installed_version, is_newer, upgrade_requirement

    def lacking() -> bool:
        return package_provides(project_dir, component_id) is False or bool(at_least and is_newer(at_least, installed_version(project_dir)))

    out = {"upgraded": False, "blocked": None, "failed": None}
    if not lacking():
        return out
    if at_least and latest and is_newer(at_least, latest):
        out["failed"] = f"it needs version {at_least}, and the newest one is {latest}"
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
        requirement = upgrade_requirement(pin, latest)
    ok, msg = upgrade_package(project_dir, requirement)
    if not ok:
        out["failed"] = msg
    elif lacking():
        out["failed"] = f"the latest dagster-community-components still lacks {component_id if not at_least else at_least}"
    else:
        out["upgraded"] = True
    return out


def ensure_dependencies(project_dir: Path, component_ids: set[str] | list[str],
                        configs: list[tuple[str, dict]] | None = None) -> dict:
    """Install whatever the given components need that the project's venv lacks. Never raises.
    `configs` are (component id, attributes) pairs, for the packages only some options need.
    Returns {"checked": [...ids], "installed": [...requirements], "failed": "reason" | None}."""
    from .warehouse_recipe_service import read_env_file
    wanted: list[str] = []
    needed_by: dict[str, list[str]] = {}
    for cid in sorted(component_ids):
        by_default = _ONLY_BY_DEFAULT.get(cid, set())
        for line in requirements_for_component(project_dir, cid):
            needed_by.setdefault(line, []).append(cid)
            if line not in wanted and line not in by_default:
                wanted.append(line)
    env = read_env_file(project_dir) if configs else {}
    for cid, attributes in configs or []:
        wanted += [line for line in [*requirements_for_config(cid, attributes), *database_drivers(attributes, env)] if line not in wanted]
    missing = missing_requirements(project_dir, wanted)
    if not missing:
        return {"checked": sorted(component_ids), "installed": [], "failed": None}
    ok, msg = install_requirements(project_dir, missing)
    if ok:
        return {"checked": sorted(component_ids), "installed": missing, "failed": None}
    # uv installs all or nothing: one package that can't be had must not keep the others out.
    gone = [line for line in missing if re.search(rf"\b{re.escape(_package_name(line))}\S*\s+was yanked", msg)]
    rest = [line for line in missing if line not in gone]
    installed, reasons = [], [_withdrawn(line, needed_by.get(line, [])) for line in gone]
    if gone and rest:
        ok, msg = install_requirements(project_dir, rest)
        installed = rest if ok else []
    if not installed and rest:
        reasons.append(msg)
    return {"checked": sorted(component_ids), "installed": installed, "failed": " ".join(reasons)}


def _package_name(requirement: str) -> str:
    return re.split(r"[\s\[<>=!~;]", requirement.strip(), maxsplit=1)[0]


def _withdrawn(requirement: str, component_ids: list[str]) -> str:
    """Its makers took the package back, so nothing can install it."""
    who = " and ".join(f'"{c.replace("_", " ")}"' for c in component_ids) or "a step here"
    return f'The makers of "{_package_name(requirement)}" have withdrawn it, so {who} can\'t run yet. The rest of the project works.'
