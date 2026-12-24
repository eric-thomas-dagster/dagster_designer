"""Try a project out without touching anything outside it. Runs in the project's own Python:

    python -m scripts.test_run <plan.json> <result.json>

The plan says which assets may really run. Each other one is replaced by a stand-in that returns the sample rows it was given,
or nothing. Results are kept in memory, so the project's saved results, run history and files stay as they are.

The plan decides what runs; `Guard` is the second lock. While steps run it refuses network connections, other programs,
database files opened for writing and files written outside a temporary folder, and keys are taken out of the environment.
It can't see what compiled code does by itself: a custom step whose SQL says COPY ... TO a file still writes that file.
"""
import importlib
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

BLOCKED = "Held back in a test run"
_KEYLIKE = re.compile(r"(KEY|TOKEN|SECRET|PASSW|CREDENTIAL|DSN|CONN|DATABASE_URL)", re.I)
# Clients that connect from compiled code, which Python's own hooks don't see.
_NATIVE = {"psycopg2": "connect", "psycopg": "connect", "pyodbc": "connect", "pymssql": "connect", "MySQLdb": "connect", "oracledb": "connect",
           "adbc_driver_manager": "AdbcDatabase", "adbc_driver_postgresql": "connect", "adbc_driver_snowflake": "connect",
           "confluent_kafka": "Producer", "ibm_db": "connect", "turbodbc": "connect"}


class Held(OSError):
    pass


class Guard:
    def __init__(self, scratch: Path):
        self.scratch = scratch.resolve()
        self.on = False
        self.ports: set[int] = set()
        sys.addaudithook(self._hook)

    def _inside(self, path) -> bool:
        if isinstance(path, int) or path is None:
            return True
        try:
            text = os.fsdecode(path)
            return text.lower() in ("nul", os.devnull) or Path(text).resolve().is_relative_to(self.scratch)
        except (TypeError, ValueError, OSError):
            return False

    @staticmethod
    def _is_guarded_python(args: tuple) -> bool:
        """Custom code runs in a Python of its own: this same Python, on a file, in this environment, so `sitecustomize` guards it too."""
        _executable, command, _cwd, env = args
        line = command if isinstance(command, str) else subprocess.list2cmdline([os.fsdecode(c) for c in command])
        start = subprocess.list2cmdline([sys.executable]) + " "
        return env is None and line.startswith(start) and not line[len(start):].lstrip().startswith("-")

    def _hook(self, event: str, args: tuple) -> None:
        if not self.on:
            return
        if event in ("socket.connect", "socket.sendto"):
            address = args[1] if len(args) > 1 else None
            # Windows makes its internal pipes out of a local connection to a port this same program just opened.
            if isinstance(address, tuple) and address[0] in ("127.0.0.1", "::1") and address[1] in self.ports:
                return
            raise Held(f"{BLOCKED}: a connection to {address[0] if isinstance(address, tuple) else address}")
        if event == "socket.getaddrinfo" and args[0] not in (None, "", "localhost", "127.0.0.1", "::1", b"localhost"):
            raise Held(f"{BLOCKED}: a connection to {args[0]}")
        if event in ("subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn", "os.startfile"):
            if not (event == "subprocess.Popen" and self._is_guarded_python(args)):
                raise Held(f"{BLOCKED}: starting another program")
        if event == "open":
            path, mode, flags = args
            writes = any(c in (mode or "") for c in "wax+") or bool((flags or 0) & (os.O_WRONLY | os.O_RDWR | os.O_CREAT))
            if writes and not self._inside(path):
                raise Held(f"{BLOCKED}: writing {path}")
        elif event in ("os.remove", "os.rmdir", "os.mkdir", "os.truncate", "shutil.rmtree"):
            if not self._inside(args[0]):
                raise Held(f"{BLOCKED}: changing {args[0]}")
        elif event == "os.rename":
            if not (self._inside(args[0]) and self._inside(args[1])):
                raise Held(f"{BLOCKED}: changing {args[1]}")
        elif event == "sqlite3.connect":
            name = str(args[0])
            if name not in ("", ":memory:") and "mode=memory" not in name and "mode=ro" not in name and not self._inside(name.removeprefix("file:").split("?")[0]):
                raise Held(f"{BLOCKED}: opening the database {name}")
        elif event == "import" and args[0] in _NATIVE:
            raise Held(f"{BLOCKED}: connecting with {args[0]}")

    def start(self, hide: list[str]) -> None:
        for name in list(os.environ):
            if name in hide or _KEYLIKE.search(name):
                os.environ.pop(name)
        for name in ("http_proxy", "https_proxy", "all_proxy", "grpc_proxy"):  # compiled clients follow these: a port nobody answers
            os.environ[name] = os.environ[name.upper()] = "http://127.0.0.1:9"
        for name in ("no_proxy", "no_grpc_proxy"):
            os.environ.pop(name, None)
            os.environ.pop(name.upper(), None)

        def refuse(*_a, **_k):
            raise Held(f"{BLOCKED}: connecting to a database")

        for module, entry in _NATIVE.items():
            if module in sys.modules and hasattr(sys.modules[module], entry):
                setattr(sys.modules[module], entry, refuse)

        hook = self.scratch / "guard"
        hook.mkdir(exist_ok=True)
        (hook / "sitecustomize.py").write_text(
            f"import runpy\nfrom pathlib import Path\nrunpy.run_path({str(Path(__file__).resolve())!r})['Guard'](Path({str(self.scratch)!r})).start([])\n",
            encoding="utf-8")
        os.environ["PYTHONPATH"] = os.pathsep.join([str(hook), os.environ.get("PYTHONPATH", "")])

        guard, bind = self, socket.socket.bind

        class Socket(socket.socket):
            def bind(self, address):
                bind(self, address)
                name = self.getsockname()
                if isinstance(name, tuple) and name[0] in ("127.0.0.1", "::1"):
                    guard.ports.add(name[1])

        socket.socket = Socket
        try:
            import duckdb
        except ImportError:
            pass
        else:
            connect = duckdb.connect

            offline = {"autoinstall_known_extensions": "false", "autoload_known_extensions": "false"}  # those reach the web
            for name, value in offline.items():
                duckdb.execute(f"SET {name}={value}")

            def read_only(database=":memory:", read_only=False, **kw):
                kw["config"] = {**offline, **(kw.get("config") or {})}
                name = str(database)
                if name in ("", ":memory:") or name.startswith(":memory:") or guard._inside(name):
                    return connect(database, read_only=read_only, **kw)
                if not Path(name).exists():
                    raise Held(f"{BLOCKED}: making the database {name}")
                return connect(database, read_only=True, **kw)

            duckdb.connect = read_only
        self.on = True


