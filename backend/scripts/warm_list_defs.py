"""`dg list defs --json`, with the slow start-up done before it is asked for.

Run in the PROJECT's Python by app/services/warm_defs.py. Loading a small project takes well under a second, but importing
dagster and the components' packages, and creating dg's temporary instance, takes about nine more on Windows. This process
does that part, waits for a line on stdin, then runs dg exactly as the command would and exits. It serves one request
only, and never imports the project's own code before that request, so the answer always reflects the files as they are.

Usage: python warm_list_defs.py <working dir>. Exits with NOT_USABLE when it can't vouch for being equivalent to a fresh dg.
"""
import contextlib
import importlib
import importlib.util
import logging
import os
import re
import sys
import tempfile
from pathlib import Path

NOT_USABLE = 75
_TYPE = re.compile(r"^type:\s*['\"]?([A-Za-z_][\w.]*)", re.M)


def _installed(path: str | None) -> bool:
    """In this environment or Python itself, so its code can't change without a reinstall."""
    if not path:
        return False
    p = os.path.normcase(os.path.realpath(path))
    return any(p.startswith(os.path.normcase(os.path.realpath(r)) + os.sep) for r in {sys.prefix, sys.base_prefix})


def _component_types(work_dir: Path) -> set[str]:
    skip = {".venv", "venv", "node_modules", ".git", "data"}
    found: set[str] = set()
    for folder, dirs, files in os.walk(work_dir):
        dirs[:] = [d for d in dirs if d not in skip]
        if "defs.yaml" in files:
            with contextlib.suppress(OSError):
                found.update(_TYPE.findall(Path(folder, "defs.yaml").read_text(encoding="utf-8", errors="replace")))
    return found


def _preload_components(work_dir: Path) -> None:
    for name in sorted(_component_types(work_dir)):
        module, _, attr = name.rpartition(".")
        # Best effort: a type that doesn't import here gives its real error when dg loads the project.
        with contextlib.suppress(Exception):
            spec = importlib.util.find_spec(module.split(".")[0])
            if spec and _installed(spec.origin):
                component = getattr(importlib.import_module(module), attr)
                # Some libraries hand out a stand-in and import the real module (pandas and all) on first use.
                hasattr(component.get_model_cls(), "__designer_probe__")


def _prebuild_instance(work_dir: Path) -> None:
    """dg makes an empty temporary instance per run; have one ready. A project's own dagster.yaml or DAGSTER_HOME wins."""
    import dagster._cli.utils as cli_utils
    from dagster._core.instance import DagsterInstance, InstanceRef

    if os.environ.get("DAGSTER_HOME") or (work_dir / "dagster.yaml").exists() or not hasattr(cli_utils, "_get_temporary_instance"):
        return
    folder = tempfile.TemporaryDirectory(prefix="designer_defs_", ignore_cleanup_errors=True)
    instance = DagsterInstance.from_ref(InstanceRef.from_dir(folder.name, config_dir=folder.name))

    @contextlib.contextmanager
    def ready_instance(*_args, **_kwargs):
        with folder, instance:
            yield instance

    cli_utils._get_temporary_instance = ready_instance


def _warm_up(work_dir: Path) -> None:
    import click
    import dagster.components.list  # noqa: F401
    import dagster_dg_cli.cli.schemas.list_schemas  # noqa: F401
    from dagster._cli.utils import _inject_local_env_file
    from dagster_dg_cli.cli import cli

    listing = cli.get_command(click.Context(cli), "list")
    listing.get_command(click.Context(listing), "defs")
    _prebuild_instance(work_dir)
    with _inject_local_env_file(logging.getLogger("dagster")):  # packages see the project's .env, as they would under dg
        _preload_components(work_dir)


def main() -> int:
    work_dir = Path(sys.argv[1])
    del sys.path[0]  # this script's folder: its neighbours must not shadow the project's modules
    # Nothing printed while warming up may end up in dg's output.
    out, err = os.dup(1), os.dup(2)
    quiet = os.open(os.devnull, os.O_WRONLY)
    os.dup2(quiet, 1)
    os.dup2(quiet, 2)
    # Not in the project folder: Windows won't delete or rename a folder a process is standing in.
    home = os.getcwd()
    try:
        os.chdir(work_dir)
        try:
            _warm_up(work_dir)
        except Exception:  # noqa: BLE001 -- dg below reports whatever is really wrong
            pass
        finally:
            os.chdir(home)
        usable = all(_installed(f) for m in list(sys.modules.values())
                     if (f := getattr(m, "__file__", None)) and m.__name__ != "__main__")
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        os.dup2(out, 1)
        os.dup2(err, 2)
    if not usable:
        return NOT_USABLE
    if not sys.stdin.readline():
        return NOT_USABLE  # Designer closed the pipe: not needed any more
    os.chdir(work_dir)
    from dagster_dg_cli.cli import main as dg

    sys.argv = ["dg", "list", "defs", "--json"]
    dg()
    return 0


if __name__ == "__main__":
    sys.exit(main())
