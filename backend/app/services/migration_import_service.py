"""Import from another orchestration or ETL tool (File > Import from...), by running the matching migration skill in the person's
own Claude Code, or with Codex, Vibe or OpenCode when that is their choice (stream_with_tools).

The migrating-*-to-dagster-slim skills are instructions only: Claude Code reads the export, writes down what each job does, rewrites
it as Dagster code and checks that. They live in the CLI repo (github.com/eric-thomas-dagster/dagster-community-components-cli,
plugins/<name>/skills/<name>). Each import gets a fresh copy in its own scratch folder, so the person's own Claude Code setup stays as
it is. Designer then imports the result as a project (or, for an existing project, Claude Code adds the definitions to it).

Everything here that decides WHAT runs (the source table, the prompt, the CLI arguments) is pure, so it is unit-tested.
"""
from __future__ import annotations

import asyncio
import os
import re
import subprocess
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import AsyncIterator, Literal

from ..core.config import settings
from ..core.uv_binary import find_uv_binary
from .claude_code_planner import planner_env

Target = Literal["new", "existing"]

# A migration does real work (reads everything, rewrites it, runs the checks), so it gets more room than an AI fix.
MAX_BUDGET_USD = "10.00"
RUN_TIMEOUT_SECONDS = 45 * 60
# A slim skill has about ten files.
SKILL_MAX_FILES = 100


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
    notes: str = ""
    aliases: tuple[str, ...] = field(default_factory=tuple)