def frame(value):
    """Sample rows as a table; anything else as it is."""
    if isinstance(value, dict) and set(value) == {"rows", "types"}:
        import pandas as pd
        df = pd.DataFrame(value["rows"])
        for column, kind in (value["types"] or {}).items():  # rows saved as JSON lose their dates
            if column in df and "datetime" in str(kind):
                df[column] = pd.to_datetime(df[column], errors="coerce")
        return df
    if isinstance(value, list) and value and all(isinstance(r, dict) for r in value):
        import pandas as pd
        return pd.DataFrame(value)
    return value


def shown(value) -> dict:
    """The size, columns and first rows of a result."""
    if value is None:
        return {}
    name = type(value).__name__
    if name == "LazyFrame":
        value = value.collect()
    if hasattr(value, "columns") and hasattr(value, "head"):
        head = value.head(3)
        rows = head.to_dicts() if hasattr(head, "to_dicts") else head.to_dict("records")
        return {"rows": len(value), "columns": [str(c) for c in value.columns],
                "first_rows": [{str(k): short(v) for k, v in r.items()} for r in rows]}
    if isinstance(value, (list, tuple, set, dict)):
        return {"kind": name, "items": len(value), "value": short(value)}
    return {"kind": name, "value": short(value)}


def short(v):
    if v is None or isinstance(v, (bool, int)):
        return v
    if isinstance(v, float):
        return None if v != v else v
    text = str(v)
    return text if len(text) <= 300 else text[:300] + "…"


def main() -> None:
    plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    out = Path(sys.argv[2])
    out.write_text(json.dumps(run(plan), default=str), encoding="utf-8")


def why(failure) -> str:
    """The innermost cause, which is the step's own message."""
    error = getattr(failure, "error", None)
    while error is not None and getattr(error, "cause", None) is not None:
        error = error.cause
    return (error.message if error is not None else str(failure)).strip()


