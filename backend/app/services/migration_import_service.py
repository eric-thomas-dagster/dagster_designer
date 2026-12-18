"""Import from another orchestration or ETL tool (File > Import from...), by running the matching migration skill in the person's
own Claude Code.

The migrating-*-to-dagster skills live next to the dagster-community-components skill in the CLI repo
(github.com/eric-thomas-dagster/dagster-community-components-cli, skills/<name>) and install the same way, into ~/.claude/skills.
Each one carries a deterministic converter (a `<tool>-to-dagster` CLI, or for Airflow a set of scripts) plus the judgment calls
around it; Claude Code runs the default "convert" route into a scratch folder, checks the result the way the skill says, and
writes a short summary. Designer then imports the folder as a project (or, for an existing project, Claude Code merges the
converted definitions into it) and opens it in the graph.

Everything here that decides WHAT runs (the source table, the prompt, the CLI arguments) is pure, so it is unit-tested.
"""
from __future__ import annotations

import re
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from ..core.config import settings

Target = Literal["new", "existing"]

# A migration does real work (installs the converter, converts, runs the gates), so it gets more room than an AI fix.
MAX_BUDGET_USD = "10.00"
RUN_TIMEOUT_SECONDS = 45 * 60
# The biggest skill folder (Airflow) has about 570 files; leave headroom for growth.
SKILL_MAX_FILES = 3000


@dataclass(frozen=True)
class Source:
    id: str
    label: str
    skill: str
    # What the person points Designer at: a folder, a file, or either.
    input_kind: Literal["folder", "file", "either"]
    # File extensions the picker offers when a file is allowed (no dots).
    extensions: tuple[str, ...]
    # One line on what to export from the tool, shown in the dialog.
    expects: str
    # The skill's default convert route. Placeholders: {skill_dir} {input} {out} {pkg}.
    commands: tuple[str, ...]
    # The converter's own executable, allowed in Bash alongside uv/python/dg. None when the skill runs plain scripts.
    cli: str | None = None
    notes: str = ""
    aliases: tuple[str, ...] = field(default_factory=tuple)


_ADF_CMDS = (
    "uv sync --project {skill_dir} --extra dev",
    "uv run --project {skill_dir} adf-to-dagster inventory {input} --out {out}/../migration_manifest.json",
    "uv run --project {skill_dir} adf-to-dagster convert {input} --out-dir {out} --pkg {pkg}",
)

