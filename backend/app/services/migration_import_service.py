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
    # Packages the new project starts with, for a skill that writes each job as components whose steps Designer can open.
    components: tuple[str, ...] = ()
    # Which component a job becomes, and when Python is right. Goes with `components`.
    shape: str = ""
    # The variable that holds the folder of the job's own files. Files that come with the export are kept in the project.
    data_env: str = ""


_LIBRARY = ("dagster-community-components>=0.10.319", "pandas", "duckdb")
# The job and its schedule are components too, so an import that needs no code has none.
_JOBS = (
    " The job is an `asset_job` component named after the original, and each schedule a `cron_schedule` component with that `existing_job_name`, "
    "stopped. Write them in Python only for a setting those components lack. Give the job its assets with `asset_selection` if the component's "
    "schema has that field, else with `asset_keys`. Run tags such as `dagster/max_runtime` go in its `tags`. The header that accounts for every "
    "object stays a docstring in `__init__.py`."
)
# Alteryx: a workflow is rows going through tools.
_ONE_PIPELINE = (
    "So write each job as the skill's pipeline component. Python is for a tool no step covers, as a `call_python` step for that tool alone." + _JOBS
)
# Every connection is filled in once, and Designer lists it under Connections.
_CONNECTIONS = (
    " Each database, storage account or service the job connects to is a resource component with a folder of its own, and the components and "
    "steps that use it name its key. Its address and password come from environment variables."
)
# Azure and SSIS: a pipeline or package is a list of activities or tasks, and some of them are data flows.
_ACTIVITIES = (
    "So write each job as components. {whole}. A single copy, load or SQL statement with no such link is the component the skill names for it. "
    "Python is for what no component or step covers, as a `call_python` step for that {part} alone." + _JOBS + _CONNECTIONS
)
_ADF_SHAPE = _ACTIVITIES.format(part="activity", whole=(
    "A data flow is the skill's pipeline component, with a step for each transformation. A pipeline whose activities pass values, branch, "
    "loop or wait for each other is one pipeline component in pipeline mode, with a step for each activity"))
_SSIS_SHAPE = _ACTIVITIES.format(part="task", whole=(
    "A Data Flow Task is the skill's pipeline component, with a step for each transformation in it. Tasks that pass variables, branch or "
    "loop are steps of one pipeline component in pipeline mode"))
_SNAPLOGIC_SHAPE = (
    "So the skill's default, Python over documents, comes second here. When the documents are flat records (a CSV or Excel file, a table, a "
    "query result, JSON without nesting), write the SnapLogic pipeline as the pipeline component, with the steps in \"Flat records: the pipeline "
    "components\" of the skill's mapping page. Read CSV values as text, as SnapLogic does, and translate each expression to SQL with the same "
    "null and type rules; what can't be the same goes in the decision record. A snap no step covers is a `call_python` step for that snap "
    "alone. Only a pipeline whose documents are nested or mix types in a field is Python with the helper module, and the summary says which "
    "ones are." + _JOBS + _CONNECTIONS
)

# A DAG makes tables and files, or only runs tasks. Both have components Designer can draw and open.
_AIRFLOW_SHAPE = (
    "The person will look at the result as a picture and change it in forms, which only works for components. So where the skill allows a "
    "component or hand-written code, take the component, and leave its examples of hand-written `@dg.op`, `@dg.asset` and `graph_asset` for "
    "what no component can do. A task that makes a table or a file is a component of its own, named after what it makes: `sql_asset` for "
    "SQL, the copy or load component the skill names, `dynamic_fanout_asset` for a mapped task, `python_callable_asset` for a Python "
    "function, with the function unchanged in a module of the package. A DAG, or a part of one, that saves nothing is one `task_graph_job` "
    "component with a step for each task. When one of its steps does write a table or a file, name it in that step's `outlets` and set "
    "`outlets_as_assets: true` on the job if its schema has that field. "
    "Every component of a DAG that makes tables or files has the DAG's name as `group_name`. What runs it: "
    "without partitions, an `asset_job` component named after the DAG and a `cron_schedule` component with that `existing_job_name`; when the "
    "skill says to partition (a task uses the run's date or the data interval, `catchup`, `depends_on_past`), the same `partition_*` settings "
    "on each of its components and on one `cron_schedule` component, which has the `asset_keys` and the DAG's name as `job_name` and makes the job "
    "itself. A DAG that waits for another one has to wait here too: its tables depend on the other's. What starts it "
    "depends on what started it in Airflow. One started by the other DAG (a dataset or asset schedule, `TriggerDagRunOperator`) gets an "
    "`asset_to_job_trigger_sensor` component that starts its job when those tables are made. One with a schedule of its own and an "
    "`ExternalTaskSensor` keeps that schedule: a weekly report stays weekly when it waits for a nightly job. Its wait is a `wait_until_asset` component "
    "with `condition: callable`, named after the sensor task, with the sensor's poke interval and timeout and the other DAG's table in `deps`, and the "
    "tables after it have it in their `deps`. The function takes no arguments and says whether the other table was made since the run the "
    "sensor looked for had started, and a newer one counts too: `dg.DagsterInstance.get().get_latest_materialization_event(dg.AssetKey(...))` and its "
    "`timestamp`. Work that time out from both schedules and the sensor's `execution_delta`, and say in the summary which run it is. Never turn a wait into a later time. "
    "When the other DAG isn't in the export, its table is a declared `dg.AssetSpec` without a function, with the DAG and task in its `metadata` as "
    "`airflow_dag_id` and `airflow_task_id`, in a file of its own (`defs/outside_tables_<dag>.py`), so the map shows where the data comes from. Don't work around a fault you find in a library component: use it as it is and say so at "
    "the top of the summary. For each piece you write by hand anyway, the summary says what it is and which component came closest." + _CONNECTIONS
)