SOURCES: dict[str, Source] = {s.id: s for s in (
    Source(
        id="airflow", label="Apache Airflow", skill="migrating-airflow-to-dagster-slim", input_kind="folder", extensions=(),
        expects="The DAGs folder (the repo's dags/ directory, or the files from MWAA, Cloud Composer or Astronomer). Airflow 2.2+ and 3.x.",
        notes="Read the DAG files as text; never import or run them.",
        aliases=("mwaa", "composer", "astronomer"),
    ),
    Source(
        id="adf", label="Azure Data Factory", skill="migrating-adf-to-dagster-slim", input_kind="either", extensions=("json",),
        expects="The factory's git-integration folder (pipeline/, trigger/, dataset/, linkedService/) or its ARMTemplateForFactory.json export.",
    ),
    Source(
        id="synapse", label="Azure Synapse pipelines", skill="migrating-adf-to-dagster-slim", input_kind="either", extensions=("json",),
        expects="The Synapse workspace git repo (pipeline/, notebook/, sqlscript/, ...) or its TemplateForWorkspace.json.",
    ),
    Source(
        id="fabric", label="Microsoft Fabric Data Factory", skill="migrating-adf-to-dagster-slim", input_kind="folder", extensions=(),
        expects="The Fabric workspace's git-integration folder (<name>.DataPipeline/pipeline-content.json items).",
    ),
    Source(
        id="ssis", label="SQL Server Integration Services (SSIS)", skill="migrating-ssis-to-dagster-slim", input_kind="either",
        extensions=("ispac", "dtproj", "dtsx"),
        expects="The SSDT project folder (.dtsx, .conmgr, Project.params, .dtproj), a deployed .ispac, or a single .dtsx.",
    ),
    Source(
        id="controlm", label="BMC Control-M", skill="migrating-controlm-to-dagster-slim", input_kind="either", extensions=("json", "xml"),
        expects="Automation API job definitions (JSON) or the XML DEFTABLE export; a folder of them (with the DEFCAL calendars) is best.",
        notes="Read every file of the export before you start, so conditions across folders and calendars resolve. Don't ask about the "
              "timezone: use the one in the extra instructions if given, otherwise UTC, and say so in the summary.",
    ),
    Source(
        id="runmyjobs", label="Redwood RunMyJobs", skill="migrating-runmyjobs-to-dagster-slim", input_kind="either", extensions=("car", "yaml", "yml"),
        expects="A CAR export (a .car file or its unzipped folder), or a model.yaml extracted from one earlier.",
        aliases=("redwood",),
    ),
    Source(
        id="alteryx", label="Alteryx Designer", skill="migrating-alteryx-to-dagster-slim", input_kind="either", extensions=("yxmd", "yxmc", "yxwz"),
        expects="A folder of workflows (.yxmd) with their macros (.yxmc), or a single workflow file.",
    ),
    Source(
        id="snaplogic", label="SnapLogic", skill="migrating-snaplogic-to-dagster-slim", input_kind="either", extensions=("slp",),
        expects="Pipeline exports (.slp files), a folder of them, plus the task list if you have it.",
    ),
    Source(
        id="streamsets", label="StreamSets", skill="migrating-streamsets-to-dagster-slim", input_kind="either", extensions=("json", "zip"),
        expects="Data Collector or Control Hub pipeline JSON: one file, a folder, or Control Hub's .zip export archive.",
    ),
    Source(
        id="dbt_cloud", label="dbt Cloud (from an export)", skill="migrating-dbt-cloud-to-dagster-slim", input_kind="folder", extensions=(),
        expects="A folder with the dbt Cloud Admin API's answers as JSON (account, projects, environments, connections, jobs). Name each dbt project's "
                "checkout in the extra instructions, e.g. 101=C:/code/analytics-dbt. To pull straight from the API, use Import from dbt Cloud instead.",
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
# Claude Code would follow instructions it finds in an export, so those stay behind.
_STAGE_SKIP = {".git", "__pycache__", ".venv", "venv", "node_modules", ".claude", "CLAUDE.md", "CLAUDE.local.md", ".mcp.json"}


def stage_input(src: Path, work_dir: Path) -> Path:
    """Copy the export into the scratch folder and return the copy. Claude Code then works only on the copy, so the person's
    original export can't be changed whatever happens during the run."""
    import shutil

    dest_root = work_dir / "_export"  # no package is named that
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


# A test that waits for something stops the import for minutes. This makes it say so.
_TEST_LIMIT = "\n[tool.pytest.ini_options]\n# Seconds one test may take before it is stopped and shows where it was waiting.\ntimeout = 60\n"


# The most common wait: a step's real retry pause, often 5 minutes.
_CONFTEST = '''import pytest


@pytest.fixture(autouse=True)
def retries_do_not_wait(monkeypatch):
    """In tests a step that failed is tried again at once, instead of after the pause in its retry policy."""
    try:
        from dagster._core.execution.plan.active import ActiveExecution

        retry = ActiveExecution.mark_up_for_retry
    except (ImportError, AttributeError):  # another Dagster version: retries then take their real time
        return
    monkeypatch.setattr(ActiveExecution, "mark_up_for_retry", lambda self, step_key, at_time=None: retry(self, step_key))
'''


def run_env(env: dict[str, str]) -> dict[str, str]:
    """For the import only: `uv run` recompiles every package each time when bytecode is asked for, and a command sent to
    the background is one Claude Code then sits waiting for."""
    return {**env, "UV_COMPILE_BYTECODE": "0", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1", "BASH_DEFAULT_TIMEOUT_MS": "300000"}


def prepare_project(out: Path, env: dict[str, str]) -> dict[Path, int] | None:
    """The empty project with its test tools installed, so Claude Code starts on the rewrite. Returns its files, for
    `was_written`, or None when it couldn't be made: Claude Code then makes the project itself."""
    import shutil

    env = {k: v for k, v in run_env(env).items() if k != "VIRTUAL_ENV"}
    try:
        for cmd, cwd in (
            ([find_uv_binary("uvx"), "create-dagster", "project", "--no-uv-sync", str(out)], out.parent),
            ([find_uv_binary("uv"), "add", "--dev", "pytest", "pytest-timeout"], out),
        ):
            subprocess.run(cmd, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=600, check=True,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        with open(out / "pyproject.toml", "a", encoding="utf-8") as f:
            f.write(_TEST_LIMIT)
        (out / "tests").mkdir(exist_ok=True)
        (out / "tests" / "conftest.py").write_text(_CONFTEST, encoding="utf-8")
        return _source_files(out)
    except (OSError, subprocess.SubprocessError) as e:
        print(f"[Import] Couldn't make the project ahead of time ({e}); Claude Code will", flush=True)
        shutil.rmtree(out, ignore_errors=True)
        return None


def _source_files(out: Path) -> dict[Path, int]:
    return {f: f.stat().st_mtime_ns for f in (out / "src").rglob("*") if f.is_file() and "__pycache__" not in f.parts}


def was_written(out: Path, before: dict[Path, int] | None) -> bool:
    """Whether Claude Code put anything in the project that was made for it."""
    return before is None or _source_files(out) != before


def skill_command(source: Source) -> str:
    return f"/{source.skill}"


def build_prompt(
    source: Source, *, target: Target, input_path: Path, out: Path, pkg: str,
    project_dir: Path | None = None, extra: str = "", prepared: bool = False, with_tools: bool = False,
) -> str:
    """The message for `claude -p`. Starts with the skill's slash command so Claude Code loads it. `with_tools`: for Codex, Vibe or OpenCode, which
    get the skill in their instructions and work through Designer's tools (program_worker)."""
    make = (
        "The project is already there, empty, with its environment, pytest and pytest-timeout installed: don't create it again or look through it. It holds pyproject.toml, README.md, "
        f"src/{pkg}/definitions.py (which loads everything under src/{pkg}/defs) and tests/conftest.py, where retries are made not to wait"
        if prepared else f"Create the project with `uvx create-dagster project --uv-sync {out.as_posix()}`"
    )
    lines = [
        f"{skill_command(source)} Migrate this {source.label} export to Dagster, unattended: nobody can answer questions during "
        "this run, so make the reasonable default choice wherever the skill would ask, and record it for the summary.",
        "",
        f"Export to read (a copy of the person's export; don't change it): {input_path.as_posix()}",
        f"Write the converted Dagster project to: {out.as_posix()} (Python package `{pkg}`)",
        "",
        f"Go through the skill's whole workflow without stopping for a go-ahead: inventory, spec, rewrite, checks. {make}, "
        "use components where the skill says to (the "
        "`dagster-component` command works here), and finish with `dg check defs` and the tests passing. If the dagster-expert "
        "skill isn't installed, look names up with `dg --help` and in the installed source.",
        f"Commands that work here: uv, uvx, python, dg, dagster-component, pytest, ls, mkdir and cp for single files. Run one at a time "
        f"and leave out `cd`: `uv run --project {out.as_posix()} --directory {out.as_posix()} dg check defs`. Other commands are refused, and "
        "nobody is there to allow them: write files with the Write tool instead.",
        f"Tests: `uv run --project {out.as_posix()} --directory {out.as_posix()} pytest -q`."
        + ("" if prepared else " They run without the retry policy: its pauses are real, and a failing step would hold the test up for minutes."),
        "The component library isn't installed. Look for a component only where the job talks to an outside service or runs dbt, SQL or a "
        "notebook. Plain Python becomes `@dg.asset` functions straight away.",
        "Names that work in this Dagster, so you needn't look them up: `defs.resolve_job_def(name)`, `defs.resolve_schedule_def(name)`, "
        "`defs.resolve_sensor_def(name)`, `defs.resolve_all_asset_keys()`; on the result of `dg.materialize(...)`: `success`, "
        "`asset_value(key)`, `get_asset_materialization_events()`, `get_asset_check_evaluations()`, `get_failed_step_keys()`, "
        "`get_step_skipped_events()`. In a new project `definitions.py` has a function `defs`: tests call it, `defs()`.",
        "Signatures: `dg.RetryPolicy(max_retries=, delay=, backoff=dg.Backoff.EXPONENTIAL)`, `dg.DailyPartitionsDefinition(start_date=, "
        "end_date=, timezone=, end_offset=)`, `dg.ScheduleDefinition(name=, job=, cron_schedule=, execution_timezone=)`, "
        "`dg.build_schedule_from_partitioned_job(job, name=, hour_of_day=, minute_of_hour=)`, `dg.define_asset_job(name, selection=, "
        "partitions_def=)`, `dg.materialize(assets, partition_key=, resources=, raise_on_error=)`.",
        "Put independent lookups and new files in one message, so they run together.",
        "If there is more than fits in this run, do the jobs others depend on first and list the rest as deferred, so what is there works.",
        "Leave every schedule and sensor stopped. Don't run anything against real systems, and never read, ask for or write real "
        "credentials or `.env` files (that includes `.env.example`): name the environment variables in README.md instead.",
    ]
    if with_tools:
        # Their folders have short names, and the checks are tools. The rest of what Claude Code is told holds for them too.
        lines[0] = lines[0].replace(f"{skill_command(source)} Migrate", "Follow the skill in your instructions. Migrate")
        lines[2] = f"Export to read (a copy of the person's export; it can't be changed): _export/{input_path.name}"
        lines[3] = f"Write the converted Dagster project in: {pkg}/ (Python package `{pkg}`)"
        lines[5] = (f"Go through the skill's whole workflow without stopping for a go-ahead: inventory, spec, rewrite, checks. {make}. Finish with check_project and "
                    "run_tests passing. Where the skill names a command, use the tool that does the same, or leave the step out: you have no shell.")
        lines[6] = f"Add what the code imports to `dependencies` in {pkg}/pyproject.toml: check_project installs it."
        lines[7] = "The test tools are installed already."
    if source.notes:
        lines += ["", source.notes]
    if target == "existing" and project_dir is not None:
        lines += [
            "",
            f"Then bring the converted definitions into the existing Dagster project at {'project/' if with_tools else project_dir.as_posix()}: copy the "
            f"new package's defs folders into that project's own defs folder (under src/<its package>/defs), rename the "
            "package in imports and YAML where needed, add the dependencies the new project's pyproject.toml lists to the "
            "existing pyproject.toml, and leave everything else in that project unchanged. " + ("Then call check_project with `existing` true." if with_tools else "Run `dg check defs` there."),
        ]
    if extra.strip():
        lines += ["", "Extra instructions from the person:", extra.strip()]
    lines += [
        "",
        "Finish with a short plain-text summary: what was converted, what was stubbed or deferred and why, the environment "
        "variable names the project needs, what behaves differently, and the defaults you chose. Point to the migration log.",
    ]
    return "\n".join(lines)


_SECRET_DENY = ["Read(**/.env*)", "Edit(**/.env*)", "Write(**/.env*)", "NotebookEdit(**/.env*)"]


ALLOWED_TOOLS = [
    "Read", "Glob", "Grep", "Skill",
    "Bash(uv:*)", "Bash(uvx:*)", "Bash(python:*)", "Bash(python3:*)", "Bash(dg:*)", "Bash(dagster-component:*)", "Bash(pytest:*)",
    "Bash(ls:*)", "Bash(mkdir:*)", "Bash(cp:*)",
]


def build_cli_args(prompt: str, *, add_dirs: list[Path]) -> list[str]:
    """Everything after the `claude` binary. Edits are accepted only inside the working folder and the added folders (the
    scratch folder and, for an existing project, that project)."""
    args = [
        "-p", prompt,
        "--output-format", "stream-json", "--verbose",
        "--no-session-persistence",
        "--max-budget-usd", MAX_BUDGET_USD,
        "--effort", "medium",  # what it writes is loaded and tested, so more thinking mostly adds minutes
        "--setting-sources", "user,project",  # project: the scratch folder, where the skill is
        "--permission-mode", "acceptEdits",
    ]
    for d in add_dirs:
        args += ["--add-dir", str(d)]
    args += ["--allowedTools", *ALLOWED_TOOLS, "--disallowedTools", *_SECRET_DENY]
    return args


_CHECK_SECONDS = 600


async def _run(out: Path, *command: str) -> tuple[bool, str]:
    """A check in the new project: (passed, the end of what it said)."""
    env = {k: v for k, v in run_env(planner_env(dict(os.environ))).items() if k != "VIRTUAL_ENV"}
    proc = await asyncio.create_subprocess_exec(
        find_uv_binary("uv"), "run", "--project", str(out), "--directory", str(out), *command, cwd=str(out), env=env, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        said, _ = await asyncio.wait_for(proc.communicate(), _CHECK_SECONDS)
    except asyncio.TimeoutError:
        return False, f"It was stopped after {_CHECK_SECONDS // 60} minutes."
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    return proc.returncode == 0, said.decode("utf-8", "replace").strip()[-6000:]


async def stream_with_tools(program: str, source: Source, prompt: str, *, work: Path, out: Path, project_dir: Path | None, check_existing) -> AsyncIterator[str]:
    """The same work done by Codex, Vibe or OpenCode. The skill's own text is part of what they are told; its other files they can read."""
    from . import ai_fix_service, genie_service, program_worker

    skill = work / ".claude" / "skills" / source.skill
    folders = [program_worker.Folder(out.name, out, writable=True), program_worker.Folder("_export", work / "_export"), program_worker.Folder("skill", skill)]
    if project_dir:
        folders.append(program_worker.Folder("project", project_dir, writable=True, only=tuple(ai_fix_service.TRACKED_ROOTS)))

    async def check(args: dict) -> str:
        if project_dir and args.get("existing"):
            ok, said = await check_existing()
        else:
            ok, said = await _run(out, "dg", "check", "defs")
        return "OK: the project loads." if ok else f"The project doesn't load:\n{said}"

    async def test(_args: dict) -> str:
        ok, said = await _run(out, "pytest", "-q")
        return f"{'OK: the tests pass.' if ok else 'Not every test passes.'}\n{said}"

    try:
        components = (await genie_service.fetch_manifest())["components"]
    except Exception:  # offline: plain Python steps need none
        components = []
    async for line in program_worker.stream(
        program, prompt, folders, components=components, turns=80, timeout=RUN_TIMEOUT_SECONDS,
        system=f"THE SKILL (its other files are under skill/):\n\n{(skill / 'SKILL.md').read_text(encoding='utf-8')}",
        check=program_worker.Tool("Load the converted project (with `existing`: the existing one) and say whether that works, with the error if not.", check, "Checking the project",
                                  {"type": "object", "properties": {"existing": {"type": "boolean"}}}),
        more={"run_tests": program_worker.Tool("Run the converted project's tests.", test, "Running the tests")},
    ):
        yield line


def find_project_root(out: Path) -> Path | None:
    """The generated project: `out` itself, or the one folder under it holding a pyproject.toml (some converters nest it)."""
    if (out / "pyproject.toml").is_file():
        return out
    if out.is_dir():
        hits = [p.parent for p in out.glob("*/pyproject.toml")]
        if len(hits) == 1:
            return hits[0]
    return None