SOURCES: dict[str, Source] = {s.id: s for s in (
    Source(
        id="airflow", label="Apache Airflow", skill="migrating-airflow-to-dagster", input_kind="folder", extensions=(),
        expects="The DAGs folder (the repo's dags/ directory, or the files from MWAA, Cloud Composer or Astronomer). Airflow 2.2+ and 3.x.",
        commands=(
            "uv run --with pyyaml --with jinja2 --with croniter python {skill_dir}/scripts/inventory.py {input} --out {out}/../manifest.json",
            "uv run --with pyyaml --with jinja2 --with croniter python {skill_dir}/scripts/static_ir.py {input} --out {out}/../ir.json",
            "uv run --with pyyaml --with jinja2 --with croniter python {skill_dir}/scripts/convert_ir.py {out}/../ir.json --scaffold --out-dir {out}/src/{pkg}/defs --report {out}/../report.json",
        ),
        notes="DAG files are read statically; never run the opt-in airflow_ir.py --execute path here.",
        aliases=("mwaa", "composer", "astronomer"),
    ),
    Source(
        id="adf", label="Azure Data Factory", skill="migrating-adf-to-dagster", input_kind="either", extensions=("json",),
        expects="The factory's git-integration folder (pipeline/, trigger/, dataset/, linkedService/) or its ARMTemplateForFactory.json export.",
        commands=_ADF_CMDS, cli="adf-to-dagster",
    ),
    Source(
        id="synapse", label="Azure Synapse pipelines", skill="migrating-adf-to-dagster", input_kind="either", extensions=("json",),
        expects="The Synapse workspace git repo (pipeline/, notebook/, sqlscript/, ...) or its TemplateForWorkspace.json.",
        commands=_ADF_CMDS, cli="adf-to-dagster",
    ),
    Source(
        id="fabric", label="Microsoft Fabric Data Factory", skill="migrating-adf-to-dagster", input_kind="folder", extensions=(),
        expects="The Fabric workspace's git-integration folder (<name>.DataPipeline/pipeline-content.json items).",
        commands=_ADF_CMDS, cli="adf-to-dagster",
    ),
    Source(
        id="ssis", label="SQL Server Integration Services (SSIS)", skill="migrating-ssis-to-dagster", input_kind="either",
        extensions=("ispac", "dtproj", "dtsx"),
        expects="The SSDT project folder (.dtsx, .conmgr, Project.params, .dtproj), a deployed .ispac, or a single .dtsx.",
        commands=(
            "uv sync --project {skill_dir} --extra dev",
            "uv run --project {skill_dir} ssis-to-dagster inventory {input}",
            "uv run --project {skill_dir} ssis-to-dagster convert {input} --out-dir {out} --pkg {pkg}",
        ),
        cli="ssis-to-dagster",
    ),
    Source(
        id="controlm", label="BMC Control-M", skill="migrating-controlm-to-dagster", input_kind="either", extensions=("json", "xml"),
        expects="Automation API job definitions (JSON) or the XML DEFTABLE export; a folder of them (with the DEFCAL calendars) is best.",
        commands=(
            "uv sync --project {skill_dir} --extra dev",
            "uv run --project {skill_dir} controlm-to-dagster extract <every export file>",
            "uv run --project {skill_dir} controlm-to-dagster convert <every export file> -o {out}",
        ),
        cli="controlm-to-dagster",
        notes="Pass every file of the export in one call so cross-folder conditions and calendars resolve. Ask nothing about the "
              "timezone: use the one in the extra instructions if given, otherwise the converter's default, and say so in the summary.",
    ),
    Source(
        id="runmyjobs", label="Redwood RunMyJobs", skill="migrating-runmyjobs-to-dagster", input_kind="either", extensions=("car", "yaml", "yml"),
        expects="A CAR export (a .car file or its unzipped folder), or a model.yaml already extracted from one.",
        commands=(
            "uv sync --project {skill_dir} --extra dev",
            "uv run --project {skill_dir} runmyjobs-to-dagster extract {input} --out {out}/../model.yaml   (skip when the input is already model.yaml)",
            "uv run --project {skill_dir} runmyjobs-to-dagster convert {out}/../model.yaml --out-dir {out} --pkg {pkg} --output components",
        ),
        cli="runmyjobs-to-dagster", aliases=("redwood",),
    ),
    Source(
        id="alteryx", label="Alteryx Designer", skill="migrating-alteryx-to-dagster", input_kind="either", extensions=("yxmd", "yxmc", "yxwz"),
        expects="A folder of workflows (.yxmd) with their macros (.yxmc), or a single workflow file.",
        commands=(
            "uv sync --project {skill_dir} --extra dev --extra registry",
            "uv run --project {skill_dir} alteryx-to-dagster inventory {input} --out {out}/../tool-frequency.md",
            "uv run --project {skill_dir} alteryx-to-dagster convert {input} --out {out} --pkg {pkg}",
        ),
        cli="alteryx-to-dagster",
    ),
    Source(
        id="snaplogic", label="SnapLogic", skill="migrating-snaplogic-to-dagster", input_kind="either", extensions=("slp",),
        expects="Pipeline exports (.slp files), a folder of them, plus the task list if you have it.",
        commands=(
            "uv sync --project {skill_dir} --extra dev --extra registry",
            "uv run --project {skill_dir} snaplogic-to-dagster inventory {input} --out {out}/../snap-frequency.md",
            "uv run --project {skill_dir} snaplogic-to-dagster convert {input} --out {out} --pkg {pkg}",
        ),
        cli="snaplogic-to-dagster",
    ),
    Source(
        id="streamsets", label="StreamSets", skill="migrating-streamsets-to-dagster", input_kind="either", extensions=("json", "zip"),
        expects="Data Collector or Control Hub pipeline JSON: one file, a folder, or Control Hub's .zip export archive.",
        commands=(
            "uv sync --project {skill_dir} --extra dev",
            "uv run --project {skill_dir} streamsets-to-dagster inventory {input} --out {out}/../migration_manifest.json",
            "uv run --project {skill_dir} streamsets-to-dagster convert {input} --out-dir {out} --pkg {pkg}",
        ),
        cli="streamsets-to-dagster",
    ),
    Source(
        id="dbt_cloud", label="dbt Cloud (from an export)", skill="migrating-dbt-cloud-to-dagster", input_kind="folder", extensions=(),
        expects="The folder `dbt-cloud-to-dagster fetch` writes (or the same API JSON laid out by hand). Name each dbt project's "
                "checkout in the extra instructions, e.g. 101=C:/code/analytics-dbt. To pull straight from the API, use Import from dbt Cloud instead.",
        commands=(
            "uv sync --project {skill_dir} --extra dev",
            "uv run --project {skill_dir} dbt-cloud-to-dagster inventory {input} --dbt-project <ID>=<repo path>",
            "uv run --project {skill_dir} dbt-cloud-to-dagster convert {input} --out-dir {out} --dbt-project <ID>=<repo path>",
        ),
        cli="dbt-cloud-to-dagster",
        notes="Never fetch from the dbt Cloud API here and never ask for a token: work only from the export folder given.",
    ),
)}