def run(plan: dict) -> dict:
    for name in plan["empty_variables"]:  # a key nobody filled in yet mustn't stop the project loading here
        os.environ.setdefault(name, "not-filled-in")
    os.environ.setdefault("DAGSTER_DISABLE_TELEMETRY", "1")
    sys.dont_write_bytecode = True
    scratch = Path(tempfile.mkdtemp(prefix="designer_test_run_", dir=plan["scratch"]))
    os.environ["DAGSTER_HOME"] = str(scratch)
    os.environ["TMP"] = os.environ["TEMP"] = os.environ["TMPDIR"] = tempfile.tempdir = str(scratch)
    guard = Guard(scratch)

    import dagster as dg
    from dagster import AssetKey

    os.chdir(plan["project_dir"])  # relative paths mean what they mean in a real run
    defs = importlib.import_module(f"{plan['module']}.definitions").defs
    if callable(defs):
        defs = defs()

    kept, samples = {}, {k: frame(v) for k, v in plan["samples"].items()}
    may_run, only = set(plan["run"]), set(plan["only"])
    text = AssetKey.to_user_string

    class Memory(dg.IOManager):
        def handle_output(self, context, obj):
            kept[text(context.asset_key)] = obj

        def load_input(self, context):
            name = text(context.asset_key)
            if name not in kept:
                raise ValueError(f"'{name}' has no rows in this test run")
            value, wanted = kept[name], getattr(context.dagster_type, "typing_type", None)
            if getattr(wanted, "__module__", "").startswith("polars") and hasattr(value, "to_dict"):
                import polars as pl
                value = pl.from_pandas(value)
                return value.lazy() if wanted.__name__ == "LazyFrame" else value
            return value.copy() if hasattr(value, "copy") else value

    def stand_in(key, deps, partitions, group):
        name = text(key)

        @dg.asset(key=key, deps=list(deps), partitions_def=partitions, group_name=group, io_manager_key="test_run_memory")
        def stand_in_asset():
            return samples.get(name)

        return stand_in_asset

    chosen, stood_in, seen = [], set(), set()
    for a in defs.resolve_asset_graph().assets_defs if hasattr(defs, "resolve_asset_graph") else defs.get_asset_graph().assets_defs:
        keys = set(a.keys)
        if not keys:  # a check with a step of its own
            if {text(k) for k in {c.asset_key for c in a.check_keys}} <= only:
                chosen.append(a)
            continue
        names = {text(k) for k in keys} & only
        if not names:
            continue
        seen |= names
        if a.is_executable and {text(k) for k in keys} <= may_run:
            chosen.append(a)
            continue
        for key in keys:
            if text(key) in names:
                stood_in.add(text(key))
                spec = a.get_asset_spec(key)
                chosen.append(stand_in(key, [d.asset_key for d in spec.deps if d.asset_key != key], spec.partitions_def, spec.group_name))
    made = {text(k) for a in chosen for k in a.keys}
    for name in sorted(set(samples) - made):  # read by a step here, made somewhere else
        chosen.append(stand_in(AssetKey.from_user_string(name), [], None, None))
        stood_in.add(name)

    resources = dict(defs.resources or {})
    memory = dg.IOManagerDefinition.hardcoded_io_manager(Memory())
    stores = {"io_manager", "test_run_memory"} | {a.get_io_manager_key_for_asset_key(key) for a in chosen for key in a.keys}
    stores |= {key for key, r in resources.items() if isinstance(r, (dg.IOManager, dg.IOManagerDefinition, dg.ConfigurableIOManagerFactory))}
    resources.update({key: memory for key in stores})
    for i, a in enumerate(chosen):
        # A loaded project's assets carry its own storage with them, which would win over what is passed to materialize.
        if a.resource_defs:
            chosen[i] = a = type(a).dagster_internal_init(**{**a.get_attributes_dict(), "resource_defs": {
                key: memory if key in stores or isinstance(r, dg.IOManagerDefinition) else r for key, r in a.resource_defs.items()}})
        left = [key for key, r in a.resource_defs.items() if isinstance(r, dg.IOManagerDefinition) and r is not memory]
        if left:
            return {"error": f"This project's storage ({', '.join(left)}) couldn't be swapped for the test, so nothing was run."}
        if getattr(a.node_def, "_retry_policy", None):
            a.node_def._retry_policy = None  # waiting and trying again tells a test nothing

    partitions = {a.partitions_def for a in chosen if a.partitions_def is not None}
    if len(partitions) > 1:
        return {"error": "Its steps are split up in different ways (by day and by month, for example), so they can't be tested in one go. "
                         "Test a few at a time with `assets`."}
    with dg.DagsterInstance.ephemeral() as instance:
        partition = plan.get("partition")
        if partitions and not partition:
            partition = next(iter(partitions)).get_last_partition_key(dynamic_partitions_store=instance)
            if partition is None:
                return {"error": "It is split into partitions and has none yet, so there is nothing to test."}
        guard.start(plan["hide_variables"])
        try:
            result = dg.materialize(chosen, instance=instance, resources=resources, partition_key=partition, raise_on_error=False)
        finally:
            guard.on = False

        key_of = {}
        for a in chosen:
            for key in a.keys:
                key_of[text(key)] = a.node_def.name
        failed, skipped = {}, set()
        for e in result.all_events:
            if e.event_type_value == "STEP_FAILURE":
                failed[e.step_key.split("[")[0].split(".")[0]] = why(e.step_failure_data)
            elif e.event_type_value == "STEP_SKIPPED":
                skipped.add(e.step_key)
        started = {e.step_key.split("[")[0].split(".")[0] for e in result.all_events if e.event_type_value == "STEP_START"}
        assets = {}
        for name, step in key_of.items():
            if step in failed:
                row = {"result": "failed", "error": failed[step]}
            elif step not in started:
                row = {"result": "not reached"}
            elif name in stood_in:
                row = {"result": "stand-in", **shown(kept.get(name))}
            else:
                row = {"result": "ran", **shown(kept.get(name))}
            assets[name] = row
        checks = [{"check": c.check_name, "asset": text(c.asset_key), "passed": c.passed, "says": c.description}
                  for c in result.get_asset_check_evaluations()]
        # A check that is a step of its own has no asset to report its failure under.
        steps = set(key_of.values())
        other = [{"check": s, "error": m} for s, m in failed.items() if s not in steps]
    return {"ok": not failed, "assets": assets, "checks": checks, "check_errors": other, "partition": partition,
            "unknown": sorted(only - seen - stood_in)}


if __name__ == "__main__":
    main()