SOURCES: dict[str, Source] = {s.id: s for s in (
    Source(
        id="airflow", label="Apache Airflow", skill="migrating-airflow-to-dagster-slim", input_kind="folder", extensions=(),
        expects="The DAGs folder (the repo's dags/ directory, or the files from MWAA, Cloud Composer or Astronomer). Shared code next to it, such as plugins/ or include/, comes along. Airflow 2.2+ and 3.x.",
        notes="Read the DAG files as text; never import or run them.",
        components=_LIBRARY, shape=_AIRFLOW_SHAPE,
        aliases=("mwaa", "composer", "astronomer"),
    ),
    Source(
        id="adf", label="Azure Data Factory", skill="migrating-adf-to-dagster-slim", input_kind="either", extensions=("json",),
        expects="The factory's git-integration folder (pipeline/, trigger/, dataset/, linkedService/) or its ARMTemplateForFactory.json export.",
        components=_LIBRARY, shape=_ADF_SHAPE,
    ),
    Source(
        id="synapse", label="Azure Synapse pipelines", skill="migrating-adf-to-dagster-slim", input_kind="either", extensions=("json",),
        expects="The Synapse workspace git repo (pipeline/, notebook/, sqlscript/, ...) or its TemplateForWorkspace.json.",
        components=_LIBRARY, shape=_ADF_SHAPE,
    ),
    Source(
        id="fabric", label="Microsoft Fabric Data Factory", skill="migrating-adf-to-dagster-slim", input_kind="folder", extensions=(),
        expects="The Fabric workspace's git-integration folder (<name>.DataPipeline/pipeline-content.json items).",
        components=_LIBRARY, shape=_ADF_SHAPE,
    ),
    Source(
        id="ssis", label="SQL Server Integration Services (SSIS)", skill="migrating-ssis-to-dagster-slim", input_kind="either",
        extensions=("ispac", "dtproj", "dtsx"),
        expects="The SSDT project folder (.dtsx, .conmgr, Project.params, .dtproj), a deployed .ispac, or a single .dtsx.",
        components=_LIBRARY, shape=_SSIS_SHAPE,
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
        id="alteryx", label="Alteryx Designer", skill="migrating-alteryx-to-dagster-slim", input_kind="either", extensions=("yxmd", "yxmc", "yxwz", "yxzp"),
        expects="A workflow (.yxmd), a package (.yxzp, which also brings its macros and data files), or a folder of them with their macros (.yxmc).",
        notes="An input .yxdb file is read by a `dataframe_from_yxdb` component of its own, and an .xlsx "
              "or .xls file by `dataframe_from_excel`; the pipeline starts from it with `source: {kind: upstream, upstream_asset_key: ...}`. "
              "When a Text Input or a file holds the expected answer, put it in a test and say in the summary whether every value matched. "
              "If some don't, look for the mistake in your own conversion first (the order of text that holds digits, such as dates, is a "
              "common one), and start the summary with what still differs. "
              "Convert every branch that runs, also one that looks like a draft. If you leave any tool out, say so at the top of the summary. "
              "To look into a .yxdb: `from yxdb.yxdb_reader import YxdbReader`, `r = YxdbReader(path=...)`, `[f.name for f in r.list_fields()]`, "
              "then `while r.next(): r.read_index(i)`.",
        components=_LIBRARY, shape=_ONE_PIPELINE, data_env="ALTERYX_DATA_DIR",
    ),
    Source(
        id="snaplogic", label="SnapLogic", skill="migrating-snaplogic-to-dagster-slim", input_kind="either", extensions=("slp",),
        expects="Pipeline exports (.slp files), a folder of them, plus the task list if you have it.",
        components=_LIBRARY, shape=_SNAPLOGIC_SHAPE, data_env="SNAPLOGIC_FILE_ROOT",
    ),
    Source(
        id="streamsets", label="StreamSets", skill="migrating-streamsets-to-dagster-slim", input_kind="either", extensions=("json", "zip"),
        expects="Data Collector or Control Hub pipeline JSON: one file, a folder, or Control Hub's .zip export archive.",
    ),
    Source(
        id="dbt_cloud", label="dbt Cloud (from an export)", skill="migrating-dbt-cloud-to-dagster-slim", input_kind="folder", extensions=(),
        expects="A folder with the dbt Cloud Admin API's answers as JSON (account, projects, environments, connections, jobs). Name each dbt project's "
                "checkout in the extra instructions, e.g. 101=C:/code/analytics-dbt. To pull straight from the API, use Import from dbt Cloud instead.",
        notes="Never fetch from the dbt Cloud API here and never ask for a token: work only from the export folder given. "
              "Designer opens the finished project before anybody has filled in a password, and dbt refuses to start when a variable without a default "
              "is missing. So give every `env_var()` in profiles.yml and in the dbt project a harmless second argument (`env_var('DBT_PROD_USER', '')`), "
              "and make `dg check defs` pass with no variables set.",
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
        if src.suffix.lower() in _PACKAGES:
            return _unpack(src, dest_root / src.stem)
        shutil.copy2(src, dest)
        return dest
    total = 0
    for f in src.rglob("*"):
        if f.is_file() and not (_STAGE_SKIP & set(f.relative_to(src).parts)):
            total += f.stat().st_size
            if total > _STAGE_MAX_BYTES:
                raise ValueError("That folder is over 500 MB. Point Designer at just the export (the DAGs, pipelines or packages).")
    shutil.copytree(src, dest, ignore=shutil.ignore_patterns(*_STAGE_SKIP))
    for package in [f for f in dest.rglob("*") if f.is_file() and f.suffix.lower() in _PACKAGES]:
        folder = package.with_suffix("")
        while folder.exists():
            folder = folder.with_name(folder.name + "_package")
        _unpack(package, folder)
        package.unlink()
    return dest


_CHECKOUT = re.compile(r"(?<![\w=])(\d+)\s*=\s*(\"[^\"]+\"|[^,;\n]+)")
_DBT_SKIP = ("target", "logs", "dbt_packages", ".env*")


def keep_dbt_projects(extra: str, out: Path, pkg: str) -> str:
    """The dbt checkouts named in the extra instructions ("101=/code/analytics-dbt") copied into the new project, and the instructions
    naming those copies. The program that does the import can't read or copy from anywhere else, and typed the files over."""
    import shutil

    def copied(m: re.Match) -> str:
        src = Path(m.group(2).strip().strip('"')).expanduser()
        if not (src / "dbt_project.yml").is_file():
            return m.group(0)
        size = sum(f.stat().st_size for f in src.rglob("*") if f.is_file() and not ({*_STAGE_SKIP, *_DBT_SKIP} & set(f.relative_to(src).parts)))
        if size > _STAGE_MAX_BYTES:
            raise ValueError(f"The dbt project {src.name} is over 500 MB.")
        dest = out / "src" / pkg / "dbt_projects" / src.name
        shutil.copytree(src, dest, ignore=shutil.ignore_patterns(*_STAGE_SKIP, *_DBT_SKIP), dirs_exist_ok=True)
        return f"{m.group(1)}={dest.as_posix()} (a complete copy, already in its place in the new project: use it there and don't copy or retype it)"

    return _CHECKOUT.sub(copied, extra)


# An Alteryx package: a zip with a workflow, its macros and its data files. The program that does the import can't unzip.
_PACKAGES = {".yxzp"}


def _unpack(package: Path, folder: Path) -> Path:
    """The package's files in a new `folder`. Refused when a name in it would land outside that folder."""
    import shutil
    import zipfile

    unreadable = f"{package.name} can't be opened: it isn't a complete package. Export it from Alteryx again (Options > Export Workflow)."
    try:
        with zipfile.ZipFile(package) as z:
            if sum(i.file_size for i in z.infolist()) > _STAGE_MAX_BYTES:
                raise ValueError(f"{package.name} holds more than 500 MB. Take the big data files out of the package and try again.")
            folder.mkdir(parents=True)
            for item in z.infolist():
                parts = [p for p in item.filename.replace("\\", "/").split("/") if p not in ("", ".")]
                if item.filename.startswith(("/", "\\")) or ".." in parts or any(":" in p for p in parts):
                    raise ValueError(f"{package.name} has a file that would land outside its folder ({item.filename}), so it wasn't opened.")
                if not parts or item.is_dir() or _STAGE_SKIP & set(parts):
                    continue
                target = folder.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with z.open(item) as inside, open(target, "wb") as out:
                    shutil.copyfileobj(inside, out)
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, EOFError) as e:  # RuntimeError: it has a password
        raise ValueError(unreadable) from e
    return folder


DATA_FOLDER = "data"
# What is not data: the jobs themselves and what people keep next to them.
_NOT_DATA = {".yxmd", ".yxmc", ".yxwz", ".yxzp", ".slp", ".slt", ".expr", ".bak", ".md", ".py", ".ipynb", ".exe", ".dll", ".bat", ".cmd", ".ps1", ".sh", ".lnk"}
_DATA_MAX_BYTES = 200 * 1024 * 1024


def data_files(staged: Path) -> list[Path]:
    """The data files that came with the export, as paths in it. None when they are too big to keep in a project."""
    if not staged.is_dir():
        return []
    found = [f for f in staged.rglob("*") if f.is_file() and f.suffix.lower() not in _NOT_DATA and not f.name.startswith(".")]
    return sorted(f.relative_to(staged) for f in found) if sum(f.stat().st_size for f in found) <= _DATA_MAX_BYTES else []


# What the library needs to read a file of this kind, so the import doesn't have to find that out.
_READERS = {".yxdb": ("import-yxdb", "yxdb"), ".xlsx": ("openpyxl",), ".xls": ("xlrd",)}


def packages_for(source: Source, staged: Path) -> tuple[str, ...]:
    """The packages the new project starts with: what its steps need, and what reads the files that came with the export."""
    kinds = {f.suffix.lower() for f in data_files(staged)} if source.components else set()
    return (*source.components, *(p for kind, packages in _READERS.items() if kind in kinds for p in packages))


def _data_folder(source: Source, project_dir: Path) -> Path:
    """Where the job's variable points in this project: the folder it has already, or the project's own data folder."""
    from .warehouse_recipe_service import read_env_file

    set_to = read_env_file(project_dir).get(source.data_env)
    return Path(set_to) if set_to and Path(set_to).is_dir() else project_dir / DATA_FOLDER


def keep_data(source: Source, staged: Path, project_dir: Path) -> list[str]:
    """Put the export's data files where the job's variable points (point_to_data), so the project can run as it is. Returns their
    paths there. A file that is there already stays. The project's data folder stays out of git: it is the person's data."""
    import shutil

    if not source.data_env:
        return []
    folder = _data_folder(source, project_dir)
    (folder / "out").mkdir(parents=True, exist_ok=True)
    files = data_files(staged)
    for f in files:
        if not (folder / f).exists():
            (folder / f).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(staged / f, folder / f)
    ignore = project_dir / ".gitignore"
    text = ignore.read_text(encoding="utf-8") if ignore.exists() else ""
    if f"/{DATA_FOLDER}/" not in text.splitlines():
        ignore.write_text(text + ("" if not text or text.endswith("\n") else "\n") + f"/{DATA_FOLDER}/\n", encoding="utf-8")
    return [f.as_posix() for f in files]


def point_to_data(source: Source, project_dir: Path) -> None:
    """Sets the job's folder variable in the project's `.env`, unless it has a value."""
    from .warehouse_recipe_service import read_env_file, write_env_file

    env = read_env_file(project_dir)
    if source.data_env and not env.get(source.data_env):
        write_env_file(project_dir, {**env, source.data_env: _data_folder(source, project_dir).resolve().as_posix()})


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
    the background is one Claude Code then sits waiting for. Every check and test loads the project, and most of that time goes
    to describing all components of the library for a page nobody looks at here (11 s each time, under 5 s without). `dg check defs`
    looks each type up in that list before it loads anything, so that part is off too: loading checks the same settings."""
    return {**env, "DAGSTER_COMMUNITY_COMPONENTS_SKIP_LIBRARY_JSON": "1", "DAGSTER_DG_CHECK_DEFS_CHECK_YAML": "false", "UV_COMPILE_BYTECODE": "0", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1", "BASH_DEFAULT_TIMEOUT_MS": "300000"}


def prepare_project(out: Path, env: dict[str, str], packages: tuple[str, ...] = ()) -> dict[Path, int] | None:
    """The empty project with its test tools installed, so Claude Code starts on the rewrite. Returns its files, for
    `was_written`, or None when it couldn't be made: Claude Code then makes the project itself."""
    import shutil

    env = {k: v for k, v in run_env(env).items() if k != "VIRTUAL_ENV"}
    try:
        for cmd, cwd in (
            ([find_uv_binary("uvx"), "create-dagster", "project", "--no-uv-sync", str(out)], out.parent),
            *([([find_uv_binary("uv"), "add", "--no-sync", *packages], out)] if packages else []),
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


_COMPONENTS_FIRST = (
    "The component library is installed, and the person works on the result in Dagster Designer, which opens the steps of a pipeline "
    "component and shows plain Python only as one block. {shape} Each component's README.md, schema.json and example.yaml are installed in "
    "`.venv/**/site-packages/dagster_community_components/assets/<kind>/<component id>/`: read them there when the skill's own pages leave "
    "something open, and don't search for other ways. `dg list components` doesn't list them here, and they need nothing in `pyproject.toml`: "
    "`type: dagster_community_components.<Name>` works."
)
# What Designer needs to show a job step by step and to open its settings.
_LAYOUT = (
    "How Designer reads the project, which goes before the folder layout in the skill:\n"
    "- One component per `defs.yaml`, in a folder straight under `src/{pkg}/defs` that is named after the job (`defs/<job>/defs.yaml`). "
    "Designer doesn't look deeper, and a `defs.yaml` with several documents can't be opened. When a job is more than one component, each "
    "has its own folder, such as `defs/<job>_<what it makes>/defs.yaml`.\n"
    "- Python next to a `defs.yaml` isn't loaded. The job definition, the header with the decision record and the `call_python` "
    "functions go in `defs/<job>_code/`.\n"
    "- In a pipeline component, set `step_execution: asset_per_step` and `step_previews: true`: each step is then its own box on the map, as the person knows "
    "the job. (Leave `step_execution` out only where a top-level step runs because another one failed or was skipped: it can't do that.) "
    "Make one step for each tool that does something to the rows (a Select or a Sort can join the step it belongs to), and "
    "name it in two to four plain words for what it does (`flag_late_orders`, not `formula_12`). Every result somebody looked at is a step of its own.\n"
    "- Give every operation a `label:` with the name that part has in {label}, with its number if it has one, a colon, and then in three to six plain words "
    "that start with a verb what it does to the rows (`label: \"12 Formula: flag the late orders\"`). Designer lists those words under the step.\n"
    "- Give the component a `description` of one or two sentences for the person who owns the job."
)


def build_prompt(
    source: Source, *, target: Target, input_path: Path, out: Path, pkg: str,
    project_dir: Path | None = None, extra: str = "", prepared: bool = False, with_tools: bool = False, data: list[str] | None = None,
    beside: str = "",
) -> str:
    """The message for `claude -p`. Starts with the skill's slash command so Claude Code loads it. `with_tools`: for Codex, Vibe or OpenCode, which
    get the skill in their instructions and work through Designer's tools (program_worker). `data`: the files keep_data put in the project."""
    make = (
        f"The project is already there, empty, with its environment, pytest and pytest-timeout installed{' and the component library, pandas and duckdb too' if source.components else ''}: don't create it again or look through it. It holds pyproject.toml, README.md, "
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
        _COMPONENTS_FIRST.format(shape=source.shape) if source.components else
        "The component library isn't installed. Look for a component only where the job talks to an outside service or runs dbt, SQL or a "
        "notebook. Plain Python becomes `@dg.asset` functions straight away.",
        "Names that work in this Dagster, so you needn't look them up: `defs.resolve_job_def(name)`, `defs.resolve_schedule_def(name)`, "
        "`defs.resolve_sensor_def(name)`, `defs.resolve_all_asset_keys()`; on the result of `dg.materialize(...)`: `success`, "
        "`asset_value(key)`, `get_asset_materialization_events()`, `get_asset_check_evaluations()`, `get_failed_step_keys()`, "
        "`get_step_skipped_events()`. In a new project `definitions.py` has a function `defs`: tests call it, `defs()`. "
        "More gets added to this project later, so a test checks that its own tables, jobs and schedules are there, never that they are the only ones.",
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
    if source.components:
        lines += ["", _LAYOUT.format(pkg=pkg, label=source.label)]
    if source.data_env:
        shown = ", ".join(f"`{f}`" for f in (data or [])[:40]) + (f" and {len(data) - 40} more" if data and len(data) > 40 else "")
        lines += [
            "",
            f"`{source.data_env}` is set, here and in the finished project, to the project's own `{DATA_FOLDER}` folder. "
            + (f"The data files that came with the export are in it: {shown}. " if data else "No data files came with the export: name the ones the person has to put there in the summary. ")
            + "Read and write every file below that folder, with the path it has in the export when it came along. A file the job writes "
              f"goes in its `out` folder (`{DATA_FOLDER}/out`, made here already), so nothing that is read gets overwritten.",
        ]
    if source.notes:
        lines += ["", source.notes]
    if beside:
        lines += ["", beside]
    if target == "existing" and project_dir is not None:
        lines += [
            "",
            f"Then bring the converted definitions into the existing Dagster project at {'project/' if with_tools else project_dir.as_posix()}: copy the "
            f"new package's defs folders into that project's own defs folder (under src/<its package>/defs), rename the "
            "package in imports and YAML where needed, add the dependencies the new project's pyproject.toml lists to the "
            "existing pyproject.toml. Before you copy, look in that project for what these jobs wait for, read or make, and connect them: a job that "
            "waits for or reads a table made there depends on that table by the key it has there, without a stand-in of its own. And where that project declares a table "
            "as made somewhere else (a `dg.AssetSpec` without a function) and one of these jobs makes it, give it the same key here and take the "
            "stand-in out there, with what the tests there say about it. Leave everything else in that project unchanged, and say in the summary what was connected. " + ("Then call check_project with `existing` true." if with_tools else "Run `dg check defs` there."),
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


# By its full name: "opus", and no name at all, give what this version of Claude Code knew when it came out.
# The same Alteryx workflow took 3 minutes with this one and 5 with Opus 5.6, with the same totals and the same kind of steps.
MODEL = "claude-sonnet-5-6"


def model_is_set() -> bool:
    """Somebody set a model for this computer, or Claude comes through a cloud of their own, where models have other names."""
    return any(os.getenv(name, "").strip() for name in (
        "DESIGNER_CLAUDE_CODE_MODEL", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"))


def _model(picked: str | None) -> list[str]:
    """The model picked in the import window. One that is set for this computer comes first; the window doesn't ask then."""
    chosen = os.getenv("DESIGNER_CLAUDE_CODE_MODEL", "").strip() or os.getenv("ANTHROPIC_MODEL", "").strip()
    return ["--model", chosen] if chosen else [] if model_is_set() else ["--model", picked or MODEL]


def build_cli_args(prompt: str, *, add_dirs: list[Path], model: str | None = None) -> list[str]:
    """Everything after the `claude` binary. Edits are accepted only inside the working folder and the added folders (the
    scratch folder and, for an existing project, that project)."""
    args = [
        "-p", prompt,
        "--output-format", "stream-json", "--verbose",
        "--no-session-persistence",
        "--max-budget-usd", MAX_BUDGET_USD,
        *_model(model),
        "--effort", "medium",  # what it writes is loaded and tested, so more thinking mostly adds minutes
        "--setting-sources", "user,project",  # project: the scratch folder, where the skill is
        "--permission-mode", "acceptEdits",
    ]
    for d in add_dirs:
        args += ["--add-dir", str(d)]
    args += ["--allowedTools", *ALLOWED_TOOLS, "--disallowedTools", *_SECRET_DENY]
    return args


_CHECK_SECONDS = 600


async def _run(out: Path, source: Source, *command: str) -> tuple[bool, str]:
    """A check in the new project: (passed, the end of what it said)."""
    env = {k: v for k, v in run_env(planner_env(dict(os.environ))).items() if k != "VIRTUAL_ENV"}
    if source.data_env:
        env[source.data_env] = (out / DATA_FOLDER).as_posix()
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
            ok, said = await _run(out, source, "dg", "check", "defs")
        return "OK: the project loads." if ok else f"The project doesn't load:\n{said}"

    async def test(_args: dict) -> str:
        ok, said = await _run(out, source, "pytest", "-q")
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