def get_source(source_id: str) -> Source:
    try:
        return SOURCES[source_id]
    except KeyError:
        raise ValueError(f"Unknown source tool: {source_id!r}. Choose one of: {', '.join(SOURCES)}.") from None


def package_name(project_name: str) -> str:
    """The Python package name for a new project: lower snake case, starting with a letter."""
    pkg = re.sub(r"[^a-z0-9]+", "_", project_name.strip().lower()).strip("_")
    if not pkg:
        pkg = "migrated"
    if pkg[0].isdigit():
        pkg = f"project_{pkg}"
    return pkg


def check_input(source: Source, input_path: str) -> Path:
    """The export path as a resolved Path, or ValueError saying what is wrong with it for this tool."""
    if not input_path or not input_path.strip():
        raise ValueError("Choose the export file or folder to import.")
    p = Path(input_path.strip()).expanduser()
    if not p.exists():
        raise ValueError(f"Nothing exists at {p}.")
    if p.is_dir():
        if source.input_kind == "file":
            raise ValueError(f"{source.label} needs a file, not a folder.")
    else:
        if source.input_kind == "folder":
            raise ValueError(f"{source.label} needs a folder: {source.expects}")
        if source.extensions and p.suffix.lower().lstrip(".") not in source.extensions:
            exts = ", ".join(f".{e}" for e in source.extensions)
            raise ValueError(f"{source.label} reads {exts} files, or a folder. {p.name} isn't one of those.")
    return p.resolve()


def work_root() -> Path:
    return (settings.data_dir / "migration_imports").resolve()


def new_work_dir() -> Path:
    d = work_root() / uuid.uuid4().hex[:12]
    d.mkdir(parents=True, exist_ok=True)
    return d


_STAGE_MAX_BYTES = 500 * 1024 * 1024
_STAGE_SKIP = {".git", "__pycache__", ".venv", "venv", "node_modules"}


def stage_input(src: Path, work_dir: Path) -> Path:
    """Copy the export into the scratch folder and return the copy. Claude Code then works only on the copy, so the person's
    original export can't be changed whatever happens during the run."""
    import shutil

    dest_root = work_dir / "export"
    dest_root.mkdir(parents=True, exist_ok=True)
    dest = dest_root / src.name
    if src.is_file():
        shutil.copy2(src, dest)
        return dest
    total = 0
    for f in src.rglob("*"):
        if f.is_file() and not (_STAGE_SKIP & set(f.relative_to(src).parts)):
            total += f.stat().st_size
            if total > _STAGE_MAX_BYTES:
                raise ValueError("That folder is over 500 MB. Point Designer at just the export (the DAGs, pipelines or packages).")
    shutil.copytree(src, dest, ignore=shutil.ignore_patterns(*_STAGE_SKIP))
    return dest


def skill_command(source: Source) -> str:
    return f"/{source.skill}"


def render_commands(source: Source, *, skill_dir: Path, input_path: Path, out: Path, pkg: str) -> list[str]:
    return [
        c.format(skill_dir=skill_dir.as_posix(), input=input_path.as_posix(), out=out.as_posix(), pkg=pkg)
        for c in source.commands
    ]


def build_prompt(
    source: Source, *, target: Target, input_path: Path, out: Path, pkg: str, skill_dir: Path,
    project_dir: Path | None = None, extra: str = "",
) -> str:
    """The message for `claude -p`. Starts with the skill's slash command so Claude Code loads it."""
    cmds = "\n".join(f"    {c}" for c in render_commands(source, skill_dir=skill_dir, input_path=input_path, out=out, pkg=pkg))
    lines = [
        f"{skill_command(source)} Migrate this {source.label} export to Dagster, unattended: nobody can answer questions during "
        "this run, so make the reasonable default choice wherever the skill would ask, and record it for the summary.",
        "",
        f"Export to read (a copy of the person's export; don't change it): {input_path.as_posix()}",
        f"Write the converted Dagster project to: {out.as_posix()} (Python package `{pkg}`)",
        f"The skill is installed at {skill_dir.as_posix()}; run its tools from there with `uv run --project`, not from the export.",
        "",
        "Take the skill's default route: install its tools, run the inventory, then the deterministic converter. The usual commands "
        "are below; adjust flags only where the skill says to:",
        cmds,
        "",
        "Then run the skill's static validation (for example `dg check defs` in the generated project) and fix only what the skill "
        "itself says to fix. Do not do a rewrite route, do not run anything against real systems, and never read, ask for or write "
        "real credentials or `.env` files: connection details stay as environment variable names.",
    ]
    if source.notes:
        lines += ["", source.notes]
    if target == "existing" and project_dir is not None:
        lines += [
            "",
            f"Then bring the converted definitions into the existing Dagster project at {project_dir.as_posix()}: copy the "
            f"generated package's defs folders into that project's own defs folder (under src/<its package>/defs), rename the "
            "package in imports and YAML where needed, add the dependencies the converted project's pyproject.toml lists to the "
            "existing pyproject.toml, and leave everything else in that project unchanged. Run `dg check defs` there.",
        ]
    if extra.strip():
        lines += ["", "Extra instructions from the person:", extra.strip()]
    lines += [
        "",
        "Finish with a short plain-text summary: what was converted, what was stubbed or deferred and why, the environment "
        "variable names the project needs, and the defaults you chose. Point to MIGRATION.md if the converter wrote one.",
    ]
    return "\n".join(lines)


_SECRET_DENY = ["Read(**/.env*)", "Edit(**/.env*)", "Write(**/.env*)", "NotebookEdit(**/.env*)"]


def allowed_tools(source: Source) -> list[str]:
    tools = [
        "Read", "Glob", "Grep", "Skill",
        "Bash(uv:*)", "Bash(uvx:*)", "Bash(python:*)", "Bash(python3:*)", "Bash(dg:*)", "Bash(dagster-component:*)",
        "Bash(ls:*)", "Bash(mkdir:*)", "Bash(cp:*)",
    ]
    if source.cli:
        tools.append(f"Bash({source.cli}:*)")
    return tools


def build_cli_args(source: Source, prompt: str, *, add_dirs: list[Path]) -> list[str]:
    """Everything after the `claude` binary. Edits are accepted only inside the working folder and the added folders (the
    scratch folder, the skill and, for an existing project, that project); the export itself is added only to be read."""
    args = [
        "-p", prompt,
        "--output-format", "stream-json", "--verbose",
        "--no-session-persistence",
        "--max-budget-usd", MAX_BUDGET_USD,
        "--setting-sources", "user",
        "--permission-mode", "acceptEdits",
    ]
    for d in add_dirs:
        args += ["--add-dir", str(d)]
    args += ["--allowedTools", *allowed_tools(source), "--disallowedTools", *_SECRET_DENY]
    return args


def find_project_root(out: Path) -> Path | None:
    """The generated project: `out` itself, or the one folder under it holding a pyproject.toml (some converters nest it)."""
    if (out / "pyproject.toml").is_file():
        return out
    if out.is_dir():
        hits = [p.parent for p in out.glob("*/pyproject.toml")]
        if len(hits) == 1:
            return hits[0]
    return None
